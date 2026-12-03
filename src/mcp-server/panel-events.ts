import type { SuperAgentAppContext } from "./context.js";
import { scopedTicket, type PanelScope } from "./panel-scope.js";

export interface PanelEvent {
  id: number;
  kind: string;
  message: string;
  createdAt: string;
  model: string | null;
  runId: string | null;
  level: string | null;
}

export interface EventPage {
  events: PanelEvent[];
  hasMore: boolean;
}

export interface EventQuery {
  kind: "flow" | "ticket";
  id: string;
  before?: number;
  after?: number;
  runId?: string;
  milestones?: boolean;
}

export function panelEvents(ctx: SuperAgentAppContext, scope: PanelScope, query: EventQuery): EventPage {
  if (scope.surface === "inline") throw new Error("请在流程工作台查看时间线。");
  if (query.before !== undefined && query.after !== undefined) throw new Error("一次仅支持一个游标方向。");
  const db = ctx.storage.db;
  const ticket = query.kind === "ticket";
  if (ticket) scopedTicket(ctx,scope,query.id);
  else {
    const flow = db.prepare("SELECT conversation FROM workflows WHERE id=?").get(query.id);
    if (!flow || scope.surface !== "global" && flow.conversation !== scope.conversationId)
      throw new Error("流程不在当前视图范围内。");
  }
  const where = [ticket ? "ticket_id=?" : "flow=?"];
  const args: (string | number)[] = [query.id];
  if (ticket && query.runId) { where.push("run_id=?"); args.push(query.runId); }
  if (ticket && query.milestones) where.push(`(level!='info' OR kind NOT IN
    ('agent_message','command','command_execution','tool_call','file_change','reasoning'))`);
  const forward = query.after !== undefined;
  const cursor = query.after ?? query.before;
  if (cursor !== undefined) { where.push(forward ? "id>?" : "id<?"); args.push(cursor); }
  const columns = ticket ? "NULL AS model,run_id AS runId,level" : "model,NULL AS runId,NULL AS level";
  const rows = db.prepare(`SELECT id,kind,message,created_at AS createdAt,${columns}
    FROM ${ticket ? "ticket_events" : "workflow_events"} WHERE ${where.join(" AND ")}
    ORDER BY id ${forward ? "ASC" : "DESC"} LIMIT 51`).all(...args) as unknown as PanelEvent[];
  const hasMore = rows.length > 50;
  if (hasMore) rows.pop();
  return {events:forward ? rows : rows.reverse(), hasMore};
}
