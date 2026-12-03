import type {
  DelegationEvent,
  TokenUsage,
  WorkerOutcome,
  WorkerStructuredOutput,
} from "../shared/types.js";

export interface ParsedJsonlCallbacks {
  onThreadStarted?: (threadId: string) => void;
  onLog?: (level: "info" | "warn" | "error", kind: string, message: string) => void;
  onDelegation?: (event: DelegationEvent) => void;
  onTurnFailed?: (message: string) => void;
  onCommandFailure?: (diagnostic: string) => void;
  onCommandCompleted?: (command: string, exitCode: number | null, output: string) => void;
}

const VALID_OUTCOMES: readonly WorkerOutcome[] = [
  "ready",
  "needs_input",
  "blocked",
  "out_of_scope",
];

function extractSubagentDelegation(
  item: Record<string, unknown>
): DelegationEvent | null {
  const itemType = String(item.type ?? "").toLowerCase();
  const toolName = String(
    item.tool ?? item.name ?? item.tool_name ?? ""
  ).toLowerCase();

  const isDelegation =
    itemType.includes("collab") ||
    itemType.includes("subagent") ||
    itemType.includes("agent_call") ||
    itemType.includes("delegate") ||
    toolName === "spawn_agent" ||
    toolName === "wait_agent" ||
    toolName === "close_agent" ||
    toolName === "send_input" ||
    toolName === "wait" ||
    toolName.includes("subagent") ||
    toolName.includes("spawn_agent") ||
    toolName.includes("delegate");

  if (!isDelegation) {
    return null;
  }

  const label = toolName || itemType || "subagent";
  const detail =
    typeof item.prompt === "string"
      ? item.prompt
      : typeof item.message === "string"
        ? item.message
        : typeof item.text === "string"
          ? item.text
          : typeof item.status === "string"
            ? `status=${item.status}`
            : JSON.stringify(item).slice(0, 200);

  return {
    timestamp: new Date().toISOString(),
    toolOrType: label,
    summary: detail.slice(0, 240),
  };
}

export class CodexJsonlParser {
  private buffer = "";
  public threadId: string | null = null;
  public sawTurnCompleted = false;
  public sawTurnFailed = false;
  public turnFailureMessage: string | null = null;
  public lastAgentMessageText: string | null = null;
  public delegations: DelegationEvent[] = [];
  public usage: TokenUsage = {
    inputTokens: 0,
    cachedInputTokens: 0,
    outputTokens: 0,
  };

  constructor(private readonly callbacks: ParsedJsonlCallbacks = {}) {}

  public feed(chunk: string): void {
    this.buffer += chunk;
    const lines = this.buffer.split(/\r?\n/);
    this.buffer = lines.pop() ?? "";
    for (const line of lines) {
      this.processLine(line);
    }
  }

  public flush(): void {
    if (this.buffer.trim()) {
      this.processLine(this.buffer);
    }
    this.buffer = "";
  }

