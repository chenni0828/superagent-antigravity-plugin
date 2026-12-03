import fs from "node:fs";
import path from "node:path";
import type { DeliveryResult, TicketRecord, WorkspaceApplyResult } from "../shared/types.js";
import { assertCompleteSnapshot, listTicketChanges } from "./diff.js";
import {
  assertIgnoredFilesReclaimable,
  deleteTicketBaselineRef,
  ensureCommitIdentityArgs,
  findRegisteredWorktree,
  listRegisteredWorktrees,
  reclaimOwnedWorktree,
  runGit,
  runGitBuffer,
  sanitizeTicketSlug,
  verifyExistingWorktree,
  verifyManagedLocation,
  withRepositoryLock,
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

export function mainContainsCommit(repo: string, sha: string): boolean {
  return runGit(repo, ["merge-base", "--is-ancestor", sha, "refs/heads/main"], { allowFailure: true }).exitCode === 0;
}

export function stageAuditRef(candidate:string) { return "refs/superagent/e/"+candidate; }

export function deleteMergedTicketBranch(repo: string, branch: string, candidate: string, retainedRef = "refs/heads/main"): void {
  const ref = "refs/heads/" + branch;
  if (listRegisteredWorktrees(repo).some(entry => entry.branchRef === ref)) {
    throw new Error("分支仍由其他工作副本使用：" + branch);
  }
  const target = runGit(repo, ["rev-parse", "--verify", retainedRef]).stdout.trim();
  if (runGit(repo, ["merge-base", "--is-ancestor", candidate, target], { allowFailure: true }).exitCode) {
    throw new Error("交付提交已离开本地 main，分支已保留。");
  }
  // Atomically compare both refs. A concurrently moved main must not lose the
  // only remaining branch that still reaches the reviewed candidate.
  runGit(repo, ["update-ref", "--no-deref", "--stdin"], {
    input: Buffer.from("verify " + retainedRef + " " + target + "\ndelete " + ref + " " + candidate + "\n")
  });
}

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
    ["rev-parse", "--verify", deliveredBranch === stageAuditRef(deliveredCommitSha) ? deliveredBranch : `refs/heads/${deliveredBranch}`],
    { allowFailure: true }
  );
  if (
    verifyCommit.exitCode !== 0 ||
    ((verifyRef.exitCode !== 0 || verifyRef.stdout.trim() !== deliveredCommitSha) &&
      !mainContainsCommit(repoRoot, deliveredCommitSha) &&
      runGit(repoRoot,["rev-parse","--verify",stageAuditRef(deliveredCommitSha)],{allowFailure:true}).stdout.trim() !== deliveredCommitSha)
  ) {
    throw new Error(
      `成果校验失败：保留分支 ${deliveredBranch} 未指向交付提交 ${deliveredCommitSha}。`
    );
  }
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
  const tip = runGit(repo, ["rev-parse", "--verify", delivered === stageAuditRef(sha) ? delivered : "refs/heads/" + delivered], { allowFailure: true });
  return tip.stdout.trim() !== sha || runGit(worktree, ["rev-parse", "HEAD"]).stdout.trim() !== sha ||
    runGit(worktree, ["branch", "--show-current"]).stdout.trim() !== (branch ?? "") ||
    !!runGit(worktree, ["--no-optional-locks", "status", "--porcelain=v1", "-z", "-uall", "--ignore-submodules=none"]).stdout;
}

function commitWorkspace(worktree: string, id: string, title: string): string {
  runGit(worktree, ["add", "-A"]);
  const staged = runGit(worktree, ["diff", "--cached", "--quiet"], { allowFailure: true });
  if (staged.exitCode === 1) {
    const message = "superagent(" + id + "): " + title.replace(/[\r\n]+/g, " ").slice(0, 120);
    runGit(worktree, [...ensureCommitIdentityArgs(worktree), "commit", "-m", message]);
  } else if (staged.exitCode !== 0) throw new Error(staged.stderr);
  return runGit(worktree, ["rev-parse", "HEAD"]).stdout.trim();
}

function verifyHostDeliveryWorkspace(repo: string, worktree: string, base: string, branch: string | null): void {
  const known = verifyExternalGitWorkspace(repo, worktree, base);
  if (!known.isRegisteredWorktree || !branch || known.branchName !== branch || branch === "main" || branch.startsWith("superagent/")) {
    throw new Error("Gemini 实施工单需要已登记的宿主专属分支副本。");
  }
}

