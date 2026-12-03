import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { RegistryStore } from "../registry/store.js";
import type { ModelCapability, TicketRecord, TicketRunRecord } from "../shared/types.js";
import type { SuperAgentDatabase } from "../storage/db.js";
import type { TicketService } from "../ticket/service.js";
import { parseStructuredWorkerOutput } from "../worker-codex/jsonl-parser.js";
import { runGit, verifyReportWorktree } from "../workspace/worktree.js";
import { asRecord, DshAcp, findDshCommand, parseCatalog, readDshVersion, type DshCommand } from "./acp.js";

const READ_ONLY_PROFILE = [
  "- id: sandbox-policy\n  config:\n    mode: read-only",
  "- id: approval\n  config:\n    policy: never",
  ...["tool-plugin-manager", "tool-bash", "tool-pwsh", "tool-workflow",
    "tool-subagent", "tool-subagent-fork", "tool-agent-team"].map(id => `- id: ${id}\n  disabled: true`),
].join("\n") + "\n";

export interface DshHealth {
  status: "unavailable" | "detected" | "ready";
  path: string | null;
  version: string | null;
  error: string | null;
  checkedAt: string | null;
  modelCatalog: ModelCapability[];
}

interface ActiveRun {
  runId: string;
  acp: DshAcp;
  sessionId?: string;
  stopRequested: boolean;
}

