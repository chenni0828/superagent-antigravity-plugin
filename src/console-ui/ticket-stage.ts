import { hasCurrentDelivery, type BoardTicket } from "../shared/types.js";
export { hasCurrentDelivery };

export type TicketStage = "attention" | "active" | "ended";
export type TicketFilter = "active" | "ended" | "archived";

export function ticketStage(ticket: BoardTicket): TicketStage {
  switch (ticket.status) {
    case "running":
    case "queued":
      return "active";
    case "stopped":
    case "archived":
      return "ended";
    case "ready":
      return hasCurrentDelivery(ticket) || ticket.reportUri ? "ended" : "attention";
    case "needs_input":
    case "failed":
    case "review_required":
      return "attention";
  }
}

export function ticketStatusLabel(ticket: BoardTicket, reviewStale = false): string {
  switch (ticket.status) {
    case "queued": return "等待执行";
    case "running": return ticket.executionConfirmed ? "执行中" : "启动中";
    case "needs_input": return "等你回复";
    case "failed": return "需检查失败原因";
    case "review_required": return "等待审核改动";
    case "stopped": return "已停止";
    case "archived": return ticket.reportUri || hasCurrentDelivery(ticket) ? "已交付归档" : "已归档";
    case "ready":
      if (reviewStale && hasCurrentDelivery(ticket)) return "保存后已变化";
      if (hasCurrentDelivery(ticket)) return "已保存到分支";
      if (ticket.reportUri) return "报告已交付";
      if (reviewStale) return "审核已失效";
      return ticket.deliverableKind === "report" ? "等待生成报告" : "等待保存到分支";
  }
}
