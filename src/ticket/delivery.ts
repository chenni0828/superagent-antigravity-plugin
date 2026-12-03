import type { SuperAgentAppContext } from "../mcp-server/context.js";
import { hasCurrentDelivery, type DeliveryResult, type TicketStatus, type WorkspaceApplyResult } from "../shared/types.js";
import fs from "node:fs";
import { applySavedTicketDelivery, cleanupSavedTicketDelivery, freezeTicketCandidate, loadSavedTicketDelivery, mainContainsCommit, saveDetachedHostEvidence, saveTicketDelivery, stageAuditRef } from "../workspace/delivery.js";
import { ensureCommitIdentityArgs, runGit, withRepositoryLock } from "../workspace/worktree.js";
import { publishReport, removeReportWorktree } from "./report.js";

interface CodeDeliveryOptions {
  applyToWorkspace?: boolean;
  cleanupWorktree?: boolean;
  expectedSnapshotHash?: string;
  expectedCandidateSha?: string;
  validateRelease?: () => void;
}

type DeliveryContext = Pick<SuperAgentAppContext, "tickets" | "storage">;

export function refreshTicketCandidate(ctx: DeliveryContext, ticketId: string, allowBlockedForValidation = false, targetBaseSha?:string) {
  return ctx.storage.withTransaction(() => {
    const ticket = ctx.tickets.getTicketOrThrow(ticketId);
    if (ticket.baselineMode === "working_tree") throw new Error("当前工单包含用户未提交的工作区快照，请从本地 main 重新派单。");
    const frozen = freezeTicketCandidate(ticket,allowBlockedForValidation);
    const baseSha = targetBaseSha ?? runGit(ticket.workspaceRoot, ["rev-parse", "--verify", "refs/heads/main"]).stdout.trim();
    if (baseSha === ticket.baseCommitSha) return { ...frozen, baseSha };
    const wt = ticket.worktreePath!;
    // merge-tree does not modify the checkout on conflicts. Preserve both parents and
    // record latest main first, so the new review is scoped to this ticket's changes.
    if (runGit(wt, ["merge-base", "--is-ancestor", baseSha, frozen.candidateSha], { allowFailure: true }).exitCode !== 0) {
      const tree = runGit(wt, ["merge-tree", "--write-tree", baseSha, frozen.candidateSha], { allowFailure: true });
      if (tree.exitCode) throw new Error("隔离整合存在冲突，须派发修订轮次：" + (tree.stderr || tree.stdout));
      const integrated = runGit(wt, [...ensureCommitIdentityArgs(wt), "commit-tree", tree.stdout.trim(),
        "-p", baseSha, "-p", frozen.candidateSha, "-m", "superagent(" + ticketId + "): 整合最新 main"]).stdout.trim();
      runGit(wt, ["merge", "--ff-only", "--no-autostash", "--no-overwrite-ignore", integrated]);
    }
    ctx.storage.db.prepare(`UPDATE tickets SET base_commit_sha=?, baseline_mode='head', baseline_ref=NULL, origin_head_sha=?,
      approved_snapshot_hash=NULL, review_note=NULL, delivery_is_current=0, status='review_required', updated_at=? WHERE id=?`)
      .run(baseSha, baseSha, new Date().toISOString(), ticketId);
    ctx.tickets.appendEvent(ticketId, null, "info", "candidate_refreshed", "已在隔离副本整合最新 main，需重新验证及审查。");
    return { ...freezeTicketCandidate(ctx.tickets.getTicketOrThrow(ticketId),allowBlockedForValidation), baseSha };
  });
}

