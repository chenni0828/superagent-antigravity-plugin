import fs from "node:fs";
import path from "node:path";
import type { BaselineMode } from "../shared/types.js";
import { parsePorcelainZ } from "./diff.js";
import {
  assertGitRepo,
  ensureCommitIdentityArgs,
  ensureWorktreesExcludedFromGit,
  runGit,
  runGitBuffer,
  type RepoInfo,
} from "./worktree.js";

const workspacePaths = ["--", ".", ":(top,exclude,glob).superagent-worktrees/**"];
const unmergedCodes = new Set(["UU", "AA", "DD", "AU", "UA", "DU", "UD"]);
const maxUntrackedFiles = 500;
const maxUntrackedBytes = 20 * 1024 * 1024;
const snapshotLimitAdvice = '可在主仓创建首次提交，将构建产物或大文件加入 .gitignore，或在已有提交的仓库用 baselineMode="ref" 接力。';

function readWorkspaceStatus(repoRoot: string) {
  return parsePorcelainZ(runGit(repoRoot, [
    "--no-optional-locks", "status", "--porcelain=v1", "-z", "--untracked-files=all", ...workspacePaths,
  ], { maxBuffer: Infinity }).stdout);
}

export interface WorkspaceGitState {
  repoRoot: string;
  currentBranch: string;
  hasHead: boolean;
  headSha: string | null;
  isDirty: boolean;
  dirtyFileCount: number;
  stagedCount: number;
  unstagedCount: number;
  untrackedFileCount: number;
  nearSnapshotLimit?: boolean;
  sampleFiles: string[];
}

export function inspectWorkspaceGitState(workspaceRoot: string): WorkspaceGitState {
  const { repoRoot, currentBranch, headCommitSha: headSha } = assertGitRepo(workspaceRoot);
  const entries = readWorkspaceStatus(repoRoot);
  let stagedCount = 0;
  let unstagedCount = 0;
  let untrackedFileCount = 0;
  const sampleFiles: string[] = [];
  for (const entry of entries.values()) {
    if (entry.staged) stagedCount++;
    if (entry.unstaged) unstagedCount++;
    if (entry.untracked) untrackedFileCount++;
    if (sampleFiles.length < 8) sampleFiles.push(entry.relPath);
  }
  return {
    repoRoot, currentBranch, hasHead: headSha !== null, headSha, isDirty: entries.size > 0,
    dirtyFileCount: entries.size, stagedCount, unstagedCount, untrackedFileCount, sampleFiles,
    ...(untrackedFileCount >= 400 ? { nearSnapshotLimit: true } : {}),
  };
}

export function validateBaselineRequest(mode?: BaselineMode, baseRef?: string): void {
  if (mode !== "ref" && baseRef !== undefined) throw new Error("仅 baselineMode=ref 可传 baseRef。");
  if (mode === "ref" && (!baseRef?.trim() || baseRef.trim().startsWith("-"))) {
    throw new Error("ref 基线需要非空且不以 '-' 开头的 baseRef（分支或提交）。");
  }
}

export interface ResolvedTicketBaseline {
  baselineMode: BaselineMode;
  baselineRef: string | null;
  originHeadSha: string | null;
  baseCommitSha: string;
}

