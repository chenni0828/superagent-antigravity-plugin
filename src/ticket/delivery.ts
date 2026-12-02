import type { SuperAgentAppContext } from "../mcp-server/context.js";
import { hasCurrentDelivery, type DeliveryResult, type TicketStatus, type WorkspaceApplyResult } from "../shared/types.js";
import { applySavedTicketDelivery, cleanupSavedTicketDelivery, loadSavedTicketDelivery, saveTicketDelivery } from "../workspace/delivery.js";

interface CodeDeliveryOptions {
  applyToWorkspace?: boolean;
  cleanupWorktree?: boolean;
  expectedSnapshotHash?: string;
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
    if (options.applyToWorkspace && !["head", "working_tree"].includes(ticket.baselineMode)) {
      throw new Error(`${ticket.baselineMode} 基线工单不能回写主工作区。`);
    }
    if (ticket.status === "running") throw new Error(`工单 ${ticketId} 正在运行，请等待结束后再交付。`);
    const current = hasCurrentDelivery(ticket);
    if (ticket.worktreeCleaned || ticket.status === "archived") {
      if (!current) throw new Error("当前轮次缺少已保存的交付成果。");
      return loadSavedTicketDelivery(ticket, storage.patchesDir, options.expectedSnapshotHash);
    }
    if (["queued", "needs_input", "failed"].includes(ticket.status) && !current) {
      throw new Error(`工单 ${ticketId} 当前状态为 ${ticket.status}，尚未形成可交付成果。`);
    }
    if (!ticket.worktreePath) {
      throw new Error(ticket.engine === "gemini_subagent"
        ? "请先通过 superagent_sync_gemini 登记子代理的真实工作副本。"
        : `工单 ${ticketId} 缺少工作副本路径。`);
    }
    if (ticket.engine === "codex_cli" && !ticket.branchName) throw new Error(`工单 ${ticketId} 缺少分支信息。`);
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
    tickets.markDelivered(ticketId, delivery, false);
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
      const applied = applySavedTicketDelivery(currentDelivery(), saved);
      if (applied.status === "applied") {
        storage.db.prepare("UPDATE tickets SET applied_commit_sha = ?, updated_at = ? WHERE id = ?")
          .run(saved.deliveredCommitSha, new Date().toISOString(), ticketId);
        tickets.appendEvent(ticketId, null, "info", "workspace_applied", `成果 ${saved.deliveredCommitSha} 已回写主工作区`);
      }
      return applied;
    });
  }

  if (options.cleanupWorktree && workspaceApply.status !== "conflict") {
    storage.withTransaction(() => {
      const current = currentDelivery();
      if (current.worktreeCleaned || current.status === "archived") return;
      const cleaned = cleanupSavedTicketDelivery(current);
      tickets.markDelivered(ticketId, saved, cleaned, current.engine === "gemini_subagent");
    });
  }
  const ticket = tickets.getTicketOrThrow(ticketId);
  return { ...saved, workspaceApply, worktreeCleaned: ticket.worktreeCleaned, status: ticket.status };
}