export function retryDeliveryCleanup(ctx: DeliveryContext, ticketId: string) {
  const ticket = ctx.tickets.getTicketOrThrow(ticketId);
  if (ticket.engine === "gemini_subagent" || ticket.worktreeCleaned) return ticket;
  try {
    if (ticket.deliverableKind === "report") {
      if (ticket.reportUri) return publishReport(ctx, ticketId, undefined, undefined, true);
      // Discarded and superseded reports retain their original run evidence.
      // Only a closed parent flow can retire an unpublished, read-only checkout.
      const closed = ctx.storage.db.prepare(`SELECT 1 FROM workflows w JOIN workflow_assignments a ON a.flow=w.id
        WHERE a.id=? AND w.state='completed'`).get(ticket.dispatchId);
      if (!closed) throw new Error("请先把本轮报告交付至原对话。");
      withRepositoryLock(ticket.workspaceRoot, "cleanup", () => {
        const current = ctx.tickets.archive(ticketId);
        if (current.worktreeCleaned) return;
        removeReportWorktree(current);
        ctx.storage.db.prepare("UPDATE tickets SET worktree_cleaned=1,cleanup_error=NULL,updated_at=? WHERE id=?")
          .run(new Date().toISOString(),ticketId);
      });
      return ctx.tickets.getTicketOrThrow(ticketId);
    }
    withRepositoryLock(ticket.workspaceRoot, "cleanup", () => {
      const current = ctx.tickets.getTicketOrThrow(ticketId);
      if (current.worktreeCleaned) return;
      const flow = ctx.storage.db.prepare(`SELECT a.flow,i.state FROM workflow_assignments a JOIN workflow_integrations i ON i.flow=a.flow
        WHERE a.id=? AND a.released=1 AND a.candidate=?`).get(current.dispatchId,current.deliveredCommitSha);
      if (current.activeRunId || current.status !== "archived" || !hasCurrentDelivery(current) ||
          (!flow && (!current.appliedCommitSha || current.appliedCommitSha !== current.deliveredCommitSha))) {
        throw new Error("请先完成本轮代码审查及本地 main 合并。");
      }
      cleanupSavedTicketDelivery(current,flow ? stageAuditRef(current.deliveredCommitSha!) : undefined,flow?.state==="active");
      ctx.storage.withTransaction(() => {
        const row = ctx.storage.db.prepare("UPDATE tickets SET worktree_cleaned=1,cleanup_error=NULL,updated_at=? WHERE id=? AND delivered_commit_sha=? AND status='archived' AND worktree_cleaned=0")
          .run(new Date().toISOString(), ticketId, current.deliveredCommitSha);
        if (row.changes) ctx.tickets.appendEvent(ticketId, null, "info", "cleanup_completed", flow?.state==="active" ? "隔离阶段已交付，工作副本已回收，分支保留至终验。" : "已回收托管工作副本及工单分支。");
      });
    });
  } catch (error) {
    const reason = (error as Error).message;
    ctx.storage.withTransaction(() => {
      const row = ctx.storage.db.prepare("UPDATE tickets SET cleanup_error=?,updated_at=? WHERE id=? AND worktree_cleaned=0 AND cleanup_error IS NOT ?")
        .run(reason, new Date().toISOString(), ticketId, reason);
      if (row.changes) ctx.tickets.appendEvent(ticketId, null, "warn", "cleanup_pending", reason);
    });
  }
  return ctx.tickets.getTicketOrThrow(ticketId);
}

