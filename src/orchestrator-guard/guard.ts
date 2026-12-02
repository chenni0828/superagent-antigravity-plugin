import { SuperAgentDatabase } from "../storage/db.js";
import fs from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { captureHostOrigin } from "./provenance.js";
import path from "node:path";

export interface GuardConfigFile {
  orchestratorReadOnly: boolean;
}

export interface OrchestratorSessionsFile {
  sessions: Record<string, { activatedAt: string; reason: string; bypassReadOnly?: boolean; retired?: boolean }>;
}

export interface HookToolCall {
  id?: string;
  name?: string;
  args?: Record<string, unknown>;
}

export interface PreToolUsePayload {
  conversationId?: string;
  workspacePaths?: string[];
  artifactDirectoryPath?: string;
  lastUserInput?: string;
  hookEventName?: string;
  cwd?: string;
  toolCall?: HookToolCall;
}

export interface PreToolUseDecision {
  decision: "allow" | "deny" | "ask" | "force_ask";
  reason?: string;
}

const WRITE_FILE_TOOLS = new Set([
  "write_file",
  "edit_file",
  "write_to_file",
  "replace_file_content",
  "multi_replace_file_content",
]);

const ORIGIN_TOOLS = new Set([
  "superagent_create_ticket",
  "superagent_dispatch_codex",
  "superagent_dispatch_gemini",
]);

const ORCHESTRATOR_TRIGGER_TOOLS = new Set([
  ...ORIGIN_TOOLS,
  "superagent_approve_review",
  "superagent_finalize_ticket",
  "superagent_stop_ticket",
  "superagent_archive_ticket",
]);

const SERVER_NAME = "superagent_superagent-hub";
const DISPATCH_REQUEST_PREFIX = "[SuperAgent 调度请求]";

export function getGuardConfigPath(dataDir: string): string {
  return path.join(path.resolve(dataDir), "guard-config.json");
}

export function getOrchestratorSessionsPath(dataDir: string): string {
  return path.join(path.resolve(dataDir), "orchestrator-sessions.json");
}

export function getOrchestratorSessionsDir(dataDir: string): string {
  return path.join(path.resolve(dataDir), "orchestrator-sessions");
}

function sessionFileName(conversationId: string): string {
  const key = /^[a-z0-9_-]+$/.test(conversationId) ? conversationId : "~" + createHash("sha256").update(conversationId).digest("hex");
  return `${key}.json`;
}

export function writeGuardConfig(dataDir: string, config: GuardConfigFile): void {
  const filePath = getGuardConfigPath(dataDir);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(config, null, 2), "utf-8");
  fs.renameSync(tmpPath, filePath);
}

export function readGuardConfig(dataDir: string): GuardConfigFile {
  const filePath = getGuardConfigPath(dataDir);
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf-8")) as Partial<GuardConfigFile>;
    return {
      orchestratorReadOnly:
        typeof parsed.orchestratorReadOnly === "boolean"
          ? parsed.orchestratorReadOnly
          : true,
    };
  } catch {
    return { orchestratorReadOnly: true };
  }
}

type Session = OrchestratorSessionsFile["sessions"][string];

function readLegacyJson(file: string) {
  const raw = fs.readFileSync(file, "utf8");
  try { return JSON.parse(raw); }
  catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
}

function recoveredSession(): Session {
  return { activatedAt: new Date().toISOString(), reason: "损坏记录已隔离", bypassReadOnly: false };
}

function importLegacySessions(dataDir: string): void {
  const directory = getOrchestratorSessionsDir(dataDir);
  const marker = path.join(directory, ".exact-ids");
  if (fs.existsSync(marker)) return;
  // Serialize first access across the hook and MCP server. Leave the marker absent on failure.
  const storage = new SuperAgentDatabase(dataDir);
  try {
    storage.withTransaction(() => {
      if (fs.existsSync(marker)) return;
      fs.mkdirSync(directory, { recursive: true });
      const legacy = getOrchestratorSessionsPath(dataDir);
      const records = new Map<string, Session>();
      if (fs.existsSync(legacy)) {
        const sessions = readLegacyJson(legacy)?.sessions as OrchestratorSessionsFile["sessions"] | undefined;
        if (sessions && typeof sessions === "object" && !Array.isArray(sessions)) {
          for (const [id, record] of Object.entries(sessions)) {
            records.set(id, typeof record?.activatedAt === "string" ? record : recoveredSession());
          }
        } else {
          fs.renameSync(legacy, legacy + "." + randomUUID() + ".corrupt");
        }
      }
      for (const name of fs.readdirSync(directory)) {
        if (!name.endsWith(".json") && !name.endsWith(".json.legacy")) continue;
        const file = path.join(directory, name);
        const record = readLegacyJson(file) as (Session & { id: string }) | null;
        if (typeof record?.id !== "string" || !record.id || typeof record.activatedAt !== "string") {
          const knownId = typeof record?.id === "string" && record.id;
          if (knownId) records.set(knownId, recoveredSession());
          // Keep unidentifiable exact-name markers for read-only recovery on first use.
          if (knownId || !/^(?:[a-z0-9_-]+|~[a-f0-9]{64})\.json$/.test(name)) {
            fs.renameSync(file, file + "." + randomUUID() + ".corrupt");
          }
          continue;
        }
        if (name === sessionFileName(record.id)) continue;
        records.set(record.id, record);
        if (!name.endsWith(".legacy")) fs.renameSync(file, file + ".legacy");
      }
      for (const [id, record] of records) {
        if (!fs.existsSync(path.join(directory, sessionFileName(id)))) saveSession(dataDir, id, record);
      }
      fs.writeFileSync(marker, "1");
    });
  } finally {
    storage.close();
  }
}

