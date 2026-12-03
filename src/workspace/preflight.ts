import { savedWorkspaceDrift } from "./delivery.js";
import fs from "node:fs";
import { hasCurrentDelivery, type TicketChangesSnapshot, type TicketRecord } from "../shared/types.js";
import { listTicketChanges } from "./diff.js";

export interface TicketWorkspacePreflight {
  workspaceState: "clean" | "dirty" | "missing" | "unregistered" | "cleaned" | "unsampled" | "error";
  changes: TicketChangesSnapshot | null;
  changesError: string | null;
  reviewStale: boolean;
  reportBlockedReason: string | null;
  reportCleanupPending: boolean;
}

export function inspectTicketWorkspace(ticket: TicketRecord, includeChanges = true): TicketWorkspacePreflight {
  const report = ticket.deliverableKind === "report";
  const publishingReport = report && !(ticket.status === "archived" && ticket.reportUri);
  let workspaceState: TicketWorkspacePreflight["workspaceState"];
  let changes: TicketChangesSnapshot | null = null;
  let savedDrift = false;
  let changesError: string | null = null;
  let reportBlockedReason: string | null = null;
  if (ticket.worktreeCleaned) {
    workspaceState = "cleaned";
  } else if (!ticket.worktreePath) {
    workspaceState = "unregistered";
  } else if (!fs.existsSync(ticket.worktreePath)) {
    workspaceState = "missing";
    changesError = `工单工作副本目录不存在：${ticket.worktreePath}`;
  } else if (!includeChanges) {
    workspaceState = "unsampled";
  } else {
    try {
      const hostReport = report && ticket.engine === "gemini_subagent";
      const checkoutBase = hostReport ? ticket.originHeadSha ?? ticket.baseCommitSha : ticket.baseCommitSha;
      changes = listTicketChanges(ticket.id, ticket.worktreePath, checkoutBase);
      const headChanged = changes.headCommitSha !== checkoutBase;
      workspaceState = changes.totalFiles > 0 || headChanged ? "dirty" : "clean";
      if (hasCurrentDelivery(ticket) && ticket.deliveredCommitSha) {
        savedDrift = !ticket.deliveredBranch || savedWorkspaceDrift(ticket.workspaceRoot, ticket.worktreePath, ticket.branchName,
          ticket.deliveredBranch, ticket.deliveredCommitSha);
        workspaceState = savedDrift ? "dirty" : "clean";
      }
      if (publishingReport && workspaceState === "dirty" && !(hostReport && ticket.geminiWorkspaceMode === "share" && !headChanged)) {
        const commits = headChanged
          ? `，提交已从 ${checkoutBase.slice(0, 12)} 偏离至 ${changes.headCommitSha.slice(0, 12)}`
          : "";
        reportBlockedReason = `审查工作区存在改动（${changes.totalFiles} 个文件变化${commits}），工作区已保留。`;
      }
    } catch (err) {
      workspaceState = "error";
      changesError = (err as Error).message;
    }
  }
  if (publishingReport) {
    if (workspaceState === "unregistered") reportBlockedReason = "请先登记执行者的真实工作副本。";
    else if (workspaceState === "cleaned") reportBlockedReason = "报告工作副本已清理。";
    else if (changesError) reportBlockedReason = changesError;
  }
  return {
    workspaceState, changes, changesError,
    reviewStale: savedDrift || Boolean(!report && ticket.status === "ready" && ticket.requireReview && !hasCurrentDelivery(ticket) &&
      changes && changes.snapshotHash !== ticket.approvedSnapshotHash),
    reportBlockedReason,
    reportCleanupPending: report && ticket.status === "archived" && Boolean(ticket.reportUri) &&
      ticket.engine !== "gemini_subagent" && !ticket.worktreeCleaned,
  };
}
