import { once } from "node:events";
import { createRunCache, cacheEnvironment, cleanRunCache } from "./run-cache.js";
import { recordSandboxFailure, runtimeCapabilityNotes } from "./capabilities.js";
import { executionSandbox } from "../workflow/validation.js";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import type {
  CodexCandidate,
  CodexProbeResult,
  CodexSpeed,
  FollowupRecord,
  ModelCapability,
  ModelCatalogStatus,
  ReasoningEffort,
  TicketRecord,
  TicketRunRecord,
} from "../shared/types.js";
import type { SuperAgentDatabase } from "../storage/db.js";
import type { RegistryStore } from "../registry/store.js";
import { getFastServiceTier, getModelCapability, validateReasoningEffortForModel } from "../registry/defaults.js";
import { isProcessAlive } from "../ticket/concurrency.js";
import type { TicketService } from "../ticket/service.js";
import { verifyExistingWorktree, verifyReportWorktree } from "../workspace/worktree.js";
import { collectCodexCandidates, getAppxPaths, probeCodexCli, probeSubagentFeature, refreshAppxPaths, selectCodexProbe } from "./cli-probe.js";
import { discoverCodexModels } from "./model-catalog.js";
import {
  buildCodexSpawnSpec,
  formatWindowsCmdCommand,
  buildWorkerPrompt,
} from "./command-builder.js";
import {
  CodexJsonlParser,
  parseStructuredWorkerOutput,
} from "./jsonl-parser.js";

export const MAX_WAIT_MS = 150000;

const gitLocationVariables = new Set([
  "GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_PREFIX", "GIT_COMMON_DIR",
  "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_NAMESPACE",
]);

export function buildWorkerEnv(baseEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env = { ...baseEnv };
  for (const key of Object.keys(env)) {
    const name = process.platform === "win32" ? key.toUpperCase() : key;
    if (gitLocationVariables.has(name) || name === "GIT_TERMINAL_PROMPT") delete env[key];
  }
  env.GIT_TERMINAL_PROMPT = "0";
  return env;
}

interface ActiveHandle {
  ticketId: string;
  runId: string;
  child: ChildProcess;
  stoppedByUser: boolean;
  donePromise: Promise<TicketRecord>;
}

interface CatalogRequest {
  expires: number;
  result: Promise<ModelCatalogStatus>;
  status?: ModelCatalogStatus;
}

function selectCodexSpeed(preference: CodexSpeed, model?: ModelCapability): { speed: CodexSpeed; note: string } {
  if (preference === "fast" && model && getFastServiceTier(model) === null) {
    return { speed: "standard", note: `模型目录未列出 ${model.id} 的快速档，本轮请求标准档` };
  }
  const notes = { inherit: "跟随 CLI 速度设置", standard: "请求标准档", fast: "请求快速档" };
  return { speed: preference, note: notes[preference] };
}

export interface DispatchCodexInput {
  initial?: boolean;
  dispatchId?: string;
  ticketId: string;
  prompt: string;
  isHumanFollowup: boolean;
  source?: "human" | "review_rework";
  modelOverride?: string | null;
  reasoningEffortOverride?: ReasoningEffort | null;
  allowSubagentsOverride?: boolean | null;
  consumeFollowupId?: number;
}

export type DispatchCodexResult =
  | {
      mode: "started";
      ticket: TicketRecord;
      run: TicketRunRecord;
    }
  | {
      mode: "queued_followup";
      ticket: TicketRecord;
      followup: FollowupRecord;
    };

export class CodexWorkerRunner {
  private readonly activeHandles = new Map<string, ActiveHandle>();
  private cachedProbe: CodexProbeResult | null = null;
  private probedSetting: string | null = null;
  private probedAppxPaths: readonly string[] = [];
  private catalogRequest?: CatalogRequest;

  constructor(
    private readonly storage: SuperAgentDatabase,
    private readonly registry: RegistryStore,
    private readonly tickets: TicketService,
    private readonly outputSchemaPath: string
  ) {}

