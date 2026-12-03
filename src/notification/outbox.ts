import { storedConfig } from "../registry/store.js";
import type { CompletionNotification, CompletionStatus, TicketRecord, TicketRunRecord } from "../shared/types.js";
import type { SuperAgentDatabase } from "../storage/db.js";

const nextStep: Record<CompletionStatus, string> = {
  review_required: "请主对话审查阶段结果，依据证据放行或返工。需要第二份意见时可另行指派审查。",
  needs_input: "主对话先核对需求和授权，仅将确需用户决定的取舍登记为待决问题。",
  blocked: "核对本轮报告和证据，登记阶段指导后续做、补验或交接。",
  out_of_scope: "按原授权重新分派，涉及范围变更时在原对话核对。",
  ready: "请核对本轮结果并按交付类型收尾。",
  failed: "从失败阶段和证据恢复，记录下一处理方。",
  stopped: "请核对本轮停止原因。",
};

// Called inside the transaction that ends this run. A later run can already be
// active by the time a consumer reads the row.
export function enqueueCompletion(storage: SuperAgentDatabase, runId: string, status: CompletionStatus, now: string): void {
  if (status === "stopped" || !storedConfig(storage).autoRelayOnComplete) return;
  storage.db.prepare(`
    INSERT OR IGNORE INTO completion_notifications
      (idempotency_key, ticket_id, run_id, dispatch_id, conversation_id, engine, status, message, next_due_at, created_at, updated_at)
    SELECT t.id || ':' || r.run_id, t.id, r.run_id, COALESCE(r.dispatch_id, t.dispatch_id), t.origin_conversation, r.engine, ?,
      '[SuperAgent 调度请求] 工单 ' || t.id || '（' || t.title || '）轮次 ' || r.run_id || ' 已结束，状态 ' || ? ||
      '。' || ? || ' [sa-notify:' || t.id || ':' || r.run_id || ']', ?, ?, ?
    FROM ticket_runs r JOIN tickets t ON t.id = r.ticket_id WHERE r.run_id = ? AND r.wait_strategy = 'sidecar' AND t.origin_conversation IS NOT NULL
  `).run(status, status, nextStep[status], now, now, now, runId);
}

const active = "delivery_state IN ('pending','sending')";
const validRoute = `conversation_id IS NOT NULL AND EXISTS (
  SELECT 1 FROM tickets t JOIN ticket_runs r ON r.ticket_id=t.id
  WHERE t.id=completion_notifications.ticket_id AND r.run_id=completion_notifications.run_id
    AND t.origin_conversation=completion_notifications.conversation_id AND t.status=completion_notifications.status
    AND r.wait_strategy='sidecar' AND r.run_id=(SELECT run_id FROM ticket_runs WHERE ticket_id=t.id ORDER BY started_at DESC,rowid DESC LIMIT 1)
)`;

export function withdrawNotifications(storage: SuperAgentDatabase, ticketId?: string): void {
  storage.db.prepare(`UPDATE completion_notifications SET delivery_state='withdrawn', lease_until=NULL
    WHERE ` + active + (ticketId ? " AND ticket_id=?" : "")).run(...(ticketId ? [ticketId] : []));
}

function expireInvalid(storage: SuperAgentDatabase, now: number) {
  storage.db.prepare(`UPDATE completion_notifications SET delivery_state='withdrawn', lease_until=NULL
    WHERE ${active} AND (created_at <= ? OR NOT (${validRoute}))`).run(new Date(now - 86_400_000).toISOString());
}

export function recordRelayHeartbeat(storage: SuperAgentDatabase, launcherError: string | null, now = Date.now()): void {
  storage.withTransaction(() => {
    storage.db.prepare("UPDATE relay_runtime SET heartbeat=?,launcher_error=? WHERE id=1")
      .run(new Date(now).toISOString(), launcherError);
    if (launcherError === null) {
      // Once the failed batch expires or is withdrawn, let a new run try the recovered launcher.
      storage.db.prepare(`UPDATE relay_runtime SET failures=0,last_error=NULL WHERE id=1 AND failures>0
        AND NOT EXISTS (SELECT 1 FROM completion_notifications WHERE ${active} AND created_at>? AND ${validRoute})`)
        .run(new Date(now - 86_400_000).toISOString());
    }
  });
}

export function relayHealth(storage: SuperAgentDatabase, now = Date.now(), conversationId?: string) {
  const row = storage.db.prepare("SELECT * FROM relay_runtime WHERE id=1").get()!;
  const scope = conversationId === undefined ? "" : " AND conversation_id=?";
  const bindings = conversationId === undefined ? [] : [conversationId];
  const since = new Date(now - 86_400_000).toISOString();
  const queue = storage.db.prepare(`SELECT COUNT(*) AS pending, MIN(next_due_at) AS due, MAX(attempts) AS failures FROM completion_notifications
    WHERE ${active} AND created_at > ? AND ${validRoute}${scope}`).get(since, ...bindings)!;
  const lastFailure = storage.db.prepare(`SELECT last_error FROM completion_notifications
    WHERE ${active} AND last_error IS NOT NULL AND created_at > ? AND ${validRoute}${scope}
    ORDER BY updated_at DESC, id DESC LIMIT 1`).get(since, ...bindings);
  const lastHeartbeat = row.heartbeat as string | null;
  const offline = !lastHeartbeat || now - Date.parse(lastHeartbeat) >= 45_000;
  const failures = Number(queue.failures ?? 0);
  const status = !storedConfig(storage).autoRelayOnComplete ? "disabled" : offline || row.launcher_error || failures >= 3 ? "degraded" : "healthy";
  return {
    status, offline, lastHeartbeat, failures, lastError: (row.launcher_error ?? lastFailure?.last_error ?? null) as string | null,
    pending: Number(queue.pending), nextRetry: queue.due as string | null
  };
}

