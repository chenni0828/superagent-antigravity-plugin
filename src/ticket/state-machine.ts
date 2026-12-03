import type { CompletionStatus, TicketStatus, WorkerOutcome } from "../shared/types.js";

const ALLOWED_TRANSITIONS: Record<TicketStatus, readonly TicketStatus[]> = {
  queued: ["running", "archived", "stopped", "failed"],
  running: ["blocked", "out_of_scope", "needs_input", "review_required", "ready", "stopped", "failed"],
  blocked: ["running", "archived", "stopped", "failed"],
  out_of_scope: ["running", "archived", "stopped", "failed"],
  needs_input: ["running", "archived", "stopped", "failed"],
  review_required: ["running", "archived", "ready", "stopped", "failed"],
  ready: ["running", "archived", "stopped"],
  archived: [],
  stopped: ["running", "archived"],
  failed: ["running", "stopped", "archived"],
};

export function canTransition(from: TicketStatus, to: TicketStatus, reason?: "failed_delivery"): boolean {
  if (from === to) {
    return true;
  }
  if (from === "stopped" && to === "queued") return reason === "failed_delivery";
  return ALLOWED_TRANSITIONS[from].includes(to);
}

export function assertTransition(from: TicketStatus, to: TicketStatus, reason?: "failed_delivery"): void {
  if (!canTransition(from, to, reason)) {
    throw new Error(`非法工单状态流转: ${from} -> ${to}`);
  }
}

export function mapOutcomeToTicketStatus(
  outcome: WorkerOutcome,
  requireReview: boolean
): CompletionStatus {
  switch (outcome) {
    case "ready":
      return requireReview ? "review_required" : "ready";
    case "needs_input":
    case "blocked":
    case "out_of_scope":
      return outcome;
  }
}
