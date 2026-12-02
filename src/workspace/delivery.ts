import fs from "node:fs";
import path from "node:path";
import type { DeliveryResult, TicketRecord, WorkspaceApplyResult } from "../shared/types.js";
import { assertCompleteSnapshot, listTicketChanges } from "./diff.js";
import {
  deleteTicketBaselineRef,
  ensureCommitIdentityArgs,
  runGit,
  runGitBuffer,
  sanitizeTicketSlug,
  verifyExistingWorktree,
  verifyExternalGitWorkspace,
} from "./worktree.js";

export interface SaveDeliveryOptions {
  ticketId: string;
  ticketTitle: string;
  repoRoot: string;
  worktreePath: string;
  branchName: string | null;
  baseCommitSha: string;
  workspaceKind?: "managed_worktree" | "external_workspace";
  requireReview: boolean;
  approvedSnapshotHash: string | null;
  expectedSnapshotHash?: string | null;
  alreadyDeliveredCommitSha?: string | null;
  deliveredSnapshotHash?: string | null;
  alreadyDeliveredBranch?: string | null;
  appliedCommitSha?: string | null;
  patchesDir: string;
}

export type SavedTicketDelivery = Omit<DeliveryResult, "worktreeCleaned" | "workspaceApply">;

function verifyCommitAndBranchReachable(
  repoRoot: string,
  deliveredBranch: string,
  deliveredCommitSha: string
): void {
  const verifyCommit = runGit(
    repoRoot,
    ["cat-file", "-e", `${deliveredCommitSha}^{commit}`],
    { allowFailure: true }
  );
  const verifyRef = runGit(
    repoRoot,
    ["rev-parse", "--verify", `refs/heads/${deliveredBranch}`],
    { allowFailure: true }
  );
  if (
    verifyCommit.exitCode !== 0 ||
    verifyRef.exitCode !== 0 ||
    verifyRef.stdout.trim() !== deliveredCommitSha
  ) {
    throw new Error(
      `成果校验失败：保留分支 ${deliveredBranch} 未指向交付提交 ${deliveredCommitSha}。`
    );
  }
}

function resolvePreservedBranchForExternal(
  repoRoot: string,
  ticketId: string,
  deliveredCommitSha: string,
  preferredBranch?: string | null
): string {
  const baseName = preferredBranch?.trim() || `superagent/${sanitizeTicketSlug(ticketId)}`;
  const check = runGit(
    repoRoot,
    ["rev-parse", "--verify", `refs/heads/${baseName}`],
    { allowFailure: true }
  );
  if (check.exitCode !== 0 || check.stdout.trim() === deliveredCommitSha) {
    return baseName;
  }
  // Never rewind an existing branch; check if new commit fast-forwards it.
  const isAncestor = runGit(
    repoRoot,
    ["merge-base", "--is-ancestor", check.stdout.trim(), deliveredCommitSha],
    { allowFailure: true }
  ).exitCode === 0;
  if (isAncestor) {
    return baseName;
  }
  return `${baseName}-${deliveredCommitSha.slice(0, 8)}`;
}

function readPatch(repoRoot: string, from: string, to: string): Buffer {
  return runGitBuffer(repoRoot, [
    "diff", "--binary", "--full-index", "--no-color", "--no-ext-diff", "--no-textconv",
    "--src-prefix=a/", "--dst-prefix=b/", from, to, "--",
  ], { maxBuffer: Infinity }).stdout;
}

function saveVerifiedPatch(
  source: Pick<SaveDeliveryOptions, "repoRoot" | "ticketId" | "baseCommitSha" | "patchesDir" | "appliedCommitSha">,
  deliveredBranch: string, deliveredCommitSha: string, snapshotHash: string | null
): SavedTicketDelivery {
  const { repoRoot, ticketId, baseCommitSha, patchesDir, appliedCommitSha } = source;
  verifyCommitAndBranchReachable(repoRoot, deliveredBranch, deliveredCommitSha);
  let patch = readPatch(repoRoot, baseCommitSha, deliveredCommitSha);
  let filename = `${ticketId}-${deliveredCommitSha.slice(0, 10)}.patch`;
  // Reverting a previous application can restore the baseline tree and still require a nonempty patch.
  if (!patch.length && appliedCommitSha && appliedCommitSha !== deliveredCommitSha) {
    patch = readPatch(repoRoot, appliedCommitSha, deliveredCommitSha);
    filename = `${ticketId}-incremental-${appliedCommitSha.slice(0, 10)}-${deliveredCommitSha.slice(0, 10)}.patch`;
  }
  let patchBackupPath: string | null = null;
  if (patch.length) {
    fs.mkdirSync(patchesDir, { recursive: true });
    patchBackupPath = path.join(patchesDir, filename);
    fs.writeFileSync(patchBackupPath, patch);
  }
  return { ticketId, deliveredBranch, deliveredCommitSha, snapshotHash, patchBackupPath, verifiedReachable: true };
}