export function freezeTicketCandidate(ticket: TicketRecord, allowBlockedForValidation = false, stoppedHandoff = false): { candidateSha: string; snapshotHash: string } {
  const { worktreePath, branchName, baseCommitSha } = ticket;
  if (ticket.deliverableKind !== "changes" || ticket.activeRunId ||
      !(["review_required", "ready"].includes(ticket.status) || allowBlockedForValidation && ticket.status === "blocked" || stoppedHandoff && ["stopped","failed","needs_input","out_of_scope"].includes(ticket.status)) || !worktreePath) {
    throw new Error("仅能冻结已完成实施轮次的托管代码工单。");
  }
  const external = ticket.engine === "gemini_subagent";
  if (external) {
    if (!ticket.geminiSubagentId || ticket.geminiWorkspaceMode !== "branch") throw new Error("Gemini 实施工单需要登记专属分支副本和真实子会话。");
    verifyHostDeliveryWorkspace(ticket.workspaceRoot, worktreePath, baseCommitSha, branchName);
  } else {
    if (!branchName) throw new Error("托管实施副本缺少分支。");
    verifyManagedLocation(ticket.workspaceRoot, ticket.id, worktreePath, branchName);
    verifyExistingWorktree(ticket.workspaceRoot, worktreePath, branchName);
  }
  const before = listTicketChanges(ticket.id, worktreePath, baseCommitSha);
  assertCompleteSnapshot(before);
  const candidateSha = commitWorkspace(worktreePath, ticket.id, ticket.title);
  if (runGit(worktreePath, ["--no-optional-locks","status","--porcelain=v1","-z","-uall","--ignore-submodules=none"]).stdout ||
      runGit(worktreePath, ["rev-parse","HEAD"]).stdout.trim() !== candidateSha) {
    throw new Error("冻结期间出现新的改动，请核对后重新冻结候选提交。");
  }
  if (external) {
    runGit(ticket.workspaceRoot,["update-ref",stageAuditRef(candidateSha),candidateSha]);
  }
  const frozen = listTicketChanges(ticket.id, worktreePath, baseCommitSha);
  assertCompleteSnapshot(frozen);
  return { candidateSha, snapshotHash: frozen.snapshotHash };
}

