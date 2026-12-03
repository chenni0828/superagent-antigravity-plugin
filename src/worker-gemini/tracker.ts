import fs from "node:fs";
import path from "node:path";
import type {
  TicketRecord,
  TicketRunRecord,
  WorkerOutcome,
} from "../shared/types.js";
import type { RegistryStore } from "../registry/store.js";
import type { TicketService } from "../ticket/service.js";
import type { SuperAgentDatabase } from "../storage/db.js";
import { listTicketChanges } from "../workspace/diff.js";
import { canonicalPath, listRegisteredWorktrees, runGit, verifyExternalGitWorkspace } from "../workspace/worktree.js";
import {
  buildGeminiSubagentPrompt,
  GEMINI_REPORT_DEFINITION,
  GEMINI_WRITE_DEFINITION,
} from "./prompt-builder.js";

export interface AttachGeminiSubagentInput {
  ticketId: string;
  runId?: string;
  subagentConversationId: string;
  worktreePath?: string;
}

export interface SyncGeminiCompleteInput {
  ticketId: string;
  runId?: string;
  subagentConversationId?: string;
  worktreePath?: string;
  outcome?: WorkerOutcome;
  summary?: string;
  question?: string | null;
  verificationSummary?: string | null;
  changedFiles?: string[];
  failed?: boolean;
  errorMessage?: string;
  subagentKilled?: boolean;
}

export interface StopGeminiResult {
  ticket: TicketRecord;
  previousSubagentId: string | null;
  unsavedFilesCount: number;
  unsavedWorkWarning: string | null;
}

export class GeminiWorkerTracker {
  constructor(
    private readonly registry: RegistryStore,
    private readonly tickets: TicketService,
    private readonly storage: SuperAgentDatabase,
    private readonly onSlotReleased?: () => void
  ) {}

  public prepareDispatch(ticket: TicketRecord, dispatchId: string, instruction: string) {
    if (ticket.engine !== "gemini_subagent") throw new Error("当前工单不属于原生子代理。");
    const writing = ticket.deliverableKind === "changes";
    if (writing && (!this.registry.getProfile(ticket.profileId)?.writable || ticket.geminiWorkspaceMode !== "branch")) {
      throw new Error("原生实施轮次需要可写配置及独立分支工作区。");
    }
    const existing = this.tickets.firstRunReceipt(ticket.id);
    if (existing) {
      const run = this.tickets.getRun(existing.runId)!;
      if (run.dispatchId !== dispatchId) throw new Error("当前轮次与分配编号不匹配。");
      if (run.status !== "running" || run.subagentConversationId) {
        return { mode: "existing_run" as const, ticketId: ticket.id, runId: run.runId,
          status: run.status, waitStrategy: run.waitStrategy, subagentConversationId: run.subagentConversationId };
      }
      return this.invocationReceipt(ticket, run);
    }
    const { run, ticket: running } = this.storage.withTransaction(() => {
      const originals = writing ? listRegisteredWorktrees(ticket.workspaceRoot) : [];
      const receipt = this.tickets.beginRun({
        ticketId: ticket.id, dispatchId, prompt: instruction, initial: true, isHumanFollowup: false,
        config: this.registry.getConfig(), sandboxMode: writing ? "workspace-write" : "read-only",
        model: ticket.modelUsed ?? "inherit", reasoningEffort: null,
        allowSubagents: false, subagentConversationId: null, logFilePath: null,
      });
      if (writing) this.storage.db.prepare("INSERT INTO kv_settings VALUES(?,?,?)")
        .run("native-existing-worktrees:"+receipt.run.runId,JSON.stringify(originals),new Date().toISOString());
      return receipt;
    });
    return this.invocationReceipt(running, run);
  }

  private invocationReceipt(ticket: TicketRecord, run: TicketRunRecord) {
    const workspaceMode = ticket.geminiWorkspaceMode ?? "branch";
    const writing = ticket.deliverableKind === "changes";
    const definition = writing ? GEMINI_WRITE_DEFINITION : GEMINI_REPORT_DEFINITION;
    const origin = this.storage.db.prepare("SELECT artifact_directory FROM tickets WHERE id=?").get(ticket.id);
    const reportFile = typeof origin?.artifact_directory === "string"
      ? path.join(origin.artifact_directory, ticket.id+"-"+run.runId+"-source.md") : null;
    const prompt = buildGeminiSubagentPrompt({
      ticketId: ticket.id, title: ticket.title, mandate: ticket.mandate, instruction: run.prompt,
      workspaceMode, baseCommitSha: ticket.baseCommitSha, writing,
      repository: ticket.workspaceRoot, guidelines: ticket.codingGuidelines,
    });
    return { mode: "prepared" as const, originConversation: ticket.originConversation,
      ticketId: ticket.id, runId: run.runId, slotType: run.slotType, status: run.status,
      waitStrategy: run.waitStrategy, invocationMode: "invoke_subagent" as const,
      subagentType: definition.Name, subagentDefinition: definition,
      workspaceMode, model: run.model ?? "inherit", reportFile,
      prompt: prompt + (reportFile ? "\n宿主支持输出 Artifact 时，将完整报告保存到 " + reportFile + "，只回传摘要和保存回执。" : "") };
  }