  public probe(forceRefresh = false, scanAllCandidates = false): CodexProbeResult {
    const { codexExecutable } = this.registry.getConfig();
    const retryMissing = this.cachedProbe?.ready === false && Date.now() - Date.parse(this.cachedProbe.checkedAt) >= 60000;
    if (
      !forceRefresh &&
      !scanAllCandidates &&
      this.cachedProbe &&
      this.probedSetting === codexExecutable &&
      (codexExecutable || this.probedAppxPaths === getAppxPaths()) &&
      !retryMissing
    ) {
      return this.cachedProbe;
    }
    if (!codexExecutable && (retryMissing || forceRefresh)) void refreshAppxPaths(true);
    return this.storeProbe(codexExecutable, probeCodexCli(codexExecutable, { scanAllCandidates }));
  }

  private storeProbe(codexExecutable: string, probe: CodexProbeResult): CodexProbeResult {
    if (this.probedSetting !== codexExecutable || this.cachedProbe?.selectedPath !== probe.selectedPath ||
        this.cachedProbe?.version !== probe.version) {
      this.catalogRequest = undefined;
    }
    this.cachedProbe = probe;
    this.probedSetting = codexExecutable;
    this.probedAppxPaths = getAppxPaths();
    this.registry.setAutoDetectedExecutable(codexExecutable ? null : probe.selectedPath);
    return probe;
  }

  public async scanCodexCandidates(): Promise<CodexCandidate[]> {
    await refreshAppxPaths(true);
    return collectCodexCandidates(this.registry.getConfig().codexExecutable, { scanAllCandidates: true });
  }

  public async probeAvailableCli(): Promise<CodexProbeResult> {
    if (!this.registry.getConfig().codexExecutable) await refreshAppxPaths();
    return this.probe();
  }

  public getModelCatalogStatus(): ModelCatalogStatus {
    const request = this.probedSetting === this.registry.getConfig().codexExecutable ? this.catalogRequest : undefined;
    if (request?.status && (request.expires > Date.now() || request.status.source !== "live")) return request.status;
    const cached = this.registry.getCachedModelCatalog();
    return { source: cached ? "cached" : "unavailable", updatedAt: cached?.updatedAt ?? null, error: null };
  }

  public async ensureModelCatalog(force = false, candidates?: CodexCandidate[]): Promise<ModelCatalogStatus> {
    const scanned = candidates ?? (force ? await this.scanCodexCandidates() : null);
    const setting = this.registry.getConfig().codexExecutable;
    const probe = scanned
      ? this.storeProbe(setting, selectCodexProbe(scanned, setting))
      : await this.probeAvailableCli();
    let request = this.catalogRequest;
    const isExpired = !request || Date.now() >= request.expires;

    if (!force) {
      const cached = this.registry.getCachedModelCatalog();
      if (cached && cached.models.length > 0 && isExpired) {
        // Stale-while-revalidate: serve persisted catalog immediately without blocking up to 15s.
        const bgReq: CatalogRequest = { expires: Infinity, result: this.readModelCatalog(probe) };
        this.catalogRequest = bgReq;
        void bgReq.result
          .then((bgStatus) => {
            bgReq.status = bgStatus;
            if (bgReq.expires === Infinity) {
              bgReq.expires = Date.now() + (bgStatus.source === "live" ? 300000 : 60000);
            }
          })
          .catch(() => {
            // Swallow late teardown errors after DB close.
          });
        return { source: "cached", updatedAt: cached.updatedAt, error: null };
      }
    }

    if (force || isExpired) {
      request = { expires: Infinity, result: this.readModelCatalog(probe) };
      this.catalogRequest = request;
    }
    const status = await request!.result;
    request!.status = status;
    if (request!.expires === Infinity) {
      request!.expires = Date.now() + (status.source === "live" ? 300000 : 60000);
    }
    // A user may switch executables while the app-server request is in flight.
    if (
      this.storage.isOpen() &&
      (this.catalogRequest !== request || this.probedSetting !== this.registry.getConfig().codexExecutable)
    ) {
      return this.ensureModelCatalog();
    }
    return status;
  }