export function snapshotWorkspaceTree(repoRoot: string): string {
  ensureWorktreesExcludedFromGit(repoRoot);
  const entries = [...readWorkspaceStatus(repoRoot).values()];
  const conflict = entries.find(entry => unmergedCodes.has(entry.gitStatusCode));
  if (conflict) throw new Error(`主工作区存在未合并的路径 ${conflict.relPath}，请先解决冲突再选择 working_tree。`);
  const untracked = entries.filter(entry => entry.untracked);
  if (untracked.length > maxUntrackedFiles) {
    const examples = untracked.slice(maxUntrackedFiles, maxUntrackedFiles + 3).map(entry => entry.relPath);
    throw new Error(`主工作区有 ${untracked.length} 个未跟踪文件，快照上限为 ${maxUntrackedFiles} 个。超限路径示例：${examples.join("、")}。${snapshotLimitAdvice}`);
  }
  for (const entry of untracked) {
    const stat = fs.lstatSync(path.join(repoRoot, entry.relPath));
    if (stat.isFile() && stat.size > maxUntrackedBytes) {
      throw new Error(`未跟踪文件 ${entry.relPath} 占 ${stat.size / (1024 * 1024)} MiB（${stat.size} 字节），超过单文件快照上限 20 MiB。${snapshotLimitAdvice}`);
    }
  }

  // Starting with the real staged paths also keeps files explicitly added with git add -f.
  const staged = runGitBuffer(repoRoot, ["--no-optional-locks", "ls-files", "--stage", "-z", ...workspacePaths],
    { maxBuffer: Infinity }).stdout;
  const gitDir = runGit(repoRoot, ["rev-parse", "--absolute-git-dir"]).stdout.trim();
  const directory = fs.mkdtempSync(path.join(gitDir, "superagent-index-"));
  const env = { GIT_INDEX_FILE: path.join(directory, "index") };
  try {
    runGit(repoRoot, ["read-tree", "--empty"], { env });
    runGit(repoRoot, ["update-index", "-z", "--index-info"], { env, input: staged });
    runGit(repoRoot, ["add", "-u"], { env });
    if (untracked.length) {
      const paths = Buffer.from(untracked.map(entry => entry.relPath + "\0").join(""));
      runGit(repoRoot, ["--literal-pathspecs", "add", "-A", "--pathspec-from-file=-", "--pathspec-file-nul"],
        { env, input: paths });
    }
    return runGit(repoRoot, ["write-tree"], { env }).stdout.trim();
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

export function resolveTicketBaseline(
  repo: RepoInfo,
  ticketId: string,
  requestedMode: BaselineMode,
  baseRef?: string
): ResolvedTicketBaseline {
  validateBaselineRequest(requestedMode, baseRef);
  const { repoRoot, headCommitSha: originHeadSha } = repo;
  if (requestedMode === "head") {
    if (!originHeadSha) {
      throw new Error(
        '目标 Git 仓库尚无首次提交（HEAD 不存在），无法使用 head 基线；请改用 baselineMode="working_tree" 或先创建首次提交。'
      );
    }
    return {
      baselineMode: "head", baselineRef: null, originHeadSha, baseCommitSha: originHeadSha,
    };
  }
  if (requestedMode === "ref") {
    const baselineRef = baseRef!.trim();
    const commit = runGit(repoRoot, ["rev-parse", "--verify", "--end-of-options", `${baselineRef}^{commit}`], { allowFailure: true });
    const baseCommitSha = commit.stdout.trim();
    if (commit.exitCode !== 0 || runGit(repoRoot, ["cat-file", "-t", baseCommitSha]).stdout.trim() !== "commit") {
      throw new Error(`baseRef ${baselineRef} 未解析到有效的 Git 提交。`);
    }
    return { baselineMode: "ref", baselineRef, originHeadSha, baseCommitSha };
  }

  const snapshotTreeSha = snapshotWorkspaceTree(repoRoot);
  if (originHeadSha) {
    const headTreeSha = runGit(repoRoot, ["rev-parse", "--verify", `${originHeadSha}^{tree}`]).stdout.trim();
    if (snapshotTreeSha === headTreeSha) {
      return { baselineMode: "head", baselineRef: null, originHeadSha, baseCommitSha: originHeadSha };
    }
  }
  const parentArgs = originHeadSha ? ["-p", originHeadSha] : [];
  const baseCommitSha = runGit(repoRoot, [
    ...ensureCommitIdentityArgs(repoRoot), "commit-tree", snapshotTreeSha, ...parentArgs,
    "-m", `SuperAgent ${ticketId} working tree baseline`,
  ]).stdout.trim();
  return { baselineMode: "working_tree", baselineRef: null, originHeadSha, baseCommitSha };
}