  public attachSubagent(input: AttachGeminiSubagentInput): TicketRecord {
    const ticket = this.tickets.getTicketOrThrow(input.ticketId);
    if (ticket.engine !== "gemini_subagent") {
      throw new Error(`工单 ${ticket.id} 不是 gemini_subagent 工单。`);
    }
    const runId = input.runId?.trim() || ticket.activeRunId;
    if (!runId || ticket.activeRunId !== runId) {
      throw new Error(
        `工单 ${ticket.id} 当前活跃 Run 为 ${ticket.activeRunId ?? "(无)"}，与传入 runId (${runId ?? "(空)"}) 不匹配。`
      );
    }

    // Verify workspace BEFORE mutating subagentConversationId so invalid paths leave clean state.
    const verifiedWorkspace = input.worktreePath?.trim()
      ? this.verifyWorkspaceForTicket(ticket, input.worktreePath.trim(), runId)
      : null;

    let updated = this.tickets.attachGeminiSubagent(
      ticket.id,
      runId,
      input.subagentConversationId
    );

    if (verifiedWorkspace) {
      updated = this.persistVerifiedWorkspace(updated, verifiedWorkspace, runId);
    }

    return updated;
  }

  public syncResult(input: SyncGeminiCompleteInput) {
    const ticket = this.tickets.getTicketOrThrow(input.ticketId);
    if (ticket.engine !== "gemini_subagent") {
      throw new Error(`工单 ${ticket.id} 不是 gemini_subagent 工单。`);
    }
    const runId = input.runId?.trim() || ticket.activeRunId;
    const saved = runId ? this.tickets.getRun(runId) : null;
    if (saved?.ticketId === ticket.id && !ticket.activeRunId &&
        ((input.failed && saved.status === "failed") ||
         (!input.failed && saved.status === "completed" && saved.summary === input.summary?.trim()))) {
      return { ticket, nextQueuedFollowup: null };
    }
    if (!runId || ticket.activeRunId !== runId) {
      throw new Error(
        `工单 ${ticket.id} 当前活跃 Run 为 ${ticket.activeRunId ?? "(无)"}，与传入 runId (${runId ?? "(空)"}) 不匹配。`
      );
    }

    if (!input.failed && !input.subagentConversationId?.trim() && !this.tickets.getRun(runId)?.subagentConversationId) {
      throw new Error("请先绑定本轮实际的宿主子会话。");
    }
    // Verify workspace BEFORE updating subagent ID or completing the run.
    const candidateWorkspace = input.worktreePath?.trim() || (ticket.deliverableKind === "changes" && !input.failed ? ticket.worktreePath : null);
    const verifiedWorkspace = candidateWorkspace
      ? this.verifyWorkspaceForTicket(ticket, candidateWorkspace, runId)
      : null;

    let current = ticket;
    if (input.subagentConversationId?.trim()) {
      current = this.tickets.attachGeminiSubagent(
        current.id,
        runId,
        input.subagentConversationId.trim(),
        !input.failed
      );
    }
    if (verifiedWorkspace) {
      current = this.persistVerifiedWorkspace(current, verifiedWorkspace, runId);
    }

    let finalTicket: TicketRecord;
    if (input.failed) {
      finalTicket = this.tickets.failRun(
        current.id,
        runId,
        input.errorMessage?.trim() || "Gemini 子代理执行失败",
        undefined,
        { geminiSubagentKilled: Boolean(input.subagentKilled) }
      );
    } else {
      let outcome: WorkerOutcome = input.outcome ?? "ready";
      let question = input.question ?? null;
      if (outcome === "ready" && !this.tickets.getRun(runId)?.worktreePath) {
        outcome = "blocked";
        question = "请从宿主确认本轮子代理的隔离工作区绝对根路径，以便核验报告。";
      }
      const summary = input.summary?.trim();
      if (!summary) {
        throw new Error("同步完成结果时必须提供 summary。");
      }
      finalTicket = this.tickets.completeRunWithStructuredOutput(
        current.id,
        runId,
        {
          outcome,
          summary,
          question,
          verification_summary: input.verificationSummary ?? null,
          changed_files: input.changedFiles ?? [],
        },
        undefined,
        {
          geminiSubagentState: input.subagentKilled
            ? "killed"
            : current.geminiSubagentId
              ? "idle"
              : "none",
        }
      );
    }

    // Releasing a slot may unblock queued Codex follow-ups.
    this.onSlotReleased?.();

    const nextQueuedFollowup = this.tickets.listQueuedFollowupHeads(finalTicket.id)[0] ?? null;
    return {
      ticket: finalTicket,
      nextQueuedFollowup,
    };
  }

