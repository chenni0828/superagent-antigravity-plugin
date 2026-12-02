import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { SuperAgentDatabase } from "../storage/db.js";
import type { DatabaseSync } from "node:sqlite";

export interface HostOrigin {
  conversationId: string;
  artifactDirectoryPath: string | null;
  recordedAt: string;
}

type ToolArgs = Record<string, unknown>;

// A create call has no ticket ID yet. Match the same normalized request fields
// on both sides of the hook, including calls made without a dispatch ID.
function requestKey(name: string, args: ToolArgs): string {
  const identity = name === "superagent_create_ticket"
    ? [args.dispatchId, args.dispatchItem, args.workspaceRoot, args.title, args.mandate, args.deliverableKind ?? "changes"]
    : [args.ticketId, args.dispatchId];
  return "origin:" + createHash("sha256").update(JSON.stringify([name, ...identity.map(v => typeof v === "string" ? v.trim() : v)])).digest("hex");
}

function withOrigins<T>(storage: SuperAgentDatabase, action: (db: DatabaseSync) => T): T {
  return storage.withTransaction(() => {
    const cutoff = Date.now() - 60_000;
    storage.db.prepare("DELETE FROM kv_settings WHERE key GLOB 'origin:*' AND updated_at<=?").run(new Date(cutoff).toISOString());
    const oldDir = path.join(storage.dataDir, "host-provenance");
    if (fs.existsSync(oldDir)) for (const name of fs.readdirSync(oldDir)) {
      if (!/^[a-f0-9]{64}\.json(?:\.[a-f0-9-]+)?$/.test(name)) continue;
      const file = path.join(oldDir, name);
      if (fs.lstatSync(file).mtimeMs <= cutoff) fs.unlinkSync(file);
    }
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
    artifact_directory = CASE WHEN deliverable_kind = 'report' THEN COALESCE(artifact_directory, ?) END
    WHERE id = ? AND (origin_conversation IS NULL OR origin_conversation = ?)`)
    .run(origin.conversationId, origin.artifactDirectoryPath, id, origin.conversationId);
  if (!result.changes) throw new Error("工单来源不匹配，请核对原对话并使用新的 dispatchId");
}

export function captureHostOrigin(dataDir: string, name: string, args: ToolArgs, conversationId: string, directory?: string): void {
  if (!conversationId) throw new Error("宿主未提供 conversationId");
  const origin: HostOrigin = {
    conversationId, artifactDirectoryPath: directory && path.isAbsolute(directory) ? directory : null,
    recordedAt: new Date().toISOString(),
  };
  const storage = new SuperAgentDatabase(dataDir);
  try {
    withOrigins(storage, db => {
      const key = requestKey(name, args);
      const row = db.prepare("SELECT value_json FROM kv_settings WHERE key=?").get(key);
      if (row) {
        const prior: HostOrigin = JSON.parse(String(row.value_json));
        if (prior.conversationId !== conversationId || prior.artifactDirectoryPath !== origin.artifactDirectoryPath)
          throw new Error("同一请求仍有待受理的宿主来源，请使用新的 dispatchId");
      }
      db.prepare("INSERT OR REPLACE INTO kv_settings VALUES(?,?,?)").run(key, JSON.stringify(origin), origin.recordedAt);
    });
  } finally { storage.close(); }
}
