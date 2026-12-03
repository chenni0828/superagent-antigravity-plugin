import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type {
  FileChangeEntry,
  FileDiffPage,
  TicketChangesSnapshot,
} from "../shared/types.js";
import { runGit } from "./worktree.js";

const MAX_PAGE_LINES = 400;
const MAX_SERIALIZED_PAGE_BYTES = 24 * 1024;

interface MutableFileFlags {
  relPath: string;
  staged: boolean;
  unstaged: boolean;
  untracked: boolean;
  committedSinceBase: boolean;
  gitStatusCode: string;
}

function normalizeRelPath(p: string): string {
  return p.replace(/\\/g, "/");
}

function resolveInsideWorktree(worktreePath: string, relPath: string): string {
  const root = path.resolve(worktreePath);
  const target = path.resolve(root, relPath);
  const relative = path.relative(root, target);
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error(`路径越界 (OUTSIDE_WORKTREE): ${relPath}`);
  }
  return target;
}

export function parsePorcelainZ(output: string): Map<string, MutableFileFlags> {
  const map = new Map<string, MutableFileFlags>();
  const tokens = output.split("\0");
  let i = 0;
  while (i < tokens.length) {
    const token = tokens[i];
    i += 1;
    if (!token || token.length < 4) {
      continue;
    }
    const xy = token.slice(0, 2);
    const filePath = token.slice(3);
    const x = xy[0] ?? " ";
    const y = xy[1] ?? " ";
    // Rename/copy entries carry an extra NUL-separated original path.
    if (x === "R" || x === "C" || y === "R" || y === "C") {
      i += 1;
    }

    const untracked = xy === "??";
    const staged = !untracked && x !== " " && x !== "?";
    const unstaged = !untracked && y !== " " && y !== "?";

    const previous = map.get(filePath);
    map.set(filePath, {
      relPath: filePath,
      staged: staged || Boolean(previous?.staged),
      unstaged: unstaged || Boolean(previous?.unstaged),
      untracked: untracked || Boolean(previous?.untracked),
      committedSinceBase: false,
      gitStatusCode: untracked && previous ? previous.gitStatusCode : xy,
    });
  }
  return map;
}

function parseCommittedSinceBase(
  worktreePath: string,
  baseCommitSha: string
): Map<string, string> {
  const result = new Map<string, string>();
  const diffRes = runGit(
    worktreePath,
    ["diff", "--name-status", "-z", `${baseCommitSha}..HEAD`]
  );
  if (!diffRes.stdout) {
    return result;
  }
  const tokens = diffRes.stdout.split("\0");
  let i = 0;
  while (i < tokens.length) {
    const status = tokens[i];
    i += 1;
    if (!status) {
      continue;
    }
    if (status.startsWith("R") || status.startsWith("C")) {
      const _oldPath = tokens[i];
      const newPath = tokens[i + 1];
      i += 2;
      if (newPath) {
        result.set(normalizeRelPath(newPath), status);
      }
    } else {
      const filePath = tokens[i];
      i += 1;
      if (filePath) {
        result.set(normalizeRelPath(filePath), status);
      }
    }
  }
  return result;
}

function classifyStatus(flags: MutableFileFlags, committedCode?: string): FileChangeEntry["status"] {
  if (flags.untracked) {
    return "untracked";
  }
  const x = flags.gitStatusCode[0] ?? " ";
  const y = flags.gitStatusCode[1] ?? " ";
  if (x === "D" || y === "D") {
    return "deleted";
  }
  if (x === "R" || y === "R" || committedCode?.startsWith("R")) {
    return "renamed";
  }
  if (x === "A" || y === "A" || committedCode === "A") {
    return "added";
  }
  if (!flags.staged && !flags.unstaged && flags.committedSinceBase) {
    return "committed";
  }
  return "modified";
}