  public stopTicket(
    ticketId: string,
    reason = "人工停止 Gemini 子代理工单",
    markKilled = true
  ): StopGeminiResult {
    const ticket = this.tickets.getTicketOrThrow(ticketId);
    if (ticket.engine !== "gemini_subagent") {
      throw new Error(`工单 ${ticket.id} 不是 gemini_subagent 工单。`);
    }

    let unsavedFilesCount = 0;
    let unsavedWorkWarning: string | null = null;
    if (
      ticket.worktreePath &&
      !ticket.worktreeCleaned &&
      fs.existsSync(ticket.worktreePath)
    ) {
      try {
        const changes = listTicketChanges(
          ticket.id,
          ticket.worktreePath,
          ticket.baseCommitSha
        );
        unsavedFilesCount = changes.totalFiles;
        if (unsavedFilesCount > 0 && !ticket.deliveredCommitSha) {
          unsavedWorkWarning = `子代理工作区 ${ticket.worktreePath} 有 ${unsavedFilesCount} 个未保存变更。请在原对话核对并保留成果后再释放宿主工作区。`;
        }
      } catch {
        // Ignore inspection failure when workspace was already removed by host.
      }
    }

    const previousSubagentId = ticket.geminiSubagentId;
    const stopped = this.tickets.stopTicket(ticket.id, reason, {
      markGeminiKilled: markKilled,
    });

    this.onSlotReleased?.();

    return {
      ticket: stopped,
      previousSubagentId,
      unsavedFilesCount,
      unsavedWorkWarning,
    };
  }

  private verifyWorkspaceForTicket(
    ticket: TicketRecord,
    rawWorkspacePath: string,
    runId: string
  ) {
    // A read-only host may share the opened repository. It is never plugin-owned.
    if (ticket.deliverableKind === "report" && ticket.geminiWorkspaceMode === "share" &&
        canonicalPath(rawWorkspacePath) === canonicalPath(ticket.workspaceRoot)) {
      const head = runGit(ticket.workspaceRoot, ["rev-parse", "HEAD"]).stdout.trim();
      if (head !== (ticket.originHeadSha ?? ticket.baseCommitSha)) throw new Error("共享仓库基线已变化，请重新派发只读审查。");
      return { worktreePath: ticket.workspaceRoot, branchName: null, headCommitSha: head, isRegisteredWorktree: false };
    }
    const disallowedPaths = this.tickets.listTickets()
      .filter(other => other.id !== ticket.id && other.worktreePath && !other.worktreeCleaned)
      .map(other => other.worktreePath!);

    const verified = verifyExternalGitWorkspace(
      ticket.workspaceRoot,
      rawWorkspacePath,
      ticket.deliverableKind === "report" ? ticket.originHeadSha ?? ticket.baseCommitSha : ticket.baseCommitSha,
      { disallowedPaths }
    );
    if (ticket.deliverableKind === "changes" && (!verified.isRegisteredWorktree || !verified.branchName ||
        verified.branchName === "main" || verified.branchName.startsWith("superagent/"))) {
      throw new Error("原生实施必须交回由宿主创建的独立分支工作副本。");
    }
    if (ticket.deliverableKind === "changes") {
      const recorded = this.storage.db.prepare("SELECT value_json FROM kv_settings WHERE key=?")
        .get("native-existing-worktrees:"+runId);
      if (!recorded) throw new Error("缺少本轮原生工作副本的派发记录。");
      const originals = JSON.parse(String(recorded.value_json)) as ReturnType<typeof listRegisteredWorktrees>;
      if (originals.some(entry => entry.canonicalWorktreePath === canonicalPath(verified.worktreePath) ||
          entry.branchRef === "refs/heads/"+verified.branchName)) {
        throw new Error("该工作副本在本轮派发前已存在，不能作为本轮原生执行成果。");
      }
    }
    if (ticket.worktreePath && canonicalPath(ticket.worktreePath) !== canonicalPath(verified.worktreePath)) {
      throw new Error("原生执行者实际工作副本与本轮登记不符。");
    }
    return verified;
  }

  private persistVerifiedWorkspace(
    ticket: TicketRecord,
    verified: ReturnType<typeof verifyExternalGitWorkspace>,
    runId: string
  ): TicketRecord {
    const updated = this.tickets.setTicketWorktree(
      ticket.id,
      verified.worktreePath,
      verified.branchName
    );
    this.tickets.appendEvent(
      ticket.id,
      runId,
      "info",
      "workspace_verified",
      `已核实 Gemini 子代理真实工作副本: ${verified.worktreePath}（分支=${verified.branchName ?? "detached"}, HEAD=${verified.headCommitSha.slice(0, 8)}）`
    );
    return updated;
  }
}