export function saveTicketDelivery(opts: SaveDeliveryOptions): SavedTicketDelivery {
  const workspaceKind = opts.workspaceKind ?? "managed_worktree";
  const expectedManagedBranch =
    opts.branchName?.trim() || `superagent/${sanitizeTicketSlug(opts.ticketId)}`;

  if (workspaceKind === "external_workspace") {
    verifyHostDeliveryWorkspace(opts.repoRoot, opts.worktreePath, opts.baseCommitSha, opts.branchName);
  } else {
    verifyManagedLocation(opts.repoRoot, opts.ticketId, opts.worktreePath, expectedManagedBranch);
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

  const deliveredCommitSha = commitWorkspace(opts.worktreePath, opts.ticketId, opts.ticketTitle);

  let deliveredBranch: string;
  if (workspaceKind === "external_workspace") {
    // The host owns the Gemini checkout and branch. Anchor the immutable object
    // in the target repository without moving or claiming any host/user branch.
    deliveredBranch = stageAuditRef(deliveredCommitSha);
    runGit(opts.repoRoot, ["update-ref", deliveredBranch, deliveredCommitSha]);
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

export function saveDetachedHostEvidence(ticket:TicketRecord,sha:string,snapshot:string,patchesDir:string) {
  if(ticket.engine!=="gemini_subagent" || !ticket.geminiSubagentId || ticket.geminiWorkspaceMode!=="branch" ||
     ticket.approvedSnapshotHash!==snapshot ||
     runGit(ticket.workspaceRoot,["rev-parse","--verify",stageAuditRef(sha)],{allowFailure:true}).stdout.trim()!==sha)
    throw new Error("宿主副本缺失且没有本轮已审候选凭证。");
  return saveVerifiedPatch({repoRoot:ticket.workspaceRoot,ticketId:ticket.id,baseCommitSha:ticket.baseCommitSha,patchesDir},
    stageAuditRef(sha),sha,snapshot);
}

export function applySavedTicketDelivery(ticket: TicketRecord, saved: SavedTicketDelivery): WorkspaceApplyResult {
  verifyCommitAndBranchReachable(ticket.workspaceRoot,saved.deliveredBranch,saved.deliveredCommitSha);
  return mergeReviewedCommitIntoMain(ticket.workspaceRoot,ticket.baseCommitSha,saved.deliveredCommitSha,ticket.id);
}

export function mergeReviewedCommitIntoMain(workspaceRoot:string,baseCommitSha:string,deliveredCommitSha:string,label:string):WorkspaceApplyResult {
  return withRepositoryLock(workspaceRoot,"main",()=>mergeIntoLocalMain(workspaceRoot,baseCommitSha,deliveredCommitSha,label));
}

function mergeIntoLocalMain(workspaceRoot:string,baseCommitSha:string,deliveredCommitSha:string,label:string):WorkspaceApplyResult {
  const target = "refs/heads/main";
  const ref = runGit(workspaceRoot, ["rev-parse", "--verify", target], { allowFailure: true });
  if (ref.exitCode) return { status: "conflict", reason: "缺少本地 main 分支。" };
  const beforeSha = ref.stdout.trim();
  // Covers a host shutdown between Git's successful ref update and the SQLite commit.
  if (mainContainsCommit(workspaceRoot, deliveredCommitSha)) {
    return { status: "already_applied", beforeSha: baseCommitSha, afterSha: deliveredCommitSha };
  }
  if (beforeSha !== baseCommitSha) {
    return { status: "conflict", reason: "本地 main 已改变，请在隔离副本整合最新基线、验证并重新审查。", beforeSha };
  }
  if (runGit(workspaceRoot, ["merge-base", "--is-ancestor", beforeSha, deliveredCommitSha], { allowFailure: true }).exitCode) {
    return { status: "conflict", reason: "候选提交未基于本地 main 的已审核基线。", beforeSha };
  }
  const checkout = listRegisteredWorktrees(workspaceRoot).find(entry => entry.branchRef === target);
  if (checkout) {
    if (runGit(checkout.worktreePath, ["symbolic-ref", "-q", "HEAD"], { allowFailure: true }).stdout.trim() !== target) {
      return { status: "conflict", beforeSha, reason: "main 的工作副本登记已变化。" };
    }
    const metadata = runGit(checkout.worktreePath, ["rev-parse", "--absolute-git-dir"]).stdout.trim();
    if (["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-merge", "rebase-apply", "sequencer"].some(name => fs.existsSync(path.join(metadata, name)))) {
      return { status: "conflict", beforeSha, reason: "main 工作副本有尚未结束的 Git 操作。" };
    }
    const dirty = runGit(checkout.worktreePath, ["--no-optional-locks", "status", "--porcelain=v1", "-z", "--no-renames", "-uall"]).stdout;
    const changed = new Set(runGit(workspaceRoot, ["diff", "--no-renames", "--name-only", "-z", beforeSha, deliveredCommitSha]).stdout.split("\0"));
    const overlaps = dirty.split("\0").filter(Boolean).map(row => row.slice(3)).filter(file => changed.has(file));
    if (overlaps.length) {
      return { status: "conflict", beforeSha, reason: "本地未提交改动与交付重叠，请在原对话核对文件：" + overlaps.slice(0, 20).join("、") };
    }
  }
  // Git's own worktree/index conflict checks preserve unrelated staged, unstaged and ignored files.
  const result = checkout
    ? runGit(checkout.worktreePath, ["merge", "--ff-only", "--no-autostash", "--no-overwrite-ignore", "--no-edit", deliveredCommitSha], { allowFailure: true })
    : runGit(workspaceRoot, ["update-ref", "-m", "SuperAgent " + label, target, deliveredCommitSha, beforeSha], { allowFailure: true });
  if (result.exitCode || !mainContainsCommit(workspaceRoot, deliveredCommitSha)) {
    return { status: "conflict", beforeSha, reason: "本地 main 合并受阻：" + result.stderr };
  }
  return { status: "applied", beforeSha, afterSha: deliveredCommitSha };
}

type CleanupTicket = Pick<TicketRecord, "id" | "engine" | "workspaceRoot" | "worktreePath" | "baselineMode" |
  "baseCommitSha" | "branchName" | "deliveredBranch" | "deliveredCommitSha">;

export function cleanupSavedTicketDelivery(ticket: CleanupTicket, retainedRef = "refs/heads/main", keepBranch = false): boolean {
  if (ticket.engine === "gemini_subagent") return false;
  const { workspaceRoot, worktreePath, branchName, deliveredBranch, deliveredCommitSha } = ticket;
  if (!worktreePath || !branchName || !deliveredBranch || !deliveredCommitSha) {
    throw new Error("工单缺少工作副本或交付记录。");
  }
  verifyManagedLocation(workspaceRoot, ticket.id, worktreePath, branchName);
  if (branchName !== deliveredBranch || runGit(workspaceRoot,["merge-base","--is-ancestor",deliveredCommitSha,retainedRef],{allowFailure:true}).exitCode !== 0) {
    throw new Error("本地 main 尚未包含指定交付提交，已保留工作副本与分支。");
  }
  const entry = findRegisteredWorktree(workspaceRoot, worktreePath);
  const tip = runGit(workspaceRoot, ["rev-parse", "--verify", "--quiet", "refs/heads/" + branchName], { allowFailure: true });
  if (tip.exitCode === 0 && tip.stdout.trim() !== deliveredCommitSha) throw new Error("交付分支顶端已改变。");
  if (entry && (entry.locked || entry.head !== deliveredCommitSha || entry.branchRef !== "refs/heads/" + branchName)) {
    throw new Error("工作副本已锁定或 Git 登记已变化。");
  }
  if (fs.lstatSync(worktreePath, { throwIfNoEntry: false })) {
    verifyExistingWorktree(workspaceRoot, worktreePath, branchName);
    if (savedWorkspaceDrift(workspaceRoot, worktreePath, branchName, deliveredBranch, deliveredCommitSha)) {
      throw new Error("保存成果后工作副本又有改动。");
    }
    assertIgnoredFilesReclaimable(worktreePath);
  }
  reclaimOwnedWorktree(workspaceRoot, ticket.id, worktreePath, branchName, deliveredCommitSha);
  if (tip.exitCode === 0 && !keepBranch) deleteMergedTicketBranch(workspaceRoot, branchName, deliveredCommitSha,retainedRef);
  if (ticket.baselineMode === "working_tree") deleteTicketBaselineRef(workspaceRoot, ticket.id, ticket.baseCommitSha);
  return true;
}
