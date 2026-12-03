import fs from "node:fs";
import { createHash } from "node:crypto";
import { captureHostOrigin } from "./provenance.js";
import path from "node:path";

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
  modelName?: string;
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
  "superagent_get_state",
  "superagent_wait_ticket",
  "superagent_list_ticket_changes",
  "superagent_get_ticket_file_diff",
  "superagent_read_report",
  "superagent_dispatch_gemini",
  "superagent_sync_gemini",
  "superagent_stop_ticket",
  "open_superagent_console",
  "superagent_mode_card",
  "superagent_probe_capabilities",
  ...["open", "state", "plan", "decide_plan", "dispatch", "stage_guidance", "handoff", "verify", "review", "guidance", "release", "question", "answer", "accept", "read_evidence"].map(action => "superagent_workflow_" + action),
]);

const ORCHESTRATOR_TRIGGER_TOOLS = ORIGIN_TOOLS;

const SERVER_NAME = "superagent_superagent-hub";
const DISPATCH_REQUEST_PREFIX = "[SuperAgent 调度请求]";

function sessionMarker(dataDir: string, conversationId: string): string {
  return path.join(dataDir, "workflows", "sessions", createHash("sha256").update(conversationId).digest("hex"));
}

function registerSession(dataDir: string, conversationId: string) {
  const marker = sessionMarker(dataDir, conversationId);
  fs.mkdirSync(path.dirname(marker), { recursive: true });
  try { fs.writeFileSync(marker, new Date().toISOString(), { flag: "wx" }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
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
  const triggeredByPrompt = lastInput.startsWith(DISPATCH_REQUEST_PREFIX) || /^\/superagent(?:\s|$)/i.test(lastInput);
  const { tool, inner } = resolveHookCall(payload.toolCall);
  const triggeredByTool = ORCHESTRATOR_TRIGGER_TOOLS.has(tool);
  try {
    const displayOnly = ["open_superagent_console", "superagent_mode_card", "superagent_workflow_state", "superagent_wait_ticket", "superagent_workflow_read_evidence"].includes(tool);
    if (conversationId && (triggeredByPrompt || (triggeredByTool && !displayOnly))) {
      registerSession(dataDir, conversationId);
    }
    if (ORIGIN_TOOLS.has(tool)) {
      const args = typeof inner === "string" ? JSON.parse(inner) : inner ?? {};
      captureHostOrigin(dataDir, tool, args as Record<string, unknown>, conversationId, payload.artifactDirectoryPath,
        { modelName: payload.modelName, workspacePaths: payload.workspacePaths,
          lastUserInput: tool.startsWith("superagent_workflow_") ? lastInput : undefined });
    }
  } catch (error) {
    return { decision: "deny", reason: `无法记录可信宿主来源或会话：${(error as Error).message}` };
  }

  if (triggeredByTool) return { decision: "allow" };
  const registered = conversationId && fs.existsSync(sessionMarker(dataDir, conversationId));
  if (!registered && !triggeredByPrompt) return { decision: "allow" };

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
      reason: `主对话负责规划和审核，请将${targetPath || "文件"}的修改派给隔离执行者。`,
    };
  }

  if (toolName === "run_command" || toolName === "send_command_input") {
    return {
      decision: "deny",
      reason:
        "请由主对话将编码、构建和验证派给隔离执行者。",
    };
  }

  if (toolName === "schedule") {
    return { decision: "deny", reason: "工单进度由 sidecar 或本轮只读监听者回报。请按派单回执的 waitStrategy 等待。" };
  }

  return { decision: "allow" };
}