export function readOrchestratorSessions(dataDir: string): OrchestratorSessionsFile {
  importLegacySessions(dataDir);
  const sessions = Object.create(null) as OrchestratorSessionsFile["sessions"];
  const sessionsDir = getOrchestratorSessionsDir(dataDir);
  try {
    if (fs.existsSync(sessionsDir)) {
      for (const entry of fs.readdirSync(sessionsDir)) {
        if (!entry.endsWith(".json")) continue;
        try {
          const item = JSON.parse(
            fs.readFileSync(path.join(sessionsDir, entry), "utf-8")
          ) as { id?: string; retired?: boolean; activatedAt?: string; reason?: string; bypassReadOnly?: boolean };
          if (item?.id && entry === sessionFileName(item.id) && item.activatedAt) {
            if (item.retired) { delete sessions[item.id]; continue; }
            sessions[item.id] = {
              activatedAt: item.activatedAt,
              reason: item.reason ?? "unknown",
              bypassReadOnly: item.bypassReadOnly === true,
            };
          }
        } catch {
          // Ignore corrupted single session marker.
        }
      }
    }
  } catch {
    // Ignore directory read error.
  }
  return { sessions };
}

function sessionRecord(dataDir: string, id: string): OrchestratorSessionsFile["sessions"][string] | undefined {
  const dir = getOrchestratorSessionsDir(dataDir);
  const file = path.join(dir, sessionFileName(id));
  const raw = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
  if (raw !== null) {
    try {
      const record = JSON.parse(raw);
      if (record?.id === id && typeof record.activatedAt === "string") return record;
    } catch (error) { if (!(error instanceof SyntaxError)) throw error; }
  }
  if (!fs.existsSync(path.join(dir, ".exact-ids"))) {
    importLegacySessions(dataDir);
    return sessionRecord(dataDir, id);
  }
  if (raw === null) return undefined;
  fs.writeFileSync(file + "." + randomUUID() + ".corrupt", raw);
  const recovered = recoveredSession();
  saveSession(dataDir, id, recovered);
  return recovered;
}

function saveSession(dataDir: string, id: string, record: OrchestratorSessionsFile["sessions"][string]): void {
  const directory = getOrchestratorSessionsDir(dataDir);
  fs.mkdirSync(directory, { recursive: true });
  const file = path.join(directory, sessionFileName(id));
  const temp = file + "." + randomUUID() + ".tmp";
  fs.writeFileSync(temp, JSON.stringify({ ...record, id }), "utf8");
  fs.renameSync(temp, file);
}

export function registerOrchestratorSession(dataDir: string, conversationId: string, reason: string): void {
  const previous = sessionRecord(dataDir, conversationId);
  if (!previous || previous.retired) {
    saveSession(dataDir, conversationId, { activatedAt: new Date().toISOString(), reason, bypassReadOnly: false });
  }
}

export function setSessionReadOnlyBypass(dataDir: string, conversationId: string, bypass: boolean): void {
  const session = sessionRecord(dataDir, conversationId);
  if (!session) throw new Error("未登记的调度会话");
  saveSession(dataDir, conversationId, { ...session, bypassReadOnly: bypass });
}

function normalizeToolName(raw: string | undefined): string {
  return (raw ?? "").trim().toLowerCase();
}

function resolveHookCall(call?: HookToolCall) {
  const wrapped = normalizeToolName(call?.name) === "call_mcp_tool";
  const args = call?.args;
  const name = wrapped ? args?.ToolName : call?.name;
  const tool = [...ORCHESTRATOR_TRIGGER_TOOLS].find(t => wrapped
    ? args?.ServerName === SERVER_NAME && name === t
    : name === t || name === `mcp_${SERVER_NAME}_${t}`) ?? "";
  const inner = wrapped ? args?.Arguments ?? args?.arguments ?? args?.ArgumentsJson ?? args?.args : args;
  return { tool, inner };
}