function verifiedSavedHash(
  record: { deliveredSnapshotHash?: string | null; approvedSnapshotHash: string | null },
  expected?: string | null
): string | null {
  const saved = record.deliveredSnapshotHash ?? record.approvedSnapshotHash;
  if (expected != null && expected !== saved) {
    throw new Error("期望的快照指纹与已保存的交付记录不符。");
  }
  return saved;
}

export function savedWorkspaceDrift(repo: string, worktree: string, branch: string | null, delivered: string, sha: string): boolean {
  const tip = runGit(repo, ["rev-parse", "--verify", "refs/heads/" + delivered], { allowFailure: true });
  return tip.stdout.trim() !== sha || runGit(worktree, ["rev-parse", "HEAD"]).stdout.trim() !== sha ||
    runGit(worktree, ["branch", "--show-current"]).stdout.trim() !== (branch ?? "") ||
    !!runGit(worktree, ["--no-optional-locks", "status", "--porcelain=v1", "-z", "-uall", "--ignore-submodules=none"]).stdout;
}

export function saveTicketDelivery(opts: SaveDeliveryOptions): SavedTicketDelivery {
  const workspaceKind = opts.workspaceKind ?? "managed_worktree";
  const expectedManagedBranch =
    opts.branchName?.trim() || `superagent/${sanitizeTicketSlug(opts.ticketId)}`;

  if (workspaceKind === "external_workspace") {
    verifyExternalGitWorkspace(
      opts.repoRoot,
      opts.worktreePath,
      opts.baseCommitSha
    );
  } else {
    verifyExistingWorktree(opts.repoRoot, opts.worktreePath, expectedManagedBranch);
  }

  // Delayed-cleanup fast path: ticket was already committed on a prior finalize(cleanupWorktree=false).
  // Verify HEAD === alreadyDeliveredCommitSha, branch points to it, and working tree is completely clean.
  if (opts.alreadyDeliveredCommitSha) {
    const snapshotHash = verifiedSavedHash(opts, opts.expectedSnapshotHash);
    const deliveredBranch = opts.alreadyDeliveredBranch?.trim() || expectedManagedBranch;
    if (savedWorkspaceDrift(opts.repoRoot, opts.worktreePath, opts.branchName, deliveredBranch, opts.alreadyDeliveredCommitSha)) {
      throw new Error("工作副本在保存成果后发生变化，请重新发起运行。");
    }
    return saveVerifiedPatch(opts, deliveredBranch, opts.alreadyDeliveredCommitSha, snapshotHash);
  }

  const snapshot = listTicketChanges(opts.ticketId, opts.worktreePath, opts.baseCommitSha);
  assertCompleteSnapshot(snapshot);
  if (
    opts.expectedSnapshotHash != null &&
    opts.expectedSnapshotHash !== snapshot.snapshotHash
  ) {
    throw new Error(
      `快照指纹不匹配（期望 ${opts.expectedSnapshotHash.slice(0, 12)}，当前 ${snapshot.snapshotHash.slice(0, 12)}），工作区在审阅后发生了新改动，拒绝交付。`
    );
  }

  if (opts.requireReview) {
    if (!opts.approvedSnapshotHash) {
      throw new Error("该工单要求审核，当前尚未通过审核，拒绝保存成果或清理 worktree。");
    }
    if (opts.approvedSnapshotHash !== snapshot.snapshotHash) {
      throw new Error(
        `已审核快照（${opts.approvedSnapshotHash.slice(0, 12)}）与当前工作区快照（${snapshot.snapshotHash.slice(0, 12)}）不一致，请重新审核后再交付。`
      );
    }
  }

  // Stage everything including untracked files so no new file is ever lost.
  runGit(opts.worktreePath, ["add", "-A"]);

  const hasStagedDiff =
    runGit(opts.worktreePath, ["diff", "--cached", "--quiet"], {
      allowFailure: true,
    }).exitCode !== 0;

  if (hasStagedDiff) {
    const idArgs = ensureCommitIdentityArgs(opts.worktreePath);
    const commitMsg = `superagent(${opts.ticketId}): ${opts.ticketTitle.replace(/[\r\n]+/g, " ").slice(0, 120)}`;
    runGit(opts.worktreePath, [...idArgs, "commit", "-m", commitMsg]);
  }

  const deliveredCommitSha = runGit(opts.worktreePath, [
    "rev-parse",
    "HEAD",
  ]).stdout.trim();

  let deliveredBranch: string;
  if (workspaceKind === "external_workspace") {
    // Fetch commit safely into main repo so reviewed output survives even if host kills subagent workspace.
    const commitInMain =
      runGit(opts.repoRoot, ["cat-file", "-e", `${deliveredCommitSha}^{commit}`], {
        allowFailure: true,
      }).exitCode === 0;
    if (!commitInMain) {
      runGit(opts.repoRoot, ["fetch", opts.worktreePath, deliveredCommitSha]);
    }
    deliveredBranch = resolvePreservedBranchForExternal(
      opts.repoRoot,
      opts.ticketId,
      deliveredCommitSha,
      opts.alreadyDeliveredBranch
    );
    runGit(opts.repoRoot, [
      "update-ref",
      `refs/heads/${deliveredBranch}`,
      deliveredCommitSha,
    ]);
  } else {
    const currentBranch = runGit(opts.worktreePath, [
      "rev-parse",
      "--abbrev-ref",
      "HEAD",
    ]).stdout.trim();
    if (!currentBranch || currentBranch === "HEAD") {
      throw new Error(
        `工单 ${opts.ticketId} 的 worktree 处于 detached HEAD 状态，拒绝强制覆盖分支 "${expectedManagedBranch}" 的提交历史。`
      );
    }
    deliveredBranch = currentBranch;
  }

  return saveVerifiedPatch(opts, deliveredBranch, deliveredCommitSha, snapshot.snapshotHash);
}

