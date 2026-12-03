import { randomUUID } from "node:crypto";
import type { SuperAgentDatabase } from "../storage/db.js";
import type { SuperAgentAppContext } from "./context.js";

export type PanelSurface = "inline" | "side" | "global";
export interface PanelScope {
  surface: PanelSurface;
  conversationId: string | null;
}

// Scope is minted by a host entrypoint. App tools never accept a client-selected conversation.
export function issuePanelScope(storage: SuperAgentDatabase, scope: PanelScope): string {
  if (scope.surface !== "global" && !scope.conversationId) throw new Error("请在原对话中打开 SuperAgent。");
  return storage.withTransaction(() => {
    const value = JSON.stringify(scope);
    const row = storage.db.prepare("SELECT key FROM kv_settings WHERE key GLOB 'panel:*' AND value_json=?").get(value);
    if (row) return String(row.key).slice(6);
    const token = randomUUID();
    storage.db.prepare("INSERT INTO kv_settings(key,value_json,updated_at) VALUES(?,?,?)")
      .run("panel:" + token, value, new Date().toISOString());
    return token;
  });
}

export function resolvePanelScope(storage: SuperAgentDatabase, token: string): PanelScope {
  const row = storage.db.prepare("SELECT value_json FROM kv_settings WHERE key=?").get("panel:" + token);
  if (!row) throw new Error("请重新从原对话或全屏工作台打开面板。");
  return JSON.parse(String(row.value_json)) as PanelScope;
}

export function scopedTicket(ctx: SuperAgentAppContext, scope: PanelScope, id: string) {
  const ticket = ctx.tickets.getTicketOrThrow(id);
  if (scope.surface === "inline" || (scope.surface !== "global" && ticket.originConversation !== scope.conversationId))
    throw new Error("工单不在此视图的范围内。");
  return ticket;
}