  private processLine(rawLine: string): void {
    const trimmed = rawLine.trim();
    if (!trimmed) {
      return;
    }

    let rawParsed: unknown;
    try {
      rawParsed = JSON.parse(trimmed);
    } catch {
      this.callbacks.onLog?.("info", "codex_stdout", trimmed.slice(0, 500));
      return;
    }

    if (!rawParsed || typeof rawParsed !== "object" || Array.isArray(rawParsed)) {
      this.callbacks.onLog?.("warn", "codex_stdout_non_object", trimmed.slice(0, 200));
      return;
    }
    const parsed = rawParsed as Record<string, unknown>;

    const type = String(parsed.type ?? "");
    const topLevelDelegation =
      type.toLowerCase().includes("collab") || type.toLowerCase().includes("subagent")
        ? extractSubagentDelegation(parsed)
        : null;
    if (topLevelDelegation) {
      this.delegations.push(topLevelDelegation);
      this.callbacks.onDelegation?.(topLevelDelegation);
      return;
    }
    if (type === "thread.started") {
      const tid =
        typeof parsed.thread_id === "string"
          ? parsed.thread_id
          : typeof parsed.session_id === "string"
            ? parsed.session_id
            : null;
      if (tid) {
        this.threadId = tid;
        this.callbacks.onThreadStarted?.(tid);
      }
      return;
    }

    if (type === "turn.completed") {
      this.sawTurnCompleted = true;
      const usageObj = parsed.usage as Record<string, unknown> | undefined;
      if (usageObj && typeof usageObj === "object") {
        this.usage.inputTokens += Number(usageObj.input_tokens ?? 0);
        this.usage.cachedInputTokens += Number(
          usageObj.cached_input_tokens ?? 0
        );
        this.usage.outputTokens += Number(usageObj.output_tokens ?? 0);
      }
      this.callbacks.onLog?.(
        "info",
        "turn_completed",
        `本轮完成 (in=${this.usage.inputTokens}, cached=${this.usage.cachedInputTokens}, out=${this.usage.outputTokens})`
      );
      return;
    }

    if (type === "turn.failed" || type === "error") {
      const errObj = parsed.error as Record<string, unknown> | string | undefined;
      const msg =
        typeof errObj === "string"
          ? errObj
          : typeof errObj?.message === "string"
            ? errObj.message
            : typeof parsed.message === "string"
              ? parsed.message
              : JSON.stringify(parsed).slice(0, 400);
      if (type === "turn.failed") {
        this.sawTurnFailed = true;
        this.turnFailureMessage = msg;
        this.callbacks.onTurnFailed?.(msg);
      }
      this.callbacks.onLog?.("error", type, msg);
      return;
    }

    if (type === "item.completed" || type === "item.started") {
      const item = parsed.item as Record<string, unknown> | undefined;
      if (!item || typeof item !== "object") {
        return;
      }
      const itemType = String(item.type ?? "");
      if (type === "item.completed" && ["web_search", "web_search_call"].includes(itemType)) {
        this.callbacks.onLog?.("info", "web_search", String(item.query ?? JSON.stringify(item.action ?? {}) ).slice(0, 500));
        return;
      }

      const delegation = extractSubagentDelegation(item);
      if (delegation && type === "item.completed") {
        this.delegations.push(delegation);
        this.callbacks.onDelegation?.(delegation);
        return;
      }

      if (type === "item.completed" && itemType === "agent_message") {
        if (typeof item.text === "string") {
          this.lastAgentMessageText = item.text;
          this.callbacks.onLog?.(
            "info",
            "agent_message",
            item.text.slice(0, 400)
          );
        }
        return;
      }

      if (type === "item.completed" && itemType === "command_execution") {
        const cmd = String(item.command ?? "");
        if (typeof item.exit_code === "number" && item.exit_code !== 0) {
          this.callbacks.onCommandFailure?.(cmd + "\n" + String(item.aggregated_output ?? item.output ?? "").slice(-24_000));
        }
        const exitCode = typeof item.exit_code === "number" && Number.isInteger(item.exit_code) ? item.exit_code : null;
        this.callbacks.onCommandCompleted?.(cmd, exitCode, String(item.aggregated_output ?? item.output ?? ""));
        return;
      }

      if (type === "item.completed" && itemType === "file_change") {
        const changes = Array.isArray(item.changes)
          ? (item.changes as Array<Record<string, unknown>>)
              .map((c) => `${String(c.kind ?? "edit")}:${String(c.path ?? "")}`)
              .join(", ")
          : String(item.path ?? "file_change");
        this.callbacks.onLog?.("info", "file_change", changes.slice(0, 300));
      }
    }
  }
}

export function parseStructuredWorkerOutput(
  rawText: string | null | undefined
):
  | { ok: true; value: WorkerStructuredOutput }
  | { ok: false; error: string } {
  if (!rawText || !rawText.trim()) {
    return { ok: false, error: "末条输出为空，缺少结构化结果" };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText.trim());
  } catch (err: unknown) {
    return {
      ok: false,
      error: `输出不是合法 JSON: ${(err as Error).message}`,
    };
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, error: "结构化输出必须是 JSON 对象" };
  }

  const obj = parsed as Record<string, unknown>;
  if (Object.keys(obj).some(key => !["outcome", "summary", "question", "verification_summary", "changed_files"].includes(key))) {
    return { ok: false, error: "结构化输出含 schema 以外的字段" };
  }
  const outcome = obj.outcome;
  if (
    typeof outcome !== "string" ||
    !VALID_OUTCOMES.includes(outcome as WorkerOutcome)
  ) {
    return {
      ok: false,
      error: `无效的 outcome 字段: ${String(outcome)}`,
    };
  }

  if (typeof obj.summary !== "string" || !obj.summary.trim()) {
    return { ok: false, error: "缺少非空字符串字段 summary" };
  }

  if (obj.question !== null && typeof obj.question !== "string") {
    return { ok: false, error: "question 必须是 string 或 null" };
  }

  if (
    obj.verification_summary !== null &&
    typeof obj.verification_summary !== "string"
  ) {
    return { ok: false, error: "verification_summary 必须是 string 或 null" };
  }

  if (!Array.isArray(obj.changed_files) || !obj.changed_files.every(x => typeof x === "string")) {
    return { ok: false, error: "changed_files 必须是字符串数组" };
  }
  const changedFiles = obj.changed_files as string[];
  return {
    ok: true,
    value: {
      outcome: outcome as WorkerOutcome,
      summary: obj.summary.trim(),
      question: typeof obj.question === "string" && obj.question.trim() ? obj.question.trim() : null,
      verification_summary:
        typeof obj.verification_summary === "string" && obj.verification_summary.trim()
          ? obj.verification_summary.trim()
          : null,
      changed_files: changedFiles,
    },
  };
}