function extractTargetFilePath(args: Record<string, unknown> | undefined): string | null {
  if (!args) return null;
  for (const key of ["Path", "TargetFile", "path", "target_file", "file_path", "filePath"]) {
    const val = args[key];
    if (typeof val === "string" && val.trim()) {
      return val.trim();
    }
  }
  return null;
}

function resolveNearestRealPath(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  try {
    return fs.realpathSync.native(resolved);
  } catch {
    // Target file may not exist yet; resolve its nearest existing ancestor to catch symlink escapes.
    const suffixParts: string[] = [];
    let current = resolved;
    while (true) {
      const parent = path.dirname(current);
      if (parent === current) {
        return resolved;
      }
      suffixParts.unshift(path.basename(current));
      current = parent;
      try {
        const realAncestor = fs.realpathSync.native(current);
        return path.join(realAncestor, ...suffixParts);
      } catch {
        // Keep walking up.
      }
    }
  }
}

function isInsideDirectory(parentDir: string, candidatePath: string, baseCwd?: string): boolean {
  const resolvedParent = resolveNearestRealPath(parentDir);
  const rawTarget = path.isAbsolute(candidatePath)
    ? path.resolve(candidatePath)
    : path.resolve(baseCwd || resolvedParent, candidatePath);
  const resolvedTarget = resolveNearestRealPath(rawTarget);

  const normParent =
    process.platform === "win32" ? resolvedParent.toLowerCase() : resolvedParent;
  const normTarget =
    process.platform === "win32" ? resolvedTarget.toLowerCase() : resolvedTarget;
  const rel = path.relative(normParent, normTarget);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

export function evaluateOrchestratorGuard(
  payload: PreToolUsePayload,
  dataDir: string
): PreToolUseDecision {
  const conversationId = payload.conversationId?.trim() ?? "";
  const lastInput = payload.lastUserInput?.trim() ?? "";
  const toolName = normalizeToolName(payload.toolCall?.name);

  // Record this specific conversation as an Orchestrator session when SuperAgent dispatch occurs.
  // Spawned subagents have distinct conversationIds, so they are never accidentally locked.
  const triggeredByPrompt = lastInput.startsWith(DISPATCH_REQUEST_PREFIX) || lastInput.includes("/superagent-orchestrator");
  const { tool, inner } = resolveHookCall(payload.toolCall);
  const triggeredByTool = ORCHESTRATOR_TRIGGER_TOOLS.has(tool);
  try {
    if (conversationId && (triggeredByPrompt || triggeredByTool)) {
      registerOrchestratorSession(dataDir, conversationId, triggeredByPrompt ? "dispatch_prompt" : tool);
    }
    if (ORIGIN_TOOLS.has(tool)) {
      const args = typeof inner === "string" ? JSON.parse(inner) : inner ?? {};
      captureHostOrigin(dataDir, tool, args as Record<string, unknown>, conversationId, payload.artifactDirectoryPath);
    }
  } catch (error) {
    return { decision: "deny", reason: `无法记录可信宿主来源或会话：${(error as Error).message}` };
  }

  const config = readGuardConfig(dataDir);
  if (!config.orchestratorReadOnly || triggeredByTool) return { decision: "allow" };
  const session = conversationId ? sessionRecord(dataDir, conversationId) : undefined;
  if ((!session && !triggeredByPrompt) || session?.bypassReadOnly === true) return { decision: "allow" };

  if (WRITE_FILE_TOOLS.has(toolName)) {
    const targetPath = extractTargetFilePath(payload.toolCall?.args);
    if (
      targetPath &&
      payload.artifactDirectoryPath &&
      isInsideDirectory(payload.artifactDirectoryPath, targetPath, payload.cwd)
    ) {
      return { decision: "allow" };
    }
    return {
      decision: "deny",
      reason: `SuperAgent 主调度处于只读模式，禁止直接修改文件${targetPath ? `（${targetPath}）` : ""}。请派发给 Worker 在隔离工作区执行；如需临时直接编辑，请在 SuperAgent 控制台临时放行本会话。`,
    };
  }

  if (toolName === "run_command") {
    return {
      decision: "deny",
      reason:
        "SuperAgent 主调度处于只读模式，禁止直接运行终端命令。请将编码、构建与验证派发给 Worker 执行；如需临时允许，请在 SuperAgent 控制台临时放行本会话。",
    };
  }

  return { decision: "allow" };
}

export function retireOldSessions(dataDir: string, active: Set<string>, now = Date.now()): number {
  let count = 0;
  for (const [id, record] of Object.entries(readOrchestratorSessions(dataDir).sessions)) {
    if (active.has(id) || now - Date.parse(record.activatedAt) < 30 * 86400_000) continue;
    // A compact marker keeps even a still-open, idle conversation read-only.
    saveSession(dataDir, id, { activatedAt: record.activatedAt, retired: true, reason: "已清理" });
    count++;
  }
  return count;
}
