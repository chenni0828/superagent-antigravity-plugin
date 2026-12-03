import { createHash } from "node:crypto";
import path from "node:path";
import { SuperAgentDatabase } from "../storage/db.js";
import type { DatabaseSync } from "node:sqlite";

export interface HostOrigin {
  conversationId: string;
  artifactDirectoryPath: string | null;
  recordedAt: string;
  modelName?: string;
  lastUserInput?: string;
  workspacePaths?: string[];
}

type ToolArgs = Record<string, unknown>;

// The host hook and MCP schema parse requests independently.
function requestKey(name: string, args: ToolArgs): string {
  const serialized = JSON.stringify(args, (_key, value) => {
    if (typeof value === "string") return value.trim();
    if (value && typeof value === "object" && !Array.isArray(value))
      return Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]));
    return value;
  });
  return "origin:" + createHash("sha256").update(name + "\n" + serialized).digest("hex");
}

function withOrigins<T>(storage: SuperAgentDatabase, action: (db: DatabaseSync) => T): T {
  return storage.withTransaction(() => {
    const cutoff = Date.now() - 60_000;
    storage.db.prepare("DELETE FROM kv_settings WHERE key GLOB 'origin:*' AND updated_at<=?").run(new Date(cutoff).toISOString());
    return action(storage.db);
  });
}

export function takeHostOrigin(storage: SuperAgentDatabase, name: string, args: ToolArgs): HostOrigin | null {
  return withOrigins(storage, db => {
    const row = db.prepare("DELETE FROM kv_settings WHERE key=? RETURNING value_json").get(requestKey(name, args));
    return row ? JSON.parse(String(row.value_json)) as HostOrigin : null;
  });
}

export function bindTicketOrigin(db: DatabaseSync, id: string, origin: HostOrigin): void {
  const result = db.prepare(`UPDATE tickets SET origin_conversation = ?,
    artifact_directory = CASE WHEN deliverable_kind = 'report' OR engine = 'gemini_subagent' THEN COALESCE(artifact_directory, ?) END
    WHERE id = ? AND (origin_conversation IS NULL OR origin_conversation = ?)`)
    .run(origin.conversationId, origin.artifactDirectoryPath, id, origin.conversationId);
  if (!result.changes) throw new Error("工单来源不匹配，请核对原对话并使用新的 dispatchId");
}

export function captureHostOrigin(dataDir: string, name: string, args: ToolArgs, conversationId: string, directory?: string,
  meta?: Pick<HostOrigin, "modelName" | "lastUserInput" | "workspacePaths">): void {
  if (!conversationId) throw new Error("宿主未提供 conversationId");
  const origin: HostOrigin = {
    conversationId, artifactDirectoryPath: directory && path.isAbsolute(directory) ? directory : null,
    recordedAt: new Date().toISOString(), ...meta,
  };
  const storage = new SuperAgentDatabase(dataDir);
  try {
    withOrigins(storage, db => {
      if (name.startsWith("superagent_workflow_") && name !== "superagent_workflow_read_evidence" &&
          db.prepare("SELECT 1 FROM ticket_runs WHERE subagent_conversation_id=? LIMIT 1").get(conversationId)) {
        throw new Error("流程操作仅由原主对话发起。");
      }
      const key = requestKey(name, args);
      const row = db.prepare("SELECT value_json FROM kv_settings WHERE key=?").get(key);
      if (row) {
        const prior: HostOrigin = JSON.parse(String(row.value_json));
        if (prior.conversationId !== conversationId || prior.artifactDirectoryPath !== origin.artifactDirectoryPath)
          throw new Error("另一个宿主会话的同参数请求仍在处理中，请在原对话稍后重试。");
      }
      db.prepare("INSERT OR REPLACE INTO kv_settings VALUES(?,?,?)").run(key, JSON.stringify(origin), origin.recordedAt);
    });
  } finally { storage.close(); }
}