function isInsideRealRoot(worktreePath: string, targetPath: string): boolean {
  const relative = path.relative(fs.realpathSync.native(worktreePath), fs.realpathSync.native(targetPath));
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function lstatSnapshotPath(absPath: string, status: FileChangeEntry["status"]) {
  try {
    return fs.lstatSync(absPath);
  } catch (error) {
    if (status === "deleted" && (error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

function snapshotPath(root: string, relPath: string, absPath: string, status: FileChangeEntry["status"]) {
  try {
    const stat = lstatSnapshotPath(absPath, status);
    const isSymlink = stat?.isSymbolicLink() ?? false;
    // Check the containing directory for a link, or the nearest remaining ancestor for a deletion.
    let target = stat && !isSymlink ? absPath : path.dirname(absPath);
    while (!stat && target !== root && !fs.lstatSync(target, { throwIfNoEntry: false })) {
      target = path.dirname(target);
    }
    if (!isInsideRealRoot(root, target)) {
      throw new Error("真实路径越界 (OUTSIDE_WORKTREE)");
    }
    // Git reports a file replaced by a directory as a deletion plus separate entries for its new children.
    const nested = stat?.isDirectory() && fs.existsSync(path.join(absPath, ".git"));
    if (!stat || (status === "deleted" && stat.isDirectory() && !nested)) {
      return { isSymlink, sizeBytes: 0, digest: "sha:DELETED" };
    }
    if (stat.isDirectory()) {
      const index = runGit(root, ["--literal-pathspecs", "ls-files", "--stage", "-z", "--", relPath]).stdout;
      const head = nested ? runGit(absPath, ["rev-parse", "--verify", "--quiet", "HEAD"], { allowFailure: true }) : null;
      if (head && head.exitCode !== 0 && head.exitCode !== 1) throw new Error(head.stderr);
      if (nested && head?.exitCode === 1 || !index.startsWith("160000 ")) {
        const snapshotError = head?.exitCode === 1 ? "嵌套仓库尚无 HEAD" : "嵌套目录未登记为 gitlink";
        return { isSymlink, sizeBytes: 0, digest: snapshotError, snapshotError };
      }
      if (nested && runGit(absPath, ["status", "--porcelain=v1", "-uall", "--ignored=matching"]).stdout) {
        return { isSymlink, sizeBytes: 0, digest: "dirty-gitlink", snapshotError: "嵌套仓库含本地改动" };
      }
      return { isSymlink, sizeBytes: 0, digest: `directory:${head?.stdout.trim() ?? "uninitialized"}:${index}` };
    }
    if (!isSymlink && !stat.isFile()) throw new Error("不支持的文件类型");
    const content = isSymlink ? fs.readlinkSync(absPath, { encoding: "buffer" }) : fs.readFileSync(absPath);
    const sha = crypto.createHash("sha256").update(content).digest("hex");
    return { isSymlink, sizeBytes: isSymlink ? 0 : stat.size, digest: `${isSymlink ? "symlink" : "sha"}:${sha}` };
  } catch (error) {
    const { code, message } = error as NodeJS.ErrnoException;
    throw new Error(`无法生成 ${relPath} 的快照${code ? ` (${code})` : ""}: ${message}`, { cause: error });
  }
}

function jsonStringBytes(text: string): number {
  return Buffer.byteLength(JSON.stringify(text), "utf8") - 2; // exclude quotes
}

function splitsSurrogatePair(line: string, offset: number): boolean {
  const left = line.charCodeAt(offset - 1);
  const right = line.charCodeAt(offset);
  return left >= 0xd800 && left <= 0xdbff && right >= 0xdc00 && right <= 0xdfff;
}

function fittingLineEnd(line: string, start: number, budget: number): number {
  // Every UTF-16 unit costs at least one JSON byte. Only inspect a page-sized prefix.
  let high = Math.min(line.length, start + budget);
  if (splitsSurrogatePair(line, high)) high--;
  if (jsonStringBytes(line.slice(start, high)) <= budget) return high;
  let low = start;
  while (low < high) {
    let mid = Math.ceil((low + high) / 2);
    if (splitsSurrogatePair(line, mid)) mid++;
    if (jsonStringBytes(line.slice(start, mid)) <= budget) low = mid;
    else {
      high = mid - 1;
      if (splitsSurrogatePair(line, high)) high--;
    }
  }
  return low;
}

function isBinaryBuffer(buf: Buffer): boolean {
  const sampleLen = Math.min(buf.length, 8192);
  for (let i = 0; i < sampleLen; i += 1) {
    if (buf[i] === 0) {
      return true;
    }
  }
  return false;
}

export function listTicketChanges(
  ticketId: string,
  worktreePath: string,
  baseCommitSha: string
): TicketChangesSnapshot {
  const resolvedWorktree = path.resolve(worktreePath);
  if (!fs.existsSync(resolvedWorktree)) {
    throw new Error(`工单 worktree 目录不存在: ${resolvedWorktree}`);
  }

  const headCommitSha = runGit(resolvedWorktree, ["rev-parse", "HEAD"]).stdout.trim();
  const statusOut = runGit(resolvedWorktree, [
    "--no-optional-locks",
    "status",
    "--porcelain=v1",
    "-z",
    "-uall",
    "--ignore-submodules=none",
  ]).stdout;

  const porcelainMap = parsePorcelainZ(statusOut);
  const committedMap = parseCommittedSinceBase(resolvedWorktree, baseCommitSha);

  for (const [relPath, code] of committedMap.entries()) {
    const existing = porcelainMap.get(relPath);
    if (existing) {
      existing.committedSinceBase = true;
    } else {
      porcelainMap.set(relPath, {
        relPath,
        staged: false,
        unstaged: false,
        untracked: false,
        committedSinceBase: true,
        gitStatusCode: code,
      });
    }
  }

  const sortedPaths = [...porcelainMap.keys()].sort((a, b) => a.localeCompare(b));
  const hash = crypto.createHash("sha256");
  hash.update(`base:${baseCommitSha}\nhead:${headCommitSha}\n`);

  const files: FileChangeEntry[] = [];
  for (const relPath of sortedPaths) {
    const flags = porcelainMap.get(relPath)!;
    const absPath = resolveInsideWorktree(resolvedWorktree, relPath);
    const status = classifyStatus(flags, committedMap.get(relPath));
    const { isSymlink, sizeBytes, digest, snapshotError } = snapshotPath(resolvedWorktree, relPath, absPath, status);

    hash.update(
      `file:${relPath}|${status}|s=${flags.staged}|u=${flags.unstaged}|ut=${flags.untracked}|c=${flags.committedSinceBase}|sym=${isSymlink}|sz=${sizeBytes}\n`
    );
    hash.update(`${digest}\n`);

    files.push({
      path: relPath,
      absolutePath: absPath,
      fileUri: pathToFileURL(absPath).href,
      status,
      staged: flags.staged,
      unstaged: flags.unstaged,
      untracked: flags.untracked,
      committedSinceBase: flags.committedSinceBase,
      sizeBytes, snapshotError,
    });
  }

  const trackedStat = runGit(resolvedWorktree, ["--no-optional-locks", "diff", "--stat", baseCommitSha], {
    allowFailure: true,
  }).stdout.trim();
  const untrackedCount = files.filter((f) => f.untracked).length;
  const statLines: string[] = [];
  if (trackedStat) {
    statLines.push(trackedStat);
  }
  if (untrackedCount > 0) {
    statLines.push(`未跟踪新文件: ${untrackedCount} 个`);
  }
  if (statLines.length === 0) {
    statLines.push("无文件变更");
  }

  return {
    ticketId,
    worktreePath: resolvedWorktree,
    baseCommitSha,
    headCommitSha,
    snapshotHash: hash.digest("hex"),
    totalFiles: files.length,
    files,
    statSummary: statLines.join("\n"),
  };
}

export function getTicketFileDiff(
  ticketId: string,
  worktreePath: string,
  baseCommitSha: string,
  relFilePath: string,
  offsetLines = 0,
  limitLines = 200,
  offsetChars = 0
): FileDiffPage {
  const normalizedPath = normalizeRelPath(relFilePath.trim());
  const snapshot = listTicketChanges(ticketId, worktreePath, baseCommitSha);
  const entry = snapshot.files.find((f) => f.path === normalizedPath);
  if (!entry) {
    throw new Error(`文件不在当前工单变更列表中: ${normalizedPath}`);
  }

  let fullDiffText = "";
  if (entry.snapshotError) fullDiffText = entry.snapshotError;
  else if (entry.untracked) {
    const lstat = fs.lstatSync(entry.absolutePath);
    if (lstat.isSymbolicLink()) {
      const linkTarget = fs.readlinkSync(entry.absolutePath);
      fullDiffText = [
        `diff --git a/${entry.path} b/${entry.path}`,
        "new file mode 120000",
        "--- /dev/null",
        `+++ b/${entry.path}`,
        "@@ -0,0 +1 @@",
        `+${linkTarget}`,
      ].join("\n");
    } else {
      if (!isInsideRealRoot(snapshot.worktreePath, entry.absolutePath)) {
        throw new Error(`路径越界，禁止读取 worktree 之外的链接目标: ${entry.path}`);
      }
      const buf = fs.readFileSync(entry.absolutePath);
      if (isBinaryBuffer(buf)) {
        fullDiffText = `Binary untracked file: ${entry.path} (${buf.length} bytes)`;
      } else {
        const text = buf.toString("utf-8");
        const rawLines = text.length === 0 ? [] : text.replace(/\r\n/g, "\n").split("\n");
        const header = [
          `diff --git a/${entry.path} b/${entry.path}`,
          "new file mode 100644",
          "--- /dev/null",
          `+++ b/${entry.path}`,
          `@@ -0,0 +1,${rawLines.length} @@`,
        ];
        fullDiffText = [...header, ...rawLines.map((line) => `+${line}`)].join("\n");
      }
    }
  } else {
    const diffRes = runGit(
      snapshot.worktreePath,
      ["diff", "--no-color", baseCommitSha, "--", entry.path],
      { allowFailure: true, maxBuffer: Infinity }
    );
    if (diffRes.exitCode !== 0) {
      throw new Error(
        `读取文件 ${entry.path} Diff 失败 (exit=${diffRes.exitCode}): ${diffRes.stderr.trim() || "git diff 失败"}`
      );
    }
    fullDiffText = diffRes.stdout.replace(/\n$/, "");
    if (!fullDiffText && entry.status === "added") {
      try {
        const lstat = fs.lstatSync(entry.absolutePath);
        if (lstat.isSymbolicLink()) {
          fullDiffText = `symlink -> ${fs.readlinkSync(entry.absolutePath)}`;
        } else if (lstat.isFile() && isInsideRealRoot(snapshot.worktreePath, entry.absolutePath)) {
          const buf = fs.readFileSync(entry.absolutePath);
          fullDiffText = isBinaryBuffer(buf)
            ? `Binary added file: ${entry.path} (${buf.length} bytes)`
            : buf.toString("utf-8");
        }
      } catch {
        // File may have been deleted after staging.
      }
    }
  }

  return paginateFileDiff(ticketId, entry.path, entry.status, snapshot.snapshotHash, fullDiffText, offsetLines, limitLines, offsetChars);
}

export function listFrozenChanges(ticketId: string, repo: string, baseSha: string, candidateSha: string, snapshotHash: string): TicketChangesSnapshot {
  const raw = runGit(repo, ["diff", "--raw", "--no-renames", "--no-abbrev", "-z", baseSha, candidateSha, "--"]).stdout.split("\0");
  const blobs: string[] = [];
  const files: FileChangeEntry[] = [];
  for (let i = 0; raw[i]; i += 2) {
    const [, newMode, , newId, code] = raw[i]!.split(" ");
    const name = raw[i + 1]!;
    const absolutePath = resolveInsideWorktree(repo, name);
    const status = code === "D" ? "deleted" : code === "A" ? "added" : "modified";
    blobs.push(status === "deleted" || newMode === "160000" ? "" : newId!);
    files.push({ path: name, absolutePath, fileUri: "", status, staged: false, unstaged: false, untracked: false, committedSinceBase: true, sizeBytes: 0 });
  }
  const existing = blobs.filter(Boolean);
  if (existing.length) {
    const sizes = runGit(repo, ["cat-file", "--batch-check=%(objectsize)"], {
      input: Buffer.from(existing.join("\n") + "\n")
    }).stdout.trim().split(/\r?\n/);
    let pos = 0;
    blobs.forEach((id, index) => { if (id) files[index]!.sizeBytes = Number(sizes[pos++]); });
  }
  return { ticketId, worktreePath: repo, baseCommitSha: baseSha, headCommitSha: candidateSha, snapshotHash,
    totalFiles: files.length, files, statSummary: runGit(repo, ["diff", "--stat", baseSha, candidateSha, "--"]).stdout.trim() };
}

export function getFrozenFileDiff(ticketId: string, repo: string, baseSha: string, candidateSha: string, snapshotHash: string,
  filePath: string, offsetLines = 0, limitLines = 200, offsetChars = 0): FileDiffPage {
  const name = normalizeRelPath(filePath);
  resolveInsideWorktree(repo, name);
  const flags = ["--no-renames", "--no-ext-diff", "--no-textconv", "--no-color"];
  const code = runGit(repo, ["--literal-pathspecs", "diff", ...flags, "--name-status", "-z", baseSha, candidateSha, "--", name]).stdout.split("\0");
  if (code.length !== 3 || code[1] !== name) throw new Error("文件不在冻结候选变更列表中：" + name);
  const content = runGit(repo, ["--literal-pathspecs", "diff", ...flags, "--binary", "--full-index", baseSha, candidateSha, "--", name],
    { maxBuffer: Infinity }).stdout.replace(/\n$/, "");
  return paginateFileDiff(ticketId, name, code[0] === "D" ? "deleted" : code[0] === "A" ? "added" : "modified",
    snapshotHash, content, offsetLines, limitLines, offsetChars);
}

function paginateFileDiff(ticketId: string, filePath: string, status: FileChangeEntry["status"], snapshotHash: string,
  fullDiffText: string, offsetLines: number, limitLines: number, offsetChars: number): FileDiffPage {
  const safeOffset = Math.max(0, Math.floor(offsetLines));
  const safeLimit = Math.max(1, Math.min(MAX_PAGE_LINES, Math.floor(limitLines)));
  const allLines = fullDiffText ? fullDiffText.split("\n") : [];
  const totalLines = allLines.length;
  const page = {
    ticketId,
    filePath, snapshotHash, status,
    offsetLines: safeOffset,
    offsetChars,
    limitLines: safeLimit,
    totalLines,
    nextOffsetLines: safeOffset,
    nextOffsetChars: offsetChars,
    hasMore: false,
    content: "",
  };
  const firstLine = allLines[safeOffset] ?? "";
  if (!Number.isInteger(offsetChars) || offsetChars < 0 || offsetChars > firstLine.length || splitsSurrogatePair(firstLine, offsetChars)) {
    throw new Error("offsetChars 必须是行内有效的 UTF-16 偏移，请使用上一页返回的游标。");
  }
  // Reserve metadata including the largest possible cursors before filling content.
  let remaining = MAX_SERIALIZED_PAGE_BYTES - Buffer.byteLength(JSON.stringify({
    ...page, nextOffsetLines: totalLines, nextOffsetChars: Number.MAX_SAFE_INTEGER,
  }));
  const parts: string[] = [];
  while (page.nextOffsetLines < totalLines && parts.length < safeLimit) {
    const line = allLines[page.nextOffsetLines]!;
    if (parts.length) remaining -= 2; // JSON encodes the joining newline as two bytes
    if (remaining < 0) break;
    const start = page.nextOffsetChars;
    const end = fittingLineEnd(line, start, remaining);
    if (end === start && end < line.length) break;
    const part = line.slice(start, end);
    parts.push(part);
    if (end < line.length) {
      page.nextOffsetChars = end;
      break;
    }
    remaining -= jsonStringBytes(part);
    page.nextOffsetLines++;
    page.nextOffsetChars = 0;
  }
  page.content = parts.join("\n");
  page.hasMore = page.nextOffsetLines < totalLines;
  if (page.hasMore && !parts.length) throw new Error("Diff 页的路径与元数据过长，无法容纳正文。");
  return page;
}

export function assertCompleteSnapshot(snapshot: TicketChangesSnapshot): void {
  const file = snapshot.files.find(entry => entry.snapshotError);
  if (file) throw new Error(`无法完整快照：${file.path}（${file.snapshotError}）`);
}