  private async readModelCatalog(probe: CodexProbeResult): Promise<ModelCatalogStatus> {
    const updatedAt = new Date().toISOString();
    try {
      if (!probe.selectedPath) throw new Error(probe.error ?? "未找到 Codex CLI");
      const models = await discoverCodexModels(probe.selectedPath);
      if (this.storage.isOpen()) {
        this.registry.saveModelCatalog(probe.selectedPath, models, updatedAt);
      }
      return { source: "live", updatedAt, error: null };
    } catch (error) {
      let cached: ReturnType<RegistryStore["getCachedModelCatalog"]> = null;
      if (this.storage.isOpen()) {
        try {
          cached = this.registry.getCachedModelCatalog();
        } catch {
          cached = null;
        }
      }
      return {
        source: cached ? "cached" : "unavailable",
        updatedAt: cached?.updatedAt ?? null,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  public getCachedProbe(): CodexProbeResult {
    return this.cachedProbe && this.probedSetting === this.registry.getConfig().codexExecutable
      ? this.cachedProbe
      : this.probe(false);
  }

  public async startInitial(ticketId: string, dispatchId: string, prompt: string) {
    const result = this.dispatch({ ticketId, dispatchId, prompt, isHumanFollowup: false, initial: true });
    if (result.mode !== "started") throw new Error("首轮派发未启动");
    const { child } = this.activeHandles.get(ticketId)!;
    await once(child, "spawn");
    return result.run;
  }

  public dispatch(input: DispatchCodexInput): DispatchCodexResult {
    const ticket = this.tickets.getTicketForDispatch(input.ticketId);
    if (ticket.engine !== "codex_cli") {
      throw new Error(
        `工单 ${ticket.id} 绑定引擎为 ${ticket.engine}，无法交给 CodexWorkerRunner 执行`
      );
    }
    if (!ticket.worktreePath || !fs.existsSync(ticket.worktreePath)) {
      throw new Error(
        `工单 ${ticket.id} 缺少有效的独立 worktree 目录: ${ticket.worktreePath ?? "(空)"}`
      );
    }
    if (ticket.deliverableKind === "report") {
      verifyReportWorktree(ticket.workspaceRoot, ticket.id, ticket.worktreePath, ticket.branchName, ticket.baseCommitSha);
    } else {
      verifyExistingWorktree(ticket.workspaceRoot, ticket.worktreePath, ticket.branchName);
    }

    const ticketModel = ticket.modelUsed ?? "";
    const model = input.modelOverride === undefined
      ? ticketModel
      : input.modelOverride?.trim() ?? "";
    const reasoningEffort = input.reasoningEffortOverride === undefined
      ? ticket.reasoningEffortUsed
      : input.reasoningEffortOverride;
    if (input.allowSubagentsOverride) throw new Error("独立任务须由原主对话派发。");
    const allowSubagents = false;

    const effortCheck = validateReasoningEffortForModel(
      model,
      reasoningEffort,
      this.registry.getModelCatalog(),
      input.consumeFollowupId !== undefined
        ? { model, reasoningEffort }
        : { model: ticketModel, reasoningEffort: ticket.reasoningEffortUsed }
    );
    if (!effortCheck.valid) {
      throw new Error(effortCheck.message);
    }

    // Single active run per ticket: queue follow-up if currently running.
    if (ticket.status === "running" || this.activeHandles.has(ticket.id)) {
      if (input.initial) throw new Error("工单已有活跃轮次，请查询原轮次。");
      if (input.consumeFollowupId !== undefined) {
        throw new Error(
          `工单 ${ticket.id} 已有活跃轮次，保留排队追问 #${input.consumeFollowupId} 等待后续消费。`
        );
      }
      const followup = this.tickets.enqueueFollowup({
        dispatchId: input.dispatchId,
        ticketId: ticket.id,
        prompt: input.prompt,
        source: input.source ?? (input.isHumanFollowup ? "human" : "review_rework"),
        reasoningEffort,
        allowSubagents,
        model: model || null,
      });
      return {
        mode: "queued_followup",
        ticket: this.tickets.getTicketOrThrow(ticket.id),
        followup,
      };
    }

    let activeProbe = this.probe(false);
    if (!activeProbe.ready) activeProbe = this.probe(true);
    if (!activeProbe.selectedPath) throw new Error(activeProbe.error ?? "未找到可用的本机 Codex CLI 可执行文件");
    const config = this.registry.getConfig();
    const sandbox = executionSandbox(this.storage, ticket, config.codexSandbox);
    const isResume = Boolean(ticket.codexThreadId);
    // An inherited model can be overridden by the ticket worktree's Codex configuration.
    const explicitModel = !isResume && config.codexSpeed === "fast" && model
      ? getModelCapability(model, this.registry.getModelCatalog())
      : undefined;
    const speedRequest = isResume
      ? { speed: ticket.codexThreadSpeed, note: "续跑沿用线程速度" }
      : selectCodexSpeed(config.codexSpeed, explicitModel);

    // Prevent silently resuming a writable thread after global sandbox was tightened to read-only.
    if (
      isResume &&
      ticket.sandboxMode === "workspace-write" &&
      sandbox === "read-only"
    ) {
      throw new Error(
        `安全限制：当前全局沙箱已收紧为 read-only，但工单 ${ticket.id} 的旧 Codex 线程创建于 workspace-write 模式。为防止旧线程沿用原写权限，拒绝 resume 旧线程，请新建只读工单。`
      );
    }

    const stamp = Date.now();
    const logFilePath = path.join(this.storage.logsDir, `${ticket.id}-${stamp}.jsonl`);
    const lastMsgPath = path.join(this.storage.logsDir, `${ticket.id}-${stamp}-last.json`);

    // Build and validate command & prompt BEFORE claiming a DB concurrency slot.
    const spec = buildCodexSpawnSpec({
      executablePath: activeProbe.selectedPath,
      executableKind: activeProbe.selectedKind ?? undefined,
      worktreePath: ticket.worktreePath,
      sandbox,
      networkAccess: config.codexNetworkAccess,
      outputSchemaPath: this.outputSchemaPath,
      outputLastMessagePath: lastMsgPath,
      threadId: ticket.codexThreadId,
      codexSpeed: speedRequest.speed,
      model: model || null,
      reasoningEffort,
      ...(allowSubagents ? { allowSubagents } : {
        allowSubagents, subagentFeature: probeSubagentFeature(activeProbe.selectedPath, activeProbe.version),
      }),
    });

    const fullPrompt = buildWorkerPrompt({
      ticketId: ticket.id,
      title: ticket.title,
      mandate: ticket.mandate,
      instruction: input.prompt + runtimeCapabilityNotes(this.storage, ticket.workspaceRoot, ticket.originConversation, ticket.profileId, sandbox),
      reportOnly: ticket.deliverableKind === "report",
      allowSubagents,
      codingGuidelines: ticket.codingGuidelines,
      isResume, delegationChanged: allowSubagents !== ticket.allowSubagents,
    });

    const { run, ticket: runningTicket } = this.tickets.beginRun({
      initial: input.initial,
      dispatchId: input.dispatchId,
      ticketId: ticket.id,
      prompt: input.prompt,
      isHumanFollowup: input.isHumanFollowup,
      config,
      sandboxMode: sandbox,
      codexSpeedNote: speedRequest.note,
      model: model || null,
      reasoningEffort,
      allowSubagents,
      logFilePath,
      consumeFollowupId: input.consumeFollowupId,
    });

    let child: ChildProcess;
    try {
      const env = buildWorkerEnv(process.env);
      if (sandbox === "workspace-write") {
        const cache = createRunCache(this.storage, run.runId);
        Object.assign(env, cacheEnvironment(cache));
        spec.codexArgs.splice(-1, 0, "-c", `sandbox_workspace_write.writable_roots=${JSON.stringify([cache])}`);
        if (spec.windowsVerbatimArguments) spec.args[3] = formatWindowsCmdCommand(activeProbe.selectedPath, spec.codexArgs);
      }
      child = spawn(spec.command, spec.args, {
        cwd: spec.cwd,
        shell: false,
        detached: process.platform !== "win32",
        windowsHide: true,
        windowsVerbatimArguments: spec.windowsVerbatimArguments,
        stdio: ["pipe", "pipe", "pipe"],
        env,
      });
    } catch (err: unknown) {
      this.tickets.failRun(
        ticket.id,
        run.runId,
        `启动 Codex 进程失败: ${err instanceof Error ? err.message : String(err)}`
      );
      this.tryDrainQueuedFollowup(ticket.id, false);
      throw err;
    }

    child.once("spawn", () => this.tickets.attachWorkerPid(run.runId, child.pid!));

    const logStream = fs.createWriteStream(logFilePath, { flags: "a" });
    logStream.on("error", () => {
      // Prevent unhandled stream errors if log directory is removed during shutdown.
    });
    const stderrChunks: string[] = [];

    const parser = new CodexJsonlParser({
      onCommandCompleted: (command, exitCode, output) => this.tickets.recordCommand(ticket.id, run.runId, command, exitCode, output),
      onCommandFailure: diagnostic => recordSandboxFailure(this.storage, ticket, run.runId, sandbox, diagnostic),
      onThreadStarted: (tid) => {
        this.tickets.attachCodexThreadId(ticket.id, run.runId, tid, speedRequest.speed);
      },
      onLog: (level, kind, message) => {
        this.tickets.appendEvent(ticket.id, run.runId, level, kind, message);
      },
      onDelegation: (event) => {
        this.tickets.recordDelegation(ticket.id, run.runId, event);
      },
    });

    const handle: ActiveHandle = {
      ticketId: ticket.id,
      runId: run.runId,
      child,
      stoppedByUser: false,
      donePromise: Promise.resolve(runningTicket),
    };

    handle.donePromise = new Promise<TicketRecord>((resolve) => {
      let settled = false;
      const finishOnce = (
        finalTicket: TicketRecord,
        drainMode: "all" | "others_only" | "none"
      ) => {
        if (settled) {
          return;
        }
        settled = true;
        if (this.activeHandles.get(ticket.id) === handle) {
          this.activeHandles.delete(ticket.id);
        }
        logStream.end();
        try {
          if (fs.existsSync(lastMsgPath)) {
            fs.unlinkSync(lastMsgPath);
          }
        } catch {
          // Ignore temp cleanup failure.
        }
        resolve(finalTicket);
        try { cleanRunCache(this.storage, run.runId); }
        catch (error) { this.tickets.appendEvent(ticket.id, run.runId, "warn", "cache_cleanup_pending", (error as Error).message); }

        if (drainMode === "all") {
          this.tryDrainQueuedFollowup(ticket.id, true);
        } else if (drainMode === "others_only") {
          this.tryDrainQueuedFollowup(ticket.id, false);
        }
      };

      child.stdout?.setEncoding("utf-8");
      child.stdout?.on("data", (chunk: string) => {
        logStream.write(chunk);
        try {
          parser.feed(chunk);
        } catch (err: unknown) {
          this.tickets.appendEvent(
            ticket.id,
            run.runId,
            "warn",
            "jsonl_parse_error",
            `解析 Codex 事件流异常: ${err instanceof Error ? err.message : String(err)}`
          );
        }
      });

      child.stderr?.setEncoding("utf-8");
      child.stderr?.on("data", (chunk: string) => {
        stderrChunks.push(chunk);
        if (stderrChunks.length > 50) {
          stderrChunks.shift();
        }
        logStream.write(`[stderr] ${chunk}`);
      });

      child.on("error", (err) => {
        if (handle.stoppedByUser) {
          finishOnce(runningTicket, "none");
          return;
        }
        const updated = this.tickets.failRun(
          ticket.id,
          run.runId,
          `启动 Codex 进程失败: ${err.message}`,
          parser.usage
        );
        finishOnce(updated, "others_only");
      });

      child.on("close", (code, signal) => {
        if (settled) return; // spawn errors also emit close after the failed run has settled.
        try {
          parser.flush();
        } catch (err: unknown) {
          this.tickets.appendEvent(
            ticket.id,
            run.runId,
            "warn",
            "jsonl_parse_error",
            `刷新 Codex 事件流异常: ${err instanceof Error ? err.message : String(err)}`
          );
        }
        if (handle.stoppedByUser) {
          finishOnce(runningTicket, "none");
          return;
        }

        const stderrText = stderrChunks.join("").trim().slice(-800);

        let rawOutput: string | null = null;
        if (fs.existsSync(lastMsgPath)) {
          try {
            rawOutput = fs.readFileSync(lastMsgPath, "utf-8");
          } catch {
            rawOutput = null;
          }
        }
        if (!rawOutput || !rawOutput.trim()) {
          rawOutput = parser.lastAgentMessageText;
        }

        const parsed = classifyCodexExit(parser, code, signal, stderrText, rawOutput);
        if (!parsed.ok) {
          const updated = this.tickets.failRun(
            ticket.id,
            run.runId,
            parsed.error,
            parser.usage
          );
          finishOnce(updated, "others_only");
          return;
        }

        const updated = this.tickets.completeRunWithStructuredOutput(
          ticket.id,
          run.runId,
          parsed.value,
          parser.usage
        );
        finishOnce(updated, "all");
      });
    });

    this.activeHandles.set(ticket.id, handle);

    // Feed prompt on stdin and close EOF cleanly.
    child.stdin?.on("error", () => {
      // Prevent unhandled EPIPE if child exits early.
    });
    child.stdin?.end(fullPrompt, "utf-8");

    return {
      mode: "started",
      ticket: runningTicket,
      run,
    };
  }

  public drainQueuedFollowups(): void {
    this.tryDrainQueuedFollowup("", false);
  }

  private tryDrainQueuedFollowup(
    finishedTicketId: string,
    includeFinishedTicket: boolean
  ): void {
    const otherIdleIds = this.tickets
      .listIdleTicketsWithQueuedFollowups()
      .filter((id) => id !== finishedTicketId);
    const candidateTicketIds = includeFinishedTicket
      ? [finishedTicketId, ...otherIdleIds]
      : otherIdleIds;

    for (const tid of candidateTicketIds) {
      const ticket = this.tickets.getTicket(tid);
      if (!ticket || ticket.engine !== "codex_cli") {
        continue;
      }
      const next = this.tickets.peekNextFollowup(tid);
      if (!next) {
        continue;
      }
      try {
        this.dispatch({
          ticketId: tid,
          prompt: next.prompt,
          isHumanFollowup: next.source === "human",
          source: next.source,
          modelOverride: next.model,
          reasoningEffortOverride: next.reasoningEffort,
          allowSubagentsOverride: next.allowSubagents,
          consumeFollowupId: next.id,
        });
      } catch (err: unknown) {
        if (!this.tickets.getQueuedFollowup(tid, next.id)) continue;
        this.tickets.appendEvent(
          tid,
          null,
          "warn",
          "followup_deferred",
          `队列追问暂未能立即启动（已保留在队列中等待可用槽位）: ${(err as Error).message}`
        );
      }
    }
  }

  private async terminateProcessTreeAndConfirmDead(
    pid: number,
    localChild?: ChildProcess,
    requireTreeExit = false
  ): Promise<boolean> {
    if (requireTreeExit && process.platform !== "win32") {
      // New workers lead a process group. For a legacy worker without one,
      // leave the checkout owned by the old assignment until it exits.
      try { process.kill(-pid,"SIGTERM"); }
      catch { return !isProcessAlive(pid); }
      for (let attempt=0;attempt<30;attempt++) {
        try { process.kill(-pid,attempt===10 ? "SIGKILL" : 0); }
        catch (error) { return (error as NodeJS.ErrnoException).code==="ESRCH"; }
        await delay(50);
      }
      return false;
    }
    if (!isProcessAlive(pid)) {
      return true;
    }

    if (process.platform === "win32") {
      try {
        await promisify(execFile)("taskkill", ["/PID", String(pid), "/T", "/F"], {
          windowsHide: true,
          timeout: 4000,
        });
      } catch {
        if (requireTreeExit) return false;
        try {
          if (localChild) {
            localChild.kill("SIGTERM");
          } else {
            process.kill(pid, "SIGTERM");
          }
        } catch {
          // Ignore if process already exited between checks.
        }
      }
    } else {
      try {
        if (localChild) {
          localChild.kill("SIGTERM");
        } else {
          process.kill(pid, "SIGTERM");
        }
      } catch {
        // Ignore.
      }
    }

    // Confirm exit before releasing the slot, while other requests continue to run.
    for (let i = 0; i < 30; i += 1) {
      if (!isProcessAlive(pid)) {
        return true;
      }
      if (process.platform !== "win32" && i === 10) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // Ignore.
        }
      }
      await delay(50);
    }

    return !isProcessAlive(pid);
  }

  public async stop(ticketId: string, reason = "人工停止工单", requireTreeExit = false): Promise<TicketRecord> {
    const ticket = this.tickets.getTicketOrThrow(ticketId);
    const activeRun = ticket.activeRunId
      ? this.tickets.getRun(ticket.activeRunId)
      : null;
    const local = this.activeHandles.get(ticketId);
    const handle = local && local.runId === ticket.activeRunId ? local : undefined;

    if (handle) {
      handle.stoppedByUser = true;
    }

    const targetPid = handle?.child.pid ?? activeRun?.workerPid ?? null;
    if (targetPid && isProcessAlive(targetPid)) {
      const dead = await this.terminateProcessTreeAndConfirmDead(
        targetPid,
        handle?.child,
        requireTreeExit
      );
      if (!dead) {
        if (handle) {
          handle.stoppedByUser = false;
        }
        throw new Error(
          `无法终止工单 ${ticketId} 的活跃进程 PID=${targetPid}；为避免并发写污染，拒绝释放工单状态。`
        );
      }
    } else if (
      activeRun &&
      activeRun.status === "running" &&
      !targetPid &&
      activeRun.ownerPid !== process.pid &&
      isProcessAlive(activeRun.ownerPid)
    ) {
      throw new Error(
        `工单 ${ticketId} 正由另一宿主进程 (PID=${activeRun.ownerPid}) 启动中且尚未登记 workerPid，请稍后重试停止以避免并发冲突。`
      );
    }

    const stopped = this.tickets.stopTicket(ticketId, reason, { expectedRunId: ticket.activeRunId });
    if (handle && this.activeHandles.get(ticketId) === handle) this.activeHandles.delete(ticketId);
    // Releasing a slot by stopping this ticket should wake queued follow-ups on other idle tickets.
    this.tryDrainQueuedFollowup(ticketId, false);
    return stopped;
  }

  public async waitForIdle(
    ticketId: string,
    timeoutMs = 60000,
    runId?: string
  ): Promise<{ settled: boolean; ticket: TicketRecord; targetRunId: string | null }> {
    const boundedMs = Math.max(200, Math.min(timeoutMs, MAX_WAIT_MS));
    const deadline = Date.now() + boundedMs;
    const initial = this.storage.withTransaction(() => {
      const ticket = this.tickets.getTicketOrThrow(ticketId);
      if (runId && !this.storage.db.prepare("SELECT 1 FROM ticket_runs WHERE run_id=? AND ticket_id=?").get(runId, ticketId)) {
        throw new Error(`工单 ${ticketId} 没有轮次 ${runId}`);
      }
      const targetRunId = runId ?? ticket.activeRunId ?? this.tickets.listRunOverviews(ticketId, 1)[0]?.runId ?? null;
      return { ticket, targetRunId };
    }, "DEFERRED");
    const { targetRunId } = initial;
    const settled = (ticket: TicketRecord) => !targetRunId || ticket.activeRunId !== targetRunId || ticket.status !== "running";
    let latest = initial.ticket;
    if (settled(latest)) return { settled: true, targetRunId, ticket: latest };
    const handle = this.activeHandles.get(ticketId);

    if (handle && handle.runId === latest.activeRunId) {
      let timer: NodeJS.Timeout | undefined;
      const timeout = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, boundedMs);
      });
      try {
        await Promise.race([handle.donePromise, timeout]);
        latest = this.tickets.getTicketOrThrow(ticketId);
        return { settled: settled(latest), targetRunId, ticket: latest };
      } finally {
        clearTimeout(timer);
      }
    }

    // Cross-window wait: local process has no handle, so check persisted SQLite state
    // and poll until the remote worker exits or timeout expires.
    let interval = 200;
    while (Date.now() < deadline) {
      const remaining = deadline - Date.now();
      await new Promise((r) => setTimeout(r, Math.min(interval, remaining)));
      interval = Math.min(interval * 2, 2000);

      latest = this.tickets.getTicketOrThrow(ticketId);
      if (settled(latest)) {
        return { settled: true, targetRunId, ticket: latest };
      }

      if (latest.activeRunId) {
        const activeRun = this.tickets.getRun(latest.activeRunId);
        if (
          activeRun &&
          activeRun.status === "running" &&
          !isProcessAlive(activeRun.ownerPid) &&
          (!activeRun.workerPid || !isProcessAlive(activeRun.workerPid))
        ) {
          this.tickets.reconcileOrphans();
          latest = this.tickets.getTicketOrThrow(ticketId);
          if (settled(latest)) {
            return { settled: true, targetRunId, ticket: latest };
          }
        }
      }
    }

    latest = this.tickets.getTicketOrThrow(ticketId);
    return {
      settled: settled(latest),
      targetRunId, ticket: latest,
    };
  }
}

export function classifyCodexExit(parser: CodexJsonlParser, code: number | null, signal: string | null, stderr: string, output: string | null) {
  const diagnostic = stderr ? " | stderr: " + stderr : "";
  if (parser.sawTurnFailed) return { ok: false as const, error: "Codex turn.failed: " + parser.turnFailureMessage + diagnostic };
  if (code !== 0) return { ok: false as const, error: `Codex 异常退出 (exit=${code}, signal=${signal})${diagnostic}` };
  if (!parser.sawTurnCompleted) return { ok: false as const, error: "轮次在 turn.completed 前中断" + diagnostic };
  return parseStructuredWorkerOutput(output);
}
