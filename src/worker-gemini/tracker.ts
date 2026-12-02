import fs from "node:fs";
import type {
  FollowupRecord,
  GeminiWorkspaceMode,
  TicketRecord,
  TicketRunRecord,
  WorkerOutcome,
} from "../shared/types.js";
import type { RegistryStore } from "../registry/store.js";
import type { TicketService } from "../ticket/service.js";
import { listTicketChanges } from "../workspace/diff.js";
import { verifyExternalGitWorkspace } from "../workspace/worktree.js";
import {
  buildGeminiSubagentPrompt,
  GEMINI_REPORT_DEFINITION,
  GEMINI_SUBAGENT_DEFINITION,
  type GeminiSubagentDefinition,
} from "./prompt-builder.js";

export interface PrepareGeminiDispatchInput {
  dispatchId?: string;
  ticketId: string;
  prompt: string;
  isHumanFollowup: boolean;
  source?: "human" | "review_rework";
  forceNewSubagent?: boolean;
  consumeFollowupId?: number;
}

export type PrepareGeminiDispatchResult =
  | {
      mode: "prepared";
      invocationMode: "invoke_subagent" | "send_message";
      subagentType: string;
      subagentDefinition: GeminiSubagentDefinition | null;
      subagentConversationId: string | null;
      workspaceMode: GeminiWorkspaceMode;
      prompt: string;
      ticket: TicketRecord;
      run: TicketRunRecord;
    }
  | {
      mode: "queued_followup";
      ticket: TicketRecord;
      followup: FollowupRecord;
    };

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
    private readonly onSlotReleased?: () => void
  ) {}

  public prepareDispatch(
    input: PrepareGeminiDispatchInput
  ): PrepareGeminiDispatchResult {
    const ticket = this.tickets.getTicketForDispatch(input.ticketId);
    if (ticket.engine !== "gemini_subagent") {
      throw new Error(
        `工单 ${ticket.id} 绑定引擎为 ${ticket.engine}，请改用 Codex 派发工具。`
      );
    }

    // Enforce single active run per ticket: queue follow-ups if currently running.
    if (ticket.status === "running") {
      if (input.consumeFollowupId !== undefined) {
        throw new Error(
          `工单 ${ticket.id} 当前正在运行，无法消费排队追问 #${input.consumeFollowupId}。`
        );
      }
      const followup = this.tickets.enqueueFollowup({
        dispatchId: input.dispatchId,
        ticketId: ticket.id,
        prompt: input.prompt,
        source: input.source ?? (input.isHumanFollowup ? "human" : "review_rework"),
        reasoningEffort: null,
        allowSubagents: ticket.allowSubagents,
        model: null,
      });
      return {
        mode: "queued_followup",
        ticket: this.tickets.getTicketOrThrow(ticket.id),
        followup,
      };
    }

    let effectivePrompt = input.prompt;
    let effectiveIsHuman = input.isHumanFollowup;
    if (input.consumeFollowupId !== undefined) {
      const queued = this.tickets.getQueuedFollowup(ticket.id, input.consumeFollowupId);
      if (queued) {
        if (!effectivePrompt.trim()) {
          effectivePrompt = queued.prompt;
        }
        effectiveIsHuman = queued.source === "human";
      }
    }

    const profile = this.registry.getProfile(ticket.profileId);
    const workspaceMode: GeminiWorkspaceMode =
      ticket.geminiWorkspaceMode ?? profile?.workspaceMode ?? "share";

    const canWakeIdle =
      !input.forceNewSubagent &&
      Boolean(ticket.geminiSubagentId) &&
      ticket.geminiSubagentState === "idle";

    const invocationMode = canWakeIdle ? "send_message" : "invoke_subagent";
    const subagentConversationId = canWakeIdle ? ticket.geminiSubagentId : null;

    const definition = ticket.deliverableKind === "report" ? GEMINI_REPORT_DEFINITION : GEMINI_SUBAGENT_DEFINITION;

    const config = this.registry.getConfig();
    const { run, ticket: runningTicket } = this.tickets.beginRun({
      dispatchId: input.dispatchId,
      ticketId: ticket.id,
      prompt: effectivePrompt,
      isHumanFollowup: effectiveIsHuman,
      config,
      sandboxMode: null,
      model: "inherit",
      reasoningEffort: null,
      allowSubagents: false,
      subagentConversationId,
      logFilePath: null,
      consumeFollowupId: input.consumeFollowupId,
    });

    const prompt = buildGeminiSubagentPrompt({
      ticketId: ticket.id,
      title: ticket.title,
      mandate: ticket.mandate,
      instruction: effectivePrompt,
      reportOnly: ticket.deliverableKind === "report",
      workspaceMode,
      baseCommitSha: ticket.baseCommitSha,
      codingGuidelines: ticket.codingGuidelines,
      isFollowup: canWakeIdle,
    });

    return {
      mode: "prepared",
      invocationMode,
      subagentType: definition.Name,
      subagentDefinition: canWakeIdle ? null : definition,
      subagentConversationId,
      workspaceMode,
      prompt,
      ticket: runningTicket,
      run,
    };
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
      ? this.verifyWorkspaceForTicket(ticket, input.worktreePath.trim())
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
    if (!runId || ticket.activeRunId !== runId) {
      throw new Error(
        `工单 ${ticket.id} 当前活跃 Run 为 ${ticket.activeRunId ?? "(无)"}，与传入 runId (${runId ?? "(空)"}) 不匹配。`
      );
    }

    // Verify workspace BEFORE updating subagent ID or completing the run.
    const verifiedWorkspace = input.worktreePath?.trim()
      ? this.verifyWorkspaceForTicket(ticket, input.worktreePath.trim())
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
      if (outcome === "ready" && current.deliverableKind === "report" && !this.tickets.getRun(runId)?.worktreePath) {
        outcome = "needs_input";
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
          unsavedWorkWarning = `检测到子代理工作区 (${ticket.worktreePath}) 仍有 ${unsavedFilesCount} 个未保存变更。宿主 kill 子代理后会删除其临时工作区；如需保留改动，请先调用 superagent_finalize_ticket 再调用 manage_subagents(kill)。`;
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
    rawWorkspacePath: string
  ) {
    const disallowedPaths = this.tickets.listTickets()
      .filter(other => other.id !== ticket.id && other.worktreePath && !other.worktreeCleaned)
      .map(other => other.worktreePath!);

    return verifyExternalGitWorkspace(
      ticket.workspaceRoot,
      rawWorkspacePath,
      ticket.baseCommitSha,
      { disallowedPaths }
    );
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