export function selectWaitStrategy(storage: SuperAgentDatabase, ticket: TicketRecord): TicketRunRecord["waitStrategy"] {
  if (ticket.engine === "gemini_subagent") return "host";
  return ticket.originConversation && relayHealth(storage, Date.now(), ticket.originConversation).status === "healthy" ? "sidecar" : "waiter";
}

export function retryNotifications(storage: SuperAgentDatabase, now = Date.now(), conversationId?: string): number {
  if (!storedConfig(storage).autoRelayOnComplete) return 0;
  const stamp = new Date(now).toISOString();
  return Number(storage.db.prepare(`UPDATE completion_notifications SET delivery_state='pending', next_due_at=?, lease_until=NULL
    WHERE (delivery_state='failed' OR (delivery_state='pending' AND next_due_at>?) OR (delivery_state='sending' AND lease_until<=?))
    AND created_at>? AND ` + validRoute + (conversationId === undefined ? "" : " AND conversation_id=?"))
    .run(stamp, stamp, stamp, new Date(now - 86_400_000).toISOString(), ...(conversationId === undefined ? [] : [conversationId])).changes);
}

export function claimDueNotifications(storage: SuperAgentDatabase, now = Date.now()): CompletionNotification[] {
  return storage.withTransaction(() => {
    if (!storedConfig(storage).autoRelayOnComplete) {
      withdrawNotifications(storage);
      return [];
    }
    expireInvalid(storage, now);
    const stamp = new Date(now).toISOString();
    return storage.db.prepare(`UPDATE completion_notifications SET delivery_state='sending', lease_until=?, updated_at=?
      WHERE id=(SELECT id FROM completion_notifications WHERE (delivery_state='pending' AND next_due_at<=?)
        OR (delivery_state='sending' AND lease_until<=?) ORDER BY next_due_at,id LIMIT 1)
      RETURNING id,message,conversation_id AS conversationId,lease_until AS leaseUntil`)
      .all(new Date(now + 120_000).toISOString(), stamp, stamp, stamp) as unknown as CompletionNotification[];
  });
}

export function canSend(storage: SuperAgentDatabase, row: CompletionNotification, now = Date.now()): boolean {
  return storedConfig(storage).autoRelayOnComplete && Boolean(storage.db.prepare(`SELECT 1 FROM completion_notifications
    WHERE id=? AND delivery_state='sending' AND lease_until=? AND lease_until>? AND created_at>? AND ` + validRoute)
    .get(row.id, row.leaseUntil, new Date(now).toISOString(), new Date(now - 86_400_000).toISOString()));
}

export function markNotificationDelivered(storage: SuperAgentDatabase, id: number, leaseUntil: string, now = Date.now()): boolean {
  return storage.withTransaction(() => {
    const stamp = new Date(now).toISOString();
    const accepted = storage.db.prepare(`UPDATE completion_notifications SET delivery_state='delivered',delivered_by='sidecar',
      last_error=NULL,lease_until=NULL,updated_at=? WHERE id=? AND delivery_state='sending' AND lease_until=? AND lease_until>? AND created_at>? AND ${validRoute}`)
      .run(stamp, id, leaseUntil, stamp, new Date(now - 86_400_000).toISOString()).changes === 1;
    if (accepted) storage.db.exec("UPDATE relay_runtime SET failures=0,last_error=NULL WHERE id=1");
    return accepted;
  });
}

export function failNotificationAttempt(storage: SuperAgentDatabase, id: number, leaseUntil: string, error: string, now = Date.now()): boolean {
  return storage.withTransaction(() => {
    const timestamp = new Date(now).toISOString();
    const accepted = storage.db.prepare(`UPDATE completion_notifications SET delivery_state='pending',
      next_due_at=strftime('%Y-%m-%dT%H:%M:%fZ', ?, printf('+%d seconds', MIN(60, 2 << MIN(attempts,5)))),
      attempts=attempts+1,last_error=?,lease_until=NULL,updated_at=?
      WHERE id=? AND delivery_state='sending' AND lease_until=? AND lease_until>? AND created_at>? AND ${validRoute}`)
      .run(timestamp, error, timestamp, id, leaseUntil, timestamp, new Date(now - 86_400_000).toISOString()).changes === 1;
    if (accepted) storage.db.prepare("UPDATE relay_runtime SET failures=failures+1,last_error=? WHERE id=1").run(error);
    return accepted;
  });
}
