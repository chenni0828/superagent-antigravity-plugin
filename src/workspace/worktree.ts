import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

export interface GitCommandResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

interface GitCommandOptions {
  allowFailure?: boolean;
  env?: NodeJS.ProcessEnv;
  input?: Buffer;
  maxBuffer?: number;
}

export function runGitBuffer(
  cwd: string,
  args: string[],
  options?: GitCommandOptions
): { stdout: Buffer; stderr: string; exitCode: number } {
  try {
    const stdout = execFileSync("git", args, {
      cwd,
      input: options?.input,
      maxBuffer: options?.maxBuffer ?? 16 * 1024 * 1024,
      windowsHide: true,
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: "0",
        ...options?.env,
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    return { stdout, stderr: "", exitCode: 0 };
  } catch (err: unknown) {
    const e = err as {
      status?: number;
      stdout?: Buffer | string;
      stderr?: Buffer | string;
      message?: string;
    };
    const stdout = Buffer.isBuffer(e.stdout) ? e.stdout : Buffer.from(e.stdout ?? "");
    const stderr = String(e.stderr ?? "").trim() || e.message || "git failed";
    const exitCode = typeof e.status === "number" ? e.status : 1;
    if (options?.allowFailure) {
      return { stdout, stderr, exitCode };
    }
    throw new Error(
      `git ${args.join(" ")} 失败 (exit=${exitCode}): ${stderr}`
    );
  }
}

export function runGit(
  cwd: string,
  args: string[],
  options?: GitCommandOptions & { encoding?: BufferEncoding }
): GitCommandResult {
  const result = runGitBuffer(cwd, args, options);
  return { ...result, stdout: result.stdout.toString(options?.encoding ?? "utf8") };
}

export function ensureCommitIdentityArgs(repoRoot: string): string[] {
  const args: string[] = [];
  for (const [key, fallback] of [["user.name", "SuperAgent"], ["user.email", "superagent@local"]] as const) {
    if (!runGit(repoRoot, ["config", "--get", key], { allowFailure: true }).stdout.trim()) {
      args.push("-c", `${key}=${fallback}`);
    }
  }
  return args;
}

export function withRepositoryLock<T>(repo: string, operation: "main" | "cleanup" | "integration", action: () => T): T {
  // Multiple conversations can manage one Git checkout from distinct plugin
  // databases. SQLite provides a process-death-safe OS lock for each operation.
  const common = runGit(repo, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).stdout.trim();
  const lock = new DatabaseSync(path.join(common, "superagent-" + operation + ".lock"));
  try {
    lock.exec("PRAGMA busy_timeout=5000; BEGIN IMMEDIATE");
    return action();
  } finally { lock.close(); }
}

export interface RepoInfo {
  repoRoot: string;
  headCommitSha: string | null;
  currentBranch: string;
}

export interface RepoBaseInfo {
  repoRoot: string;
  baseCommitSha: string;
  currentBranch: string;
}

export function assertGitRepo(workspaceRoot: string): RepoInfo {
  const resolved = path.resolve(workspaceRoot);
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
    throw new Error(`目标工作区目录不存在: ${resolved}`);
  }

  const top = runGit(resolved, ["rev-parse", "--show-toplevel"], {
    allowFailure: true,
  });
  if (top.exitCode !== 0 || !top.stdout.trim()) {
    throw new Error(
      `目标目录不是有效的 Git 仓库，无法创建隔离 worktree: ${resolved}`
    );
  }
  const repoRoot = path.resolve(top.stdout.trim());

  const head = runGit(repoRoot, ["rev-parse", "--verify", "HEAD^{commit}"], {
    allowFailure: true,
  });
  const headCommitSha =
    head.exitCode === 0 && head.stdout.trim() ? head.stdout.trim() : null;

  const branchRes = runGit(repoRoot, ["symbolic-ref", "--short", "-q", "HEAD"], {
    allowFailure: true,
  });
  const currentBranch =
    branchRes.exitCode === 0 && branchRes.stdout.trim()
      ? branchRes.stdout.trim()
      : "HEAD";

  return { repoRoot, headCommitSha, currentBranch };
}

export function assertGitRepoWithBaseCommit(workspaceRoot: string): RepoBaseInfo {
  const repo = assertGitRepo(workspaceRoot);
  if (!repo.headCommitSha) {
    throw new Error(
      "目标 Git 仓库尚无基准提交（HEAD 不存在）。请先创建首次提交（git commit），或改用 Codex 执行者基于工作区快照创建隔离工单。"
    );
  }
  return {
    repoRoot: repo.repoRoot,
    baseCommitSha: repo.headCommitSha,
    currentBranch: repo.currentBranch,
  };
}

export function ensureWorktreesExcludedFromGit(repoRoot: string): void {
  const gitCommonDirRes = runGit(repoRoot, ["rev-parse", "--git-common-dir"], {
    allowFailure: true,
  });
  if (gitCommonDirRes.exitCode !== 0 || !gitCommonDirRes.stdout.trim()) {
    return;
  }
  const commonDir = path.resolve(repoRoot, gitCommonDirRes.stdout.trim());
  const excludePath = path.join(commonDir, "info", "exclude");
  try {
    fs.mkdirSync(path.dirname(excludePath), { recursive: true });
    const existing = fs.existsSync(excludePath)
      ? fs.readFileSync(excludePath, "utf-8")
      : "";
    if (!existing.includes(".superagent-worktrees/")) {
      const prefix = existing.length > 0 && !existing.endsWith("\n") ? "\n" : "";
      fs.appendFileSync(
        excludePath,
        `${prefix}# SuperAgent managed worktrees\n.superagent-worktrees/\n`,
        "utf-8"
      );
    }
  } catch {
    // Non-fatal: exclude update is best-effort.
  }
}

export function sanitizeTicketSlug(ticketId: string): string {
  const cleaned = ticketId.replace(/[^a-zA-Z0-9._-]/g, "-");
  if (!cleaned || cleaned === "." || cleaned === "..") {
    throw new Error(`非法的工单编号: ${ticketId}`);
  }
  return cleaned;
}

export function ticketBaselineRef(ticketId: string): string {
  return `refs/superagent/base/${sanitizeTicketSlug(ticketId)}`;
}

export function deleteTicketBaselineRef(repoRoot: string, ticketId: string, baseCommitSha: string): void {
  const ref = ticketBaselineRef(ticketId);
  const result = runGit(repoRoot, ["update-ref", "--no-deref", "-d", ref, baseCommitSha], { allowFailure: true });
  if (result.exitCode !== 0 &&
      runGit(repoRoot, ["show-ref", "--verify", "--quiet", ref], { allowFailure: true }).exitCode !== 1) {
    throw new Error(`清理工单基线引用 ${ref} 失败：${result.stderr.trim()}`);
  }
}

export function canonicalPath(p: string): string {
  let resolved = path.resolve(p);
  try {
    resolved = fs.realpathSync.native(resolved);
  } catch {
    // Keep path.resolve fallback if path does not exist yet.
  }
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

interface RegisteredWorktreeEntry {
  worktreePath: string;
  canonicalWorktreePath: string;
  branchRef: string | null;
  head: string | null;
  detached: boolean;
  locked: boolean;
}

export function listRegisteredWorktrees(repoRoot: string): RegisteredWorktreeEntry[] {
  const res = runGit(repoRoot, ["worktree", "list", "--porcelain"]);
  const entries: RegisteredWorktreeEntry[] = [];
  let current: RegisteredWorktreeEntry | null = null;

  for (const rawLine of res.stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) {
      if (current) {
        entries.push(current);
        current = null;
      }
      continue;
    }
    if (line.startsWith("worktree ")) {
      if (current) {
        entries.push(current);
      }
      const wtPath = line.slice("worktree ".length).trim();
      current = {
        worktreePath: wtPath,
        canonicalWorktreePath: canonicalPath(wtPath),
        branchRef: null,
        head: null,
        detached: false,
        locked: false,
      };
    } else if (current && line.startsWith("HEAD ")) {
      current.head = line.slice(5);
    } else if (current && line.startsWith("branch ")) {
      current.branchRef = line.slice("branch ".length).trim();
    } else if (current && (line === "locked" || line.startsWith("locked "))) {
      current.locked = true;
    } else if (current && line === "detached") {
      current.detached = true;
    }
  }
  if (current) {
    entries.push(current);
  }
  return entries;
}

export function findRegisteredWorktree(repoRoot: string, worktreePath: string) {
  const target = canonicalPath(worktreePath);
  return listRegisteredWorktrees(repoRoot).find(entry => entry.canonicalWorktreePath === target);
}

export function verifyExistingWorktree(
  repoRoot: string,
  worktreePath: string,
  expectedBranchName?: string | null
): { branchName: string | null } {
  const resolvedWorktree = path.resolve(worktreePath);
  if (!fs.existsSync(resolvedWorktree) || !fs.statSync(resolvedWorktree).isDirectory()) {
    throw new Error(`工单 worktree 目录不存在: ${resolvedWorktree}`);
  }

  const canonRepo = canonicalPath(repoRoot);
  const canonWt = canonicalPath(resolvedWorktree);
  if (canonWt === canonRepo) {
    throw new Error(`拒绝将主仓库根目录当作独立 worktree 使用: ${resolvedWorktree}`);
  }

  const top = runGit(resolvedWorktree, ["rev-parse", "--show-toplevel"], {
    allowFailure: true,
  });
  if (top.exitCode !== 0 || !top.stdout.trim()) {
    throw new Error(`目标目录不是有效的 Git worktree: ${resolvedWorktree}`);
  }
  const canonTop = canonicalPath(top.stdout.trim());
  if (canonTop !== canonWt) {
    throw new Error(
      `目标目录是普通子目录而非独立 Git worktree（实际仓库根为 ${top.stdout.trim()}），拒绝复用以避免污染主分支: ${resolvedWorktree}`
    );
  }

  const matched = findRegisteredWorktree(repoRoot, resolvedWorktree);
  if (!matched) {
    throw new Error(
      `目标目录未在主仓库 git worktree 列表中登记（可能是无关嵌套仓库或损坏目录），拒绝复用: ${resolvedWorktree}`
    );
  }
  const metadata = runGit(resolvedWorktree, ["rev-parse", "--absolute-git-dir"]).stdout.trim();
  const pointer = path.join(resolvedWorktree, ".git");
  const backref = path.join(metadata, "gitdir");
  const common = (root: string) => canonicalPath(runGit(root, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).stdout.trim());
  if (!fs.lstatSync(pointer).isFile() || !fs.existsSync(backref) || common(repoRoot) !== common(resolvedWorktree) ||
      canonicalPath(path.resolve(metadata, fs.readFileSync(backref, "utf8").trim())) !== canonicalPath(pointer)) {
    throw new Error("工作副本的实际 Git 归属与登记不符。");
  }

  const actualBranch = matched.branchRef?.startsWith("refs/heads/")
    ? matched.branchRef.slice("refs/heads/".length)
    : null;

  if (expectedBranchName) {
    if (matched.detached || !actualBranch) {
      throw new Error(
        `目标 worktree 当前处于 detached HEAD 状态，未检出预期工单分支 "${expectedBranchName}"，拒绝复用或交付以避免覆盖分支历史: ${resolvedWorktree}`
      );
    }
    if (actualBranch !== expectedBranchName) {
      throw new Error(
        `目标 worktree 当前检出分支为 "${actualBranch}"，与预期工单分支 "${expectedBranchName}" 不一致，拒绝复用: ${resolvedWorktree}`
      );
    }
  }

  return { branchName: actualBranch };
}

export interface VerifiedExternalWorkspace {
  worktreePath: string;
  branchName: string | null;
  headCommitSha: string;
  isRegisteredWorktree: boolean;
}

/**
 * Verifies a host-managed isolated workspace (such as Antigravity subagent `share` or `branch`).
 * Rejects plain subdirectories, main repository root, and unrelated git repos.
 */
export function verifyExternalGitWorkspace(
  repoRoot: string,
  workspacePath: string,
  baseCommitSha: string,
  options?: { disallowedPaths?: string[] }
): VerifiedExternalWorkspace {
  const resolvedWorkspace = path.resolve(workspacePath);
  if (!fs.existsSync(resolvedWorkspace) || !fs.statSync(resolvedWorkspace).isDirectory()) {
    throw new Error(`子代理工作副本目录不存在: ${resolvedWorkspace}`);
  }

  const canonRepo = canonicalPath(repoRoot);
  const canonWs = canonicalPath(resolvedWorkspace);
  if (canonWs === canonRepo) {
    throw new Error(`拒绝将主仓库根目录登记为子代理隔离工作副本: ${resolvedWorkspace}`);
  }

  const managedWorktreesRoot = canonicalPath(
    path.join(path.resolve(repoRoot), ".superagent-worktrees")
  );
  const relToManaged = path.relative(managedWorktreesRoot, canonWs);
  if (
    relToManaged === "" ||
    (!relToManaged.startsWith("..") && !path.isAbsolute(relToManaged))
  ) {
    throw new Error(
      `拒绝将 SuperAgent 托管 worktree 目录绑定为外部子代理工作副本（防止跨工单提交或清理）: ${resolvedWorkspace}`
    );
  }

  if (options?.disallowedPaths && options.disallowedPaths.length > 0) {
    const disallowedSet = new Set(options.disallowedPaths.map((p) => canonicalPath(p)));
    if (disallowedSet.has(canonWs)) {
      throw new Error(
        `目标工作副本目录已被其他活跃工单占用，拒绝跨工单重复绑定: ${resolvedWorkspace}`
      );
    }
  }

  const top = runGit(resolvedWorkspace, ["rev-parse", "--show-toplevel"], {
    allowFailure: true,
  });
  if (top.exitCode !== 0 || !top.stdout.trim()) {
    throw new Error(`目标目录不是有效的 Git 工作副本: ${resolvedWorkspace}`);
  }
  const canonTop = canonicalPath(top.stdout.trim());
  if (canonTop !== canonWs) {
    throw new Error(
      `目标目录是普通子目录而非独立 Git 工作副本（实际仓库根为 ${top.stdout.trim()}）: ${resolvedWorkspace}`
    );
  }

  const baseCheck = runGit(
    resolvedWorkspace,
    ["merge-base", "--is-ancestor", baseCommitSha, "HEAD"],
    { allowFailure: true }
  );
  if (baseCheck.exitCode !== 0) {
    throw new Error(
      `子代理工作副本 HEAD 未包含工单基准提交 ${baseCommitSha.slice(0, 12)} 作为祖先，拒绝绑定无关或偏离仓库: ${resolvedWorkspace}`
    );
  }

  const headCommitSha = runGit(resolvedWorkspace, ["rev-parse", "HEAD"]).stdout.trim();
  const branchRes = runGit(resolvedWorkspace, ["rev-parse", "--abbrev-ref", "HEAD"], {
    allowFailure: true,
  });
  const rawBranch = branchRes.exitCode === 0 ? branchRes.stdout.trim() : "";
  const branchName = rawBranch && rawBranch !== "HEAD" ? rawBranch : null;

  const registered = listRegisteredWorktrees(repoRoot);
  const isRegisteredWorktree = registered.some(
    (entry) => entry.canonicalWorktreePath === canonWs
  );

  return {
    worktreePath: resolvedWorkspace,
    branchName,
    headCommitSha,
    isRegisteredWorktree,
  };
}

export function planTicketWorktree(repo: string, ticketId: string, detached: boolean) {
  const id = sanitizeTicketSlug(ticketId);
  for (let attempt = 0; attempt < 9; attempt++) {
    const slug = attempt ? id + "-" + crypto.randomBytes(2).toString("hex") : id;
    const worktreePath = path.join(repo, ".superagent-worktrees", slug);
    const branchName = detached ? null : "superagent/" + slug;
    if (!fs.lstatSync(worktreePath, { throwIfNoEntry: false }) && !findRegisteredWorktree(repo, worktreePath) &&
        (!branchName || runGit(repo, ["show-ref", "--verify", "--quiet", "refs/heads/" + branchName], { allowFailure: true }).exitCode === 1)) {
      return { worktreePath, branchName };
    }
  }
  throw new Error(`无法为工单 ${ticketId} 分配独立工作副本。`);
}

export class TicketWorkspaceOccupiedError extends Error {}

// Record conventional, reproducible outputs of the projects actually checked out.
// Keep the registration in Git's private worktree directory, outside the worker checkout.
function registerBuildCaches(worktree: string): void {
  const manifest = cacheRegistrationFile(worktree);
  if (fs.existsSync(manifest)) return;
  const markers = runGit(worktree, ["ls-files", "-z", "--", ":(glob)**/Cargo.toml",
    ":(glob)**/package.json", ":(glob)**/build.gradle", ":(glob)**/build.gradle.kts"]).stdout;
  const roots = new Set<string>();
  for (const file of markers.split("\0").filter(Boolean)) {
    const dir = path.posix.dirname(file);
    const marker = path.posix.basename(file);
    const names = marker === "Cargo.toml" ? ["target"] : marker === "package.json" ? ["node_modules"] : [".gradle", "build"];
    for (const name of names) roots.add(path.posix.join(dir, name));
  }
  fs.writeFileSync(manifest, JSON.stringify([...roots]), { flag: "wx" });
}

function cacheRegistrationFile(worktree: string): string {
  const directory = runGit(worktree, ["rev-parse", "--absolute-git-dir"]).stdout.trim();
  return path.join(directory, "superagent-build-caches.json");
}

export function assertIgnoredFilesReclaimable(worktree: string): void {
  const ignored = runGit(worktree, ["ls-files", "--others", "--ignored", "--exclude-standard", "-z"], { maxBuffer: Infinity }).stdout;
  if (!ignored) return;
  const manifest = cacheRegistrationFile(worktree);
  const roots: string[] = fs.existsSync(manifest) ? JSON.parse(fs.readFileSync(manifest, "utf8")) : [];
  const sensitive = /(?:^|\/)(?:\.env(?:\.[^/]*)?|credentials(?:\.[^/]*)?|id_(?:rsa|ed25519)|[^/]+\.(?:key|pem|pfx|p12|jks|keystore))$/i;
  const unknown = ignored.split("\0").find(file => file &&
    (sensitive.test(file) || !roots.some(root => file.startsWith(root + "/"))));
  if (unknown) throw new Error("已保留未登记或含敏感资料的忽略文件：" + unknown);
}

// The database records this exact path, branch and commit before any Git refs or
// checkout are created. Retrying completes the same plan after an interrupted host.
export function ensureTicketWorktree(repo: string, ticketId: string, worktreePath: string, branch: string | null, base: string, pinBaseline: boolean) {
  if (fs.lstatSync(worktreePath, { throwIfNoEntry: false })?.isSymbolicLink()) throw new TicketWorkspaceOccupiedError("目录已改为链接");
  verifyManagedLocation(repo, ticketId, worktreePath, branch);
  ensureWorktreesExcludedFromGit(repo);
  if (pinBaseline) {
    const ref = ticketBaselineRef(ticketId);
    const existing = runGit(repo, ["rev-parse", "--verify", "--quiet", ref], { allowFailure: true });
    if (existing.exitCode !== 0) runGit(repo, ["update-ref", "--no-deref", ref, base, ""]);
    else if (existing.stdout.trim() !== base) throw new Error(`工单基线引用已改变：${ref}`);
  }
  const worktrees = listRegisteredWorktrees(repo);
  const registered = worktrees.find(entry => entry.canonicalWorktreePath === canonicalPath(worktreePath));
  const matches = registered?.head === base &&
    (branch ? registered.branchRef === "refs/heads/" + branch : registered.detached);
  if (registered && (!matches || registered.locked)) {
    throw new TicketWorkspaceOccupiedError("工作副本已被锁定或其登记与原基线不同");
  }
  if (fs.lstatSync(worktreePath, { throwIfNoEntry: false })) {
    if (!registered) throw new TicketWorkspaceOccupiedError("目录已存在，但未登记为本工单的工作副本");
    let status: string;
    try {
      verifyReportWorktree(repo, ticketId, worktreePath, branch, base);
      status = runGit(worktreePath, ["--no-optional-locks", "status", "--porcelain", "-z", "-uall",
        "--ignored=matching", "--ignore-submodules=none"]).stdout;
    } catch (error) {
      throw new TicketWorkspaceOccupiedError((error as Error).message, { cause: error });
    }
    if (status) throw new TicketWorkspaceOccupiedError("检出未完成或目录已有本地改动");
  } else {
    if (registered) removeOwnedWorktree(repo, ticketId, worktreePath, branch, false, base);
    if (branch) {
      const ref = "refs/heads/" + branch;
      if (worktrees.some(entry => entry !== registered && entry.branchRef === ref)) throw new TicketWorkspaceOccupiedError("工单分支已被其他工作副本占用");
      const tip = runGit(repo, ["rev-parse", "--verify", "--quiet", ref], { allowFailure: true });
      if (tip.exitCode === 0 && tip.stdout.trim() !== base) throw new TicketWorkspaceOccupiedError(`工单分支已离开创建基线：${branch}`);
      if (tip.exitCode === 0) runGit(repo, ["worktree", "add", "--", worktreePath, branch]);
      else runGit(repo, ["worktree", "add", "-b", branch, "--", worktreePath, base]);
    } else {
      runGit(repo, ["worktree", "add", "--detach", "--", worktreePath, base]);
    }
    verifyReportWorktree(repo, ticketId, worktreePath, branch, base);
  }
  registerBuildCaches(worktreePath);
}

export function verifyManagedLocation(repo: string, id: string, worktree: string, branch: string | null): void {
  const slug = path.basename(worktree);
  const expected = path.join(canonicalPath(repo), ".superagent-worktrees", slug);
  if (!(slug === id || slug.replace(/-[a-f0-9]{4}$/, "") === id) || (branch !== null && branch !== "superagent/" + slug) ||
    fs.lstatSync(path.dirname(worktree), { throwIfNoEntry: false })?.isSymbolicLink() ||
    path.relative(expected, canonicalPath(worktree)) !== "" || fs.lstatSync(worktree, { throwIfNoEntry: false })?.isSymbolicLink()) {
    throw new Error("工作副本路径或分支与工单归属不符");
  }
}

// Detached report worktrees have no branch ref to establish ownership.
export function verifyReportWorktree(repo: string, id: string, wt: string, branch: string | null, base: string): void {
  verifyManagedLocation(repo, id, wt, branch);
  verifyExistingWorktree(repo, wt, branch);
  const common = (root: string) => canonicalPath(runGit(root, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).stdout.trim());
  if (common(repo) !== common(wt) || runGit(wt, ["rev-parse", "HEAD"]).stdout.trim() !== base ||
      (!branch && runGit(wt, ["symbolic-ref", "-q", "HEAD"], { allowFailure: true }).exitCode !== 1)) {
    throw new Error("工单工作副本的仓库、分支或基线已变化");
  }
}

export function removeOwnedWorktree(repo: string, id: string, worktree: string, branch: string | null, discard: boolean, detachedBase?: string): void {
  verifyManagedLocation(repo, id, worktree, branch);
  if (fs.existsSync(worktree)) verifyExistingWorktree(repo, worktree, branch);
  const registered = findRegisteredWorktree(repo, worktree);
  if (!registered) return;
  if (branch ? registered.branchRef !== "refs/heads/" + branch : !registered.detached || registered.head !== detachedBase) throw new Error("工作副本登记分支已变化");
  // Even for a missing directory Git can remove a single registration. Never prune the whole repository.
  runGit(repo, ["worktree", "remove", ...(discard ? ["--force"] : []), "--", worktree]);
}

export function removeOwnedBranch(repo: string, branch: string, expectedTip: string): void {
  const ref = "refs/heads/" + branch;
  if (listRegisteredWorktrees(repo).some(entry => entry.branchRef === ref)) throw new Error("分支仍由工作副本使用：" + branch);
  runGit(repo, ["update-ref", "--no-deref", "-d", ref, expectedTip]);
}

// Git on Windows can delete the .git pointer and half a checkout before a locked
// file makes "worktree remove" fail. Hand off the entire verified tree by one
// rename. In-progress disposal lives in a private Git directory and can resume
// with no working Git checkout, even after a process or machine restart.
export function reclaimOwnedWorktree(repo: string, id: string, wt: string, branch: string | null, sha: string): void {
  verifyManagedLocation(repo, id, wt, branch);
  if (sanitizeTicketSlug(id) !== id || !/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(sha)) throw new Error("回收标识无效。");
  const registration = findRegisteredWorktree(repo, wt);
  if (registration && (registration.locked || registration.head !== sha ||
      (branch ? registration.branchRef !== "refs/heads/" + branch : !registration.detached))) {
    throw new Error("工作副本已锁定或登记与预期提交不符。");
  }
  const common = fs.realpathSync.native(runGit(repo, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).stdout.trim());
  const parent = path.dirname(wt);
  // git worktrees may be on a different disk from the common Git directory.
  const anchor = fs.existsSync(parent) && fs.statSync(parent).dev !== fs.statSync(common).dev ? fs.realpathSync.native(parent) : common;
  const root = path.join(anchor, "superagent-reclaim");
  const slot = path.join(root, id + "-" + sha);
  const held = path.join(slot, "worktree");
  const marker = path.join(slot, "owner");
  const owner = JSON.stringify({ id, sha, branch, worktree: path.join(canonicalPath(repo), ".superagent-worktrees", path.basename(wt)) });
  const exists = (file: string) => Boolean(fs.lstatSync(file, { throwIfNoEntry: false }));
  const requireDirectory = (parent: string, dir: string) => {
    const info = fs.lstatSync(dir);
    if (!info.isDirectory() || info.isSymbolicLink() || path.relative(parent, fs.realpathSync.native(dir)) !== path.basename(dir)) {
      throw new Error("回收目录归属已变化：" + dir);
    }
  };
  if (!exists(wt) && !exists(slot)) {
    removeOwnedWorktree(repo, id, wt, branch, false, sha);
    return;
  }
  if (!exists(root)) fs.mkdirSync(root);
  requireDirectory(anchor, root);
  if (!exists(slot)) fs.mkdirSync(slot);
  requireDirectory(root, slot);
  if (!exists(marker)) {
    if (fs.readdirSync(slot).length) throw new Error("回收目录缺少归属记录。");
    fs.writeFileSync(marker, owner, { flag: "wx" });
  }
  if (fs.lstatSync(marker).isSymbolicLink() || fs.readFileSync(marker, "utf8") !== owner) throw new Error("回收目录归属不符。");
  if (exists(wt)) {
    verifyExistingWorktree(repo, wt, branch);
    if (exists(held)) throw new Error("工作副本路径已被重新占用。");
    fs.renameSync(wt, held);
  }
  removeOwnedWorktree(repo, id, wt, branch, false, sha);
  if (exists(held)) {
    requireDirectory(slot, held);
    fs.rmSync(held, { recursive: true, maxRetries: 2, retryDelay: 50 });
  }
  fs.unlinkSync(marker);
  fs.rmdirSync(slot);
}