export function finalizeCodeTicket(
  ctx: Pick<SuperAgentAppContext, "tickets" | "storage">,
  ticketId: string,
  options: CodeDeliveryOptions
): DeliveryResult & { status: TicketStatus } {
  const { tickets, storage } = ctx;
  const saved = storage.withTransaction(() => {
    const ticket = tickets.getTicketOrThrow(ticketId);
    if (ticket.deliverableKind !== "changes") throw new Error("报告工单需通过报告交付流程收尾。");
    if(options.applyToWorkspace && storage.db.prepare("SELECT 1 FROM workflow_assignments WHERE id=?").get(ticket.dispatchId))
      throw new Error("阶段交付须进入隔离集成区，由用户终验后整体合入 main。");
    if (options.applyToWorkspace && ticket.baselineMode === "working_tree") {
      throw new Error("该基线包含用户未提交的工作区快照，请基于本地 main 重新派单。");
    }
    if (options.applyToWorkspace && (!options.expectedCandidateSha || !ticket.approvedSnapshotHash ||
        (options.expectedSnapshotHash && ticket.approvedSnapshotHash !== options.expectedSnapshotHash))) {
      throw new Error("合入本地 main 需要已批准的候选 SHA 与审核快照。");
    }
    if (!["ready", "review_required", "archived"].includes(ticket.status) || ticket.activeRunId) {
      throw new Error(`工单 ${ticketId} 当前状态为 ${ticket.status}，请先完成实施与审核。`);
    }
    const current = hasCurrentDelivery(ticket);
    if (ticket.worktreeCleaned || ticket.status === "archived") {
      if (!current) throw new Error("当前轮次缺少已保存的交付成果。");
      return loadSavedTicketDelivery(ticket, storage.patchesDir, options.expectedSnapshotHash);
    }
    if(ticket.engine==="gemini_subagent" && ticket.worktreePath && !fs.existsSync(ticket.worktreePath) && options.expectedCandidateSha && options.expectedSnapshotHash) {
      const proof=storage.db.prepare(`SELECT 1 FROM workflow_assignments r JOIN workflow_assignments w
        ON w.flow=r.flow AND w.item=r.item AND w.revision=r.revision AND w.purpose='work'
        WHERE w.id=? AND r.purpose='review' AND r.retired=0 AND r.candidate=? AND r.snapshot=?`)
        .get(ticket.dispatchId,options.expectedCandidateSha,options.expectedSnapshotHash);
      if(!proof) throw new Error("缺少与宿主工单对应的冻结审查。");
      const stored=saveDetachedHostEvidence(ticket,options.expectedCandidateSha,options.expectedSnapshotHash,storage.patchesDir);
      tickets.markDelivered(ticketId,stored);
      return stored;
    }
    if (!ticket.worktreePath) {
      throw new Error(ticket.engine === "gemini_subagent"
        ? "请先通过 superagent_sync_gemini 登记子代理的真实工作副本。"
        : `工单 ${ticketId} 缺少工作副本路径。`);
    }
    if (ticket.engine === "codex_cli" && !ticket.branchName) throw new Error(`工单 ${ticketId} 缺少分支信息。`);
    if (options.expectedCandidateSha && runGit(ticket.worktreePath, ["rev-parse", "HEAD"]).stdout.trim() !== options.expectedCandidateSha) {
      throw new Error("候选提交已改变，请重新审核。");
    }
    const delivery = saveTicketDelivery({
      ticketId, ticketTitle: ticket.title, repoRoot: ticket.workspaceRoot,
      worktreePath: ticket.worktreePath, branchName: ticket.branchName, baseCommitSha: ticket.baseCommitSha,
      workspaceKind: ticket.engine === "gemini_subagent" ? "external_workspace" : "managed_worktree",
      requireReview: ticket.requireReview, approvedSnapshotHash: ticket.approvedSnapshotHash,
      expectedSnapshotHash: options.expectedSnapshotHash,
      alreadyDeliveredCommitSha: current ? ticket.deliveredCommitSha : null,
      deliveredSnapshotHash: ticket.deliveredSnapshotHash,
      appliedCommitSha: options.applyToWorkspace ? ticket.appliedCommitSha : null,
      alreadyDeliveredBranch: ticket.deliveredBranch, patchesDir: storage.patchesDir,
    });
    if (options.expectedCandidateSha && options.expectedCandidateSha !== delivery.deliveredCommitSha) {
      throw new Error("保存期间候选提交已变化，请重新审核。");
    }
    tickets.markDelivered(ticketId, delivery);
    return delivery;
  });

  const currentDelivery = () => {
    const ticket = tickets.getTicketOrThrow(ticketId);
    if (!hasCurrentDelivery(ticket) || ticket.deliveredCommitSha !== saved.deliveredCommitSha ||
        ticket.deliveredBranch !== saved.deliveredBranch ||
        (ticket.deliveredSnapshotHash ?? ticket.approvedSnapshotHash) !== saved.snapshotHash) {
      throw new Error("工单已有新的运行或交付，请刷新后重试。");
    }
    return ticket;
  };

  // Commit the applied SHA before cleanup, so a failed cleanup can be retried independently.
  let workspaceApply: WorkspaceApplyResult = { status: "not_requested" };
  if (options.applyToWorkspace) {
    workspaceApply = storage.withTransaction(() => {
      options.validateRelease?.();
      if (options.expectedCandidateSha !== saved.deliveredCommitSha) throw new Error("交付提交与获批候选 SHA 不符。");
      const ticket = currentDelivery();
      if (ticket.activeRunId || (ticket.status !== "ready" && !(ticket.status === "archived" && mainContainsCommit(ticket.workspaceRoot, saved.deliveredCommitSha)))) {
        throw new Error("工单状态已变化，不能继续合并。");
      }
      const applied = applySavedTicketDelivery(ticket, saved);
      if (applied.status === "applied" || applied.status === "already_applied") {
        const current = currentDelivery();
        if (current.appliedCommitSha !== saved.deliveredCommitSha || !current.mergeResultSha) {
          storage.db.prepare("UPDATE tickets SET applied_commit_sha=?,merge_base_sha=?,merge_result_sha=?,updated_at=? WHERE id=?")
            .run(saved.deliveredCommitSha, applied.beforeSha!, applied.afterSha!, new Date().toISOString(), ticketId);
          tickets.appendEvent(ticketId, null, "info", "main_merged", `成果 ${saved.deliveredCommitSha} 已合入本地 main`);
        }
        tickets.archive(ticketId);
      } else if (applied.status === "conflict") {
        tickets.appendEvent(ticketId, null, "warn", "main_merge_blocked", applied.reason!);
      }
      return applied;
    });
  }

  if ((options.cleanupWorktree ?? options.applyToWorkspace) && workspaceApply.status !== "conflict") retryDeliveryCleanup(ctx, ticketId);
  const ticket = tickets.getTicketOrThrow(ticketId);
  return { ...saved, workspaceApply, worktreeCleaned: ticket.worktreeCleaned, status: ticket.status };
}