export function loadSavedTicketDelivery(ticket: TicketRecord, patchesDir: string, expectedSnapshotHash?: string): SavedTicketDelivery {
  const { workspaceRoot, baseCommitSha, deliveredBranch, deliveredCommitSha } = ticket;
  if (!deliveredBranch || !deliveredCommitSha) throw new Error("工单缺少已保存的成果分支或提交。");
  if (runGit(workspaceRoot, ["merge-base", "--is-ancestor", baseCommitSha, deliveredCommitSha],
    { allowFailure: true }).exitCode !== 0) {
    throw new Error(`交付提交 ${deliveredCommitSha} 无法追溯至工单基线 ${baseCommitSha}。`);
  }
  return saveVerifiedPatch({
    repoRoot: workspaceRoot, ticketId: ticket.id, baseCommitSha, patchesDir, appliedCommitSha: ticket.appliedCommitSha,
  }, deliveredBranch, deliveredCommitSha, verifiedSavedHash(ticket, expectedSnapshotHash));
}

export function applySavedTicketDelivery(ticket: TicketRecord, saved: SavedTicketDelivery): WorkspaceApplyResult {
  const { workspaceRoot, appliedCommitSha, baseCommitSha } = ticket;
  const { deliveredBranch, deliveredCommitSha } = saved;
  verifyCommitAndBranchReachable(workspaceRoot, deliveredBranch, deliveredCommitSha);
  if (appliedCommitSha === deliveredCommitSha) return { status: "already_applied" };
  const from = appliedCommitSha ?? baseCommitSha;
  if (runGit(workspaceRoot, ["merge-base", "--is-ancestor", from, deliveredCommitSha],
    { allowFailure: true }).exitCode !== 0) {
    return { status: "conflict", reason: `交付提交无法追溯至回写起点 ${from}，已保留成果分支。` };
  }
  const patch = readPatch(workspaceRoot, from, deliveredCommitSha);
  if (!patch.length) return { status: "empty" };
  for (const flags of [["--check"], []]) {
    const result = runGitBuffer(workspaceRoot, ["apply", "--whitespace=nowarn", ...flags, "-"],
      { input: patch, allowFailure: true });
    if (result.exitCode !== 0) {
      return { status: "conflict", reason: `主工作区无法应用补丁，已保留成果分支和补丁。\n${result.stderr.trim()}` };
    }
  }
  return { status: "applied" };
}

type CleanupTicket = Pick<TicketRecord, "id" | "engine" | "workspaceRoot" | "worktreePath" | "baselineMode" |
  "baseCommitSha" | "branchName" | "deliveredBranch" | "deliveredCommitSha">;

export function cleanupSavedTicketDelivery(ticket: CleanupTicket): boolean {
  if (ticket.engine === "gemini_subagent") return false;
  const { workspaceRoot, worktreePath, branchName, deliveredBranch, deliveredCommitSha } = ticket;
  if (!worktreePath || !branchName || !deliveredBranch || !deliveredCommitSha) {
    throw new Error("工单缺少工作副本或交付记录。");
  }
  verifyExistingWorktree(workspaceRoot, worktreePath, branchName);
  verifyCommitAndBranchReachable(workspaceRoot, deliveredBranch, deliveredCommitSha);
  const ignored = runGit(worktreePath, ["ls-files", "--others", "--ignored", "--exclude-standard", "-z"]).stdout;
  if (ignored || savedWorkspaceDrift(workspaceRoot, worktreePath, branchName, deliveredBranch, deliveredCommitSha)) throw new Error("工作副本在保存成果后发生变化，已中止清理。");
  runGit(workspaceRoot, ["worktree", "remove", "--", worktreePath]);
  if (ticket.baselineMode === "working_tree") deleteTicketBaselineRef(workspaceRoot, ticket.id, ticket.baseCommitSha);
  return true;
}