function diagnostic(error: unknown): string {
  return String(error instanceof Error ? error.message : error)
    .replace(/Bearer\s+[^\s,;]+/gi, "Bearer [redacted]")
    .replace(/\bsk-[A-Za-z0-9_-]{8,}/g, "[redacted]")
    .replace(/(DEEPSEEK_API_KEY\s*[:=]\s*["']?)[^\s"';,]+/gi, "$1[redacted]")
    .slice(0, 1024);
}

class ReportCollector {
  private text = "";
  private messageId: unknown;
  private readonly toolCalls = new Map<string, string>();
  public searched = false;

  constructor(private readonly event: (kind: string, detail: string) => void) {}

  accept(raw: unknown, sessionId?: string): void {
    const frame = asRecord(raw);
    if (!sessionId || frame.sessionId !== sessionId) return;
    const update = asRecord(frame.update);
    const content = asRecord(update.content);
    if (update.sessionUpdate === "agent_message_chunk" && content.type === "text" && typeof content.text === "string") {
      if (update.messageId !== this.messageId) this.text = "";
      this.messageId = update.messageId;
      this.text = (this.text + content.text).slice(0, 1_000_000);
    }
    const callId = update.toolCallId;
    if (typeof callId !== "string") return;
    if (update.sessionUpdate === "tool_call" && typeof update.title === "string") {
      if (this.toolCalls.size >= 1_000) throw new Error("DSH 只读工单工具调用数量超过限制。");
      this.toolCalls.set(callId, update.title);
      this.event("dsh_tool_started", update.title.slice(0, 120));
      this.text = "";
    } else if (update.sessionUpdate === "tool_call_update") {
      const name = this.toolCalls.get(callId);
      if (!name || !["completed", "failed"].includes(String(update.status))) return;
      this.toolCalls.delete(callId);
      const success = update.status === "completed";
      if (success && name === "web_search") this.searched = true;
      this.event(success && name === "web_search" ? "web_search" : "dsh_tool",
        `${name.slice(0, 120)} · ${success ? "完成" : "失败"}`);
    }
  }

  result() {
    return parseStructuredWorkerOutput(this.text.trim().replace(/^\x60\x60\x60(?:json)?\s*([\s\S]+?)\s*\x60\x60\x60$/i, "$1"));
  }
}

export class DshWorkerRunner {
  private health: DshHealth = {
    status: "unavailable", path: null, version: null, error: null, checkedAt: null, modelCatalog: [],
  };
  private discovery: Promise<DshHealth> | undefined;
  private command: DshCommand | undefined;
  private readonly runs = new Map<string, ActiveRun>();
  private readonly profilePath: string;
  private closed = false;

  constructor(
    private readonly storage: SuperAgentDatabase,
    private readonly registry: RegistryStore,
    private readonly tickets: TicketService,
    private readonly onSlotReleased: () => void,
    private readonly discover: (configured: string) => DshCommand = findDshCommand,
  ) {
    this.profilePath = path.join(storage.dataDir, "dsh-superagent-read-only.yml");
  }

  getHealth(): DshHealth {
    return this.health;
  }

  ensureCatalog(force = false): Promise<DshHealth> {
    if (this.discovery) return this.discovery;
    if (!force && this.health.checkedAt && Date.now() - Date.parse(this.health.checkedAt) < 60_000) {
      return Promise.resolve(this.health);
    }
    this.discovery = this.detect().finally(() => { this.discovery = undefined; });
    return this.discovery;
  }

  async assertCapability(model: string | null | undefined, capability: string): Promise<void> {
    if (capability !== "search") throw new Error(`DSH 只读工单暂不支持能力 ${capability}。`);
    await this.availableModel(model);
  }

  async startInitial(ticketId: string, dispatchId: string, prompt: string, requireSearch = false): Promise<TicketRunRecord> {
    const ticket = this.tickets.getTicketOrThrow(ticketId);
    if (ticket.engine !== "dsh_cli" || ticket.deliverableKind !== "report" || !ticket.worktreePath || ticket.branchName) {
      throw new Error("DSH 只接受使用隔离分离检出目录的只读报告工单。");
    }
    const guidelines = this.registry.getProfile(ticket.profileId)?.codingGuidelines;
    const { model, spec } = await this.availableModel(ticket.modelUsed);
    if (this.closed) throw new Error("DSH 调度器已关闭。");
    const { run } = this.tickets.beginRun({
      ticketId, initial: true, isHumanFollowup: false, dispatchId, prompt,
      config: this.registry.getConfig(), model, reasoningEffort: null, allowSubagents: false,
      sandboxMode: "read-only", logFilePath: null,
    });
    const cwd = ticket.worktreePath;
    try {
      const collector = new ReportCollector((kind, detail) => this.tickets.appendEvent(ticketId, run.runId, "info", kind, detail));
      const acp = new DshAcp(spec, cwd, this.profilePath, params => {
        const active = this.runs.get(ticketId);
        if (active?.runId !== run.runId || active.stopRequested || this.closed) return;
        collector.accept(params, active.sessionId);
      });
      const active = { acp, runId: run.runId, stopRequested: false } satisfies ActiveRun;
      this.runs.set(ticketId, active);
      if (acp.child.pid) this.tickets.attachWorkerPid(run.runId, acp.child.pid);
      void this.execute(ticket, model, cwd, active, collector, prompt, requireSearch, guidelines);
      return run;
    } catch (error) {
      this.tickets.failRun(ticketId, run.runId, diagnostic(error));
      this.onSlotReleased();
      throw error;
    }
  }

  async stop(ticketId: string, reason: string): Promise<TicketRecord> {
    const ticket = this.tickets.getTicketOrThrow(ticketId);
    const active = this.runs.get(ticketId);
    if (ticket.activeRunId && (!active || active.runId !== ticket.activeRunId)) {
      throw new Error("DSH 活动轮次由另一宿主管理。请在其所在会话停止，或等进程退出后再恢复。");
    }
    if (active) {
      active.stopRequested = true;
      try {
        await active.acp.terminate(active.sessionId);
      } catch (error) {
        active.stopRequested = false;
        throw error;
      }
    }
    const stopped = this.tickets.stopTicket(ticketId, reason, { expectedRunId: ticket.activeRunId });
    this.onSlotReleased();
    return stopped;
  }

  close(): void {
    this.closed = true;
    for (const active of this.runs.values()) {
      active.stopRequested = true;
      // The ACP runtime shuts down on EOF even if the owning MCP process exits first.
      active.acp.disconnect();
      void active.acp.terminate().catch(error => console.error(diagnostic(error)));
    }
  }

  private async availableModel(requested: string | null | undefined) {
    const health = await this.ensureCatalog();
    const model = requested
      ? health.modelCatalog.find(item => item.id === requested)
      : health.modelCatalog.find(item => item.isDefault);
    if (!this.command || !health.modelCatalog.length) throw new Error(health.error || "DSH 尚未返回可选择的模型。");
    if (!model) throw new Error("所选 DSH 模型不在当前目录中，请在控制台核对模型。");
    return { model: model.id, spec: this.command };
  }

  private async detect(): Promise<DshHealth> {
    const previous = this.health;
    const health: DshHealth = { status: "unavailable", path: null, version: null, error: null, checkedAt: null, modelCatalog: [] };
    let acp: DshAcp | undefined;
    let sessionId: string | undefined;
    this.command = undefined;
    try {
      const spec = this.discover(this.registry.getHostDshExecutable());
      health.path = spec.executable;
      health.version = await readDshVersion(spec, this.storage.dataDir);
      health.status = "detected";
      if (!fs.existsSync(this.profilePath) || fs.readFileSync(this.profilePath, "utf8") !== READ_ONLY_PROFILE) {
        const temporary = `${this.profilePath}.${randomUUID()}`;
        try {
          fs.writeFileSync(temporary, READ_ONLY_PROFILE, { mode: 0o600, flag: "wx" });
          fs.renameSync(temporary, this.profilePath);
        } finally {
          fs.rmSync(temporary, { force: true });
        }
      }
      acp = new DshAcp(spec, this.storage.dataDir, this.profilePath);
      const session = await acp.open(this.storage.dataDir);
      sessionId = session.id;
      health.modelCatalog = parseCatalog(session.state);
      if (!health.modelCatalog.length) throw new Error("DSH ACP 已启动，但未提供模型目录。");
      this.command = spec;
      if (previous.status === "ready" && previous.path === health.path && previous.version === health.version) health.status = "ready";
    } catch (error) {
      health.error = diagnostic(error);
    } finally {
      await acp?.close(sessionId).catch(() => {});
    }
    health.checkedAt = new Date().toISOString();
    this.health = health;
    return health;
  }

  private async execute(ticket: TicketRecord, model: string, cwd: string, active: ActiveRun, collector: ReportCollector, prompt: string, requireSearch: boolean, guidelines?: string): Promise<void> {
    const { acp, runId } = active;
    let closePending = true;
    try {
      const session = await acp.open(cwd);
      active.sessionId = session.id;
      this.storage.db.prepare("UPDATE ticket_runs SET thread_id=? WHERE run_id=? AND status='running'").run(session.id, runId);
      if (!parseCatalog(session.state).some(item => item.id === model)) throw new Error("DSH 新会话未提供所选模型。");
      const selection = await acp.request("session/set_config_option", { sessionId: session.id, configId: "model", value: model });
      if (!parseCatalog(selection).some(item => item.id === model && item.isDefault)) throw new Error("DSH 未确认所选模型。");
      const instructions = [
        "你是只读搜索与调查执行者。遵守工单范围。问题和证据只回报主对话。不要写入文件、变更项目设置或启动其他执行者。",
        `目标：${ticket.mandate}`,
        ...(prompt !== ticket.mandate ? [prompt] : []),
        ...(guidelines ? [`配置指引：${guidelines}`] : []),
        ...(requireSearch ? ["调用原生 web_search 核对来源。搜索不可用时返回 blocked，说明缺少的能力。"] : []),
        '最终输出为 JSON 对象 { "outcome": "ready|needs_input|blocked|out_of_scope", "summary": "完整 Markdown 报告", "question": null, "verification_summary": null, "changed_files": [] }。有待决事项时在 question 写出具体问题。',
      ].join("\n\n");
      const terminal = asRecord(await acp.request("session/prompt", {
        sessionId: session.id, prompt: [{ type: "text", text: instructions }],
      }, 20 * 60_000));
      await acp.close(session.id);
      closePending = false;
      if (active.stopRequested || this.closed) return;
      if (terminal.stopReason !== "end_turn") throw new Error(`DSH 未完整结束本轮（${String(terminal.stopReason)}）。`);
      const result = collector.result();
      if (!result.ok) throw new Error(result.error);
      if (result.value.changed_files.length) throw new Error("DSH 只读工单回报了写入操作。");
      verifyReportWorktree(ticket.workspaceRoot, ticket.id, cwd, null, ticket.baseCommitSha);
      if (runGit(cwd, ["status", "--porcelain", "--untracked-files=all"]).stdout.trim())
        throw new Error("DSH 只读工单的副本存在变更，已保留供核对。");
      if (requireSearch && !collector.searched && result.value.outcome === "ready") {
        result.value.outcome = "blocked";
        result.value.question = "本轮缺少完成的 DSH 原生检索事件。请核对 DSH 账号的搜索权限，或改派支持检索的执行者。";
      }
      this.tickets.completeRunWithStructuredOutput(ticket.id, runId, result.value);
      this.health = { ...this.health, status: "ready", error: null };
    } catch (error) {
      if (closePending) {
        try {
          await acp.close(active.sessionId);
        } catch (stopError) {
          if (!active.stopRequested && !this.closed) {
            const message = diagnostic(stopError);
            this.health = { ...this.health, status: "detected", error: message };
            this.tickets.appendEvent(ticket.id, runId, "error", "dsh_shutdown_pending", message);
            // Keep the slot and local handle until the retained process actually exits.
            await acp.exited;
          }
        }
      }
      if (!active.stopRequested && !this.closed) {
        const message = diagnostic(error);
        this.health = { ...this.health, status: "detected", error: message };
        this.tickets.failRun(ticket.id, runId, message);
      }
    } finally {
      if (this.runs.get(ticket.id) === active) this.runs.delete(ticket.id);
      if (!this.closed) this.onSlotReleased();
    }
  }
}
