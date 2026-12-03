import { recordValidationTree } from "../workflow/validation.js";
import { storedProfiles } from "../registry/store.js";
import { getFrozenFileDiff, getTicketFileDiff } from "../workspace/diff.js";
import { legacyGuidelines } from "../registry/defaults.js";
import { bindTicketOrigin, type HostOrigin } from "../orchestrator-guard/provenance.js";
import { enqueueCompletion, withdrawNotifications, selectWaitStrategy } from "../notification/outbox.js";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
  BaselineMode,
  CodexSpeed,
  DelegationEvent,
  DeliveryResult,
  FollowupRecord,
  GeminiSubagentState,
  GeminiWorkspaceMode,
  ReasoningEffort,
  RunStatus,
  SlotType,
  SuperAgentConfig,
  TicketEventRecord,
  TicketRecord,
  TicketRunRecord,
  TicketStatus,
  TokenUsage,
  WorkerEngine,
  WorkerOutcome,
  WorkerStructuredOutput,
} from "../shared/types.js";
import type { SuperAgentDatabase } from "../storage/db.js";
import { canonicalPath, ensureTicketWorktree, planTicketWorktree, TicketWorkspaceOccupiedError } from "../workspace/worktree.js";
import {
  getSlotUsage,
  reconcileOrphanRuns,
  resolveAvailableSlot,
  type SlotUsageSnapshot,
} from "./concurrency.js";
import { assertTransition, mapOutcomeToTicketStatus } from "./state-machine.js";

export class SlotUnavailableError extends Error {}

export const CODE_SUMMARY_LIMIT = 2000;
export const reportListColumns = `CASE WHEN deliverable_kind='report' THEN substr(latest_summary,1,320) END AS latestSummary,
  CASE WHEN deliverable_kind='report' THEN (SELECT run_id FROM ticket_runs WHERE ticket_id=tickets.id
    ORDER BY started_at DESC,rowid DESC LIMIT 1) END AS runId`;
export interface QueuedFollowupHead {
  ticketId: string;
  id: number;
  source: FollowupRecord["source"];
  count: number;
}

export interface DispatchUpdate {
  dispatchId: string;
  ticketId: string;
  title: string;
  engine: WorkerEngine;
  status: TicketStatus;
  runId: string | null;
}

export type RunOverview = Pick<TicketRunRecord,
  "runId" | "engine" | "status" | "slotType" | "outcome" | "startedAt" | "endedAt" | "errorMessage" | "verificationSummary">;

const ticketReadQuery = "SELECT * FROM tickets";

const ticketListOrder = `ORDER BY CASE status WHEN 'needs_input' THEN 0 WHEN 'failed' THEN 1
  WHEN 'review_required' THEN 2 WHEN 'ready' THEN 3 WHEN 'running' THEN 4 WHEN 'queued' THEN 5 ELSE 6 END,
  updated_at DESC, id DESC`;

function mapTicketRow(row: Record<string, unknown>): TicketRecord {
  return {
    id: String(row.id),
    title: String(row.title),
    mandate: String(row.mandate),
    deliverableKind: row.deliverable_kind === "report" ? "report" : "changes",
    sourceTicketId: row.source_ticket_id ? String(row.source_ticket_id) : null,
    dispatchId: row.dispatch_id ? String(row.dispatch_id) : null,
    originConversation: row.origin_conversation as string | null,
    activeDispatchId: row.last_dispatch_id ? String(row.last_dispatch_id) : null,
    executionConfirmed: Boolean(row.execution_confirmed),
    reportUri: row.report_uri ? String(row.report_uri) : null,
    profileId: String(row.profile_id),
    engine: row.engine as WorkerEngine,
    status: row.status as TicketStatus,
    workspaceRoot: String(row.workspace_root),
    baseCommitSha: String(row.base_commit_sha),
    baselineMode: row.baseline_mode as BaselineMode,
    baselineRef: row.baseline_ref as string | null,
    originHeadSha: row.origin_head_sha as string | null,
    dirtyFileCountAtCreation: row.dirty_file_count_at_creation as number | null,
    appliedCommitSha: row.applied_commit_sha as string | null,
    mergeBaseSha: row.merge_base_sha as string | null,
    mergeResultSha: row.merge_result_sha as string | null,
    cleanupError: row.cleanup_error as string | null,
    worktreePath: row.worktree_path ? String(row.worktree_path) : null,
    branchName: row.branch_name ? String(row.branch_name) : null,
    sandboxMode: row.sandbox_mode
      ? (String(row.sandbox_mode) as "workspace-write" | "read-only")
      : null,
    codexThreadId: row.codex_thread_id ? String(row.codex_thread_id) : null,
    codexThreadSpeed: row.codex_thread_speed as CodexSpeed,
    geminiSubagentId: row.gemini_subagent_id ? String(row.gemini_subagent_id) : null,
    geminiSubagentState: (row.gemini_subagent_state
      ? String(row.gemini_subagent_state)
      : "none") as GeminiSubagentState,
    geminiWorkspaceMode: row.gemini_workspace_mode
      ? (String(row.gemini_workspace_mode) as GeminiWorkspaceMode)
      : null,
    activeRunId: row.active_run_id ? String(row.active_run_id) : null,
    modelUsed: row.model_used ? String(row.model_used) : null,
    reasoningEffortUsed: row.reasoning_effort_used
      ? (String(row.reasoning_effort_used) as ReasoningEffort)
      : null,
    allowSubagents: Boolean(row.allow_subagents),
    requireReview: row.deliverable_kind !== "report" && Boolean(row.require_review),
    codingGuidelines: row.coding_guidelines as string | null,
    ...(row.deliverable_kind === "report" ? {} : { strictAntiDefensive: Boolean(row.coding_guidelines) }),
    latestSummary: row.latest_summary
      ? String(row.latest_summary).slice(0, CODE_SUMMARY_LIMIT)
      : null,
    pendingQuestion: row.pending_question ? String(row.pending_question) : null,
    lastError: row.last_error ? String(row.last_error) : null,
    approvedSnapshotHash: row.approved_snapshot_hash
      ? String(row.approved_snapshot_hash)
      : null,
    reviewNote: row.review_note ? String(row.review_note) : null,
    deliveredCommitSha: row.delivered_commit_sha
      ? String(row.delivered_commit_sha)
      : null,
    deliveryIsCurrent: Boolean(row.delivery_is_current),
    deliveredSnapshotHash: row.delivered_snapshot_hash as string | null,
    deliveredBranch: row.delivered_branch ? String(row.delivered_branch) : null,
    worktreeCleaned: Boolean(row.worktree_cleaned),
    delegations: JSON.parse(String(row.delegations_json ?? "[]")) as DelegationEvent[],
    tokenUsage: JSON.parse(
      String(
        row.token_usage_json ??
          '{"inputTokens":0,"cachedInputTokens":0,"outputTokens":0}'
      )
    ) as TokenUsage,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function mapRunRow(row: Record<string, unknown>): TicketRunRecord {
  return {
    dispatchId: row.dispatch_id ? String(row.dispatch_id) : null,
    waitStrategy: row.wait_strategy as TicketRunRecord["waitStrategy"],
    runId: String(row.run_id),
    ticketId: String(row.ticket_id),
    engine: row.engine as WorkerEngine,
    projectRoot: String(row.project_root),
    worktreePath: row.worktree_path ? String(row.worktree_path) : null,
    branchName: row.branch_name ? String(row.branch_name) : null,
    baseCommitSha: String(row.base_commit_sha),
    sandboxMode: row.sandbox_mode
      ? (String(row.sandbox_mode) as "workspace-write" | "read-only")
      : null,
    slotType: row.slot_type as SlotType,
    status: row.status as TicketRunRecord["status"],
    ownerPid: Number(row.owner_pid),
    workerPid: row.worker_pid === null || row.worker_pid === undefined ? null : Number(row.worker_pid),
    threadId: row.thread_id ? String(row.thread_id) : null,
    subagentConversationId: row.subagent_conversation_id
      ? String(row.subagent_conversation_id)
      : null,
    model: row.model ? String(row.model) : null,
    reasoningEffort: row.reasoning_effort
      ? (String(row.reasoning_effort) as ReasoningEffort)
      : null,
    allowSubagents: Boolean(row.allow_subagents),
    prompt: String(row.prompt),
    outcome: row.outcome ? (String(row.outcome) as TicketRunRecord["outcome"]) : null,
    summary: row.summary ? String(row.summary) : null,
    verificationSummary: row.verification_summary as string | null,
    question: row.question ? String(row.question) : null,
    errorMessage: row.error_message ? String(row.error_message) : null,
    logFilePath: row.log_file_path ? String(row.log_file_path) : null,
    startedAt: String(row.started_at),
    endedAt: row.ended_at ? String(row.ended_at) : null,
  };
}

function mapFollowupRow(row: Record<string, unknown>): FollowupRecord {
  return {
    waitStrategy: row.wait_strategy as FollowupRecord["waitStrategy"],
    id: Number(row.id),
    ticketId: String(row.ticket_id),
    prompt: String(row.prompt),
    source: row.source as FollowupRecord["source"],
    reasoningEffort: row.reasoning_effort
      ? (String(row.reasoning_effort) as ReasoningEffort)
      : null,
    allowSubagents:
      row.allow_subagents === null || row.allow_subagents === undefined
        ? null
        : Boolean(row.allow_subagents),
    model: row.model ? String(row.model) : null,
    status: row.status as FollowupRecord["status"],
    runId: row.run_id as string | null,
    deliveryError: row.delivery_error as string | null,
    updatedAt: String(row.updated_at),
    createdAt: String(row.created_at),
  };
}

export interface CreateTicketInput {
  baselineMode?: BaselineMode;
  baselineRef?: string | null;
  originHeadSha?: string | null;
  dirtyFileCountAtCreation?: number;
  deliverableKind?: "report" | "changes";
  dispatchId?: string;
  dispatchItem?: string;
  sourceTicketId?: string;
  title: string;
  mandate: string;
  profileId: string;
  engine: WorkerEngine;
  workspaceRoot: string;
  baseCommitSha: string;
  worktreePath: string | null;
  branchName: string | null;
  model: string | null;
  reasoningEffort: ReasoningEffort | null;
  allowSubagents: boolean;
  requireReview: boolean;
  strictAntiDefensive?: boolean;
  codingGuidelines?: string;
  geminiWorkspaceMode?: GeminiWorkspaceMode | null;
}

export interface BeginRunInput {
  initial?: boolean;
  dispatchId?: string;
  ticketId: string;
  prompt: string;
  isHumanFollowup: boolean;
  config: SuperAgentConfig;
  sandboxMode: "workspace-write" | "read-only" | null;
  codexSpeedNote?: string;
  model: string | null;
  reasoningEffort: ReasoningEffort | null;
  allowSubagents: boolean;
  subagentConversationId?: string | null;
  logFilePath: string | null;
  consumeFollowupId?: number;
}

export class TicketService {
  private lastOrphanCheck = -Infinity;

  constructor(private readonly storage: SuperAgentDatabase, private readonly requireReportOrigin = true) {}

  public reconcileOrphans() {
    const result = reconcileOrphanRuns(this.storage);
    this.lastOrphanCheck = Date.now();
    return result;
  }

  public reconcileOrphansIfNeeded({ force = false } = {}) {
    if (force || Date.now() - this.lastOrphanCheck >= 5_000) return this.reconcileOrphans();
  }

  // A separate SQLite file gives this checkout an OS-owned lock. Killing a host
  // releases the lock immediately, even if its old PID is later reused.
  private lockCreation(ticketId: string) {
    const key = "creating:" + ticketId;
    if (!this.storage.db.prepare("SELECT 1 FROM kv_settings WHERE key=?").get(key)) return undefined;
    const file = path.join(this.storage.dataDir, ticketId + ".init.lock");
    const lock = new DatabaseSync(file);
    try {
      lock.exec("BEGIN EXCLUSIVE");
    } catch (error) {
      lock.close();
      if ((error as { errcode?: number }).errcode === 5) return null; // SQLITE_BUSY
      throw error;
    }
    return { lock, file, key };
  }

  private releaseCreation(claim: { lock: DatabaseSync; file: string; key: string }, complete: boolean) {
    claim.lock.close();
    fs.rmSync(claim.file, { force: true });
    if (complete) this.storage.db.prepare("DELETE FROM kv_settings WHERE key=?").run(claim.key);
  }

  public finishTicketCreation(ticketId: string): boolean {
    if (!this.storage.db.prepare("SELECT 1 FROM kv_settings WHERE key=?").get("creating:" + ticketId)) return true;
    // Acquiring and retiring the per-ticket file under a short database transaction
    // prevents an opener racing unlink. Git holds only the per-ticket lock.
    const claim = this.storage.withTransaction(() => this.lockCreation(ticketId));
    if (!claim) return claim === undefined;
    let complete = false;
    try {
      let ticket = this.getTicketOrThrow(ticketId);
      const checkout = () => ensureTicketWorktree(ticket.workspaceRoot, ticket.id, ticket.worktreePath!,
        ticket.branchName, ticket.baseCommitSha, ticket.baselineMode === "working_tree");
      try { checkout(); }
      catch (error) {
        if (!(error instanceof TicketWorkspaceOccupiedError)) throw error;
        const plan = planTicketWorktree(ticket.workspaceRoot, ticket.id, ticket.deliverableKind === "report");
        ticket = this.storage.withTransaction(() => {
          this.appendEvent(ticketId, null, "warn", "creation_workspace_retained",
            `保留原工作副本 ${ticket.worktreePath}（${error.message}），继续在 ${plan.worktreePath} 建单。`);
          return this.setTicketWorktree(ticketId, plan.worktreePath, plan.branchName);
        });
        checkout();
      }
      complete = true;
      return true;
    } finally {
      try { this.storage.withTransaction(() => this.releaseCreation(claim, complete)); }
      finally { if (claim.lock.isOpen) claim.lock.close(); }
    }
  }

  public getTicketForDispatch(ticketId: string): TicketRecord {
    if (!this.finishTicketCreation(ticketId)) throw new Error(`工单 ${ticketId} 的工作副本正在初始化。`);
    const ticket = this.getTicketOrThrow(ticketId);
    if (this.requireReportOrigin && ticket.deliverableKind === "report" && !this.storage.db.prepare(
      "SELECT artifact_directory FROM tickets WHERE id = ?"
    ).get(ticket.id)?.artifact_directory) {
      throw new Error("报告工单缺少可信宿主 artifact_directory，请检查 Antigravity PreToolUse Hook 后重新派发。");
    }
    if (ticket.status !== "running") return ticket;
    // Both engines decide whether to queue a follow-up before they call beginRun.
    this.reconcileOrphansIfNeeded({ force: true });
    return this.getTicketOrThrow(ticketId);
  }

  public getSlotUsage(config: SuperAgentConfig): SlotUsageSnapshot {
    return getSlotUsage(this.storage, config);
  }

  public reserveTicketId(): string {
    const seq = this.storage.db.prepare(`UPDATE kv_settings SET value_json=CAST(value_json AS INTEGER)+1, updated_at=CURRENT_TIMESTAMP
      WHERE key='ticket_seq' RETURNING value_json`).get()!;
    return "T-" + String(seq.value_json).padStart(3, "0");
  }

  public findDispatchItem(dispatchId: string, item: string): TicketRecord | null {
    const row = this.storage.db.prepare(`${ticketReadQuery} WHERE dispatch_id = ? AND dispatch_item = ?`)
      .get(dispatchId, item);
    return row ? mapTicketRow(row) : null;
  }

  public dispatchReceipt(ticketId: string, dispatchId: string) {
    const run = this.storage.db.prepare("SELECT run_id, status, wait_strategy FROM ticket_runs WHERE ticket_id = ? AND dispatch_id = ?")
      .get(ticketId, dispatchId);
    if (run) return { ticketId, waitStrategy: run.wait_strategy, runId: run.run_id, status: run.status, mode: "existing_run" };
    const queued = this.storage.db.prepare("SELECT id, status, wait_strategy FROM ticket_followups WHERE ticket_id = ? AND dispatch_id = ?")
      .get(ticketId, dispatchId);
    return queued ? { ticketId, waitStrategy: queued.wait_strategy, followupId: queued.id, status: queued.status, mode: "existing_followup" } : null;
  }

  public firstRunReceipt(ticketId: string) {
    return this.storage.db.prepare(`SELECT run_id AS runId, status, wait_strategy AS waitStrategy,
      error_message AS error, worker_pid AS workerPid FROM ticket_runs WHERE ticket_id=? ORDER BY rowid LIMIT 1`)
      .get(ticketId) as { runId: string; status: RunStatus; waitStrategy: TicketRunRecord["waitStrategy"];
        error: string | null; workerPid: number | null } | undefined;
  }

  public createTicket(input: CreateTicketInput, origin?: HostOrigin | null, reservedId?: string): TicketRecord {
    const now = new Date().toISOString();
    const save = () => {
      let guidelines = input.codingGuidelines;
      if (input.deliverableKind !== "report" && guidelines === undefined) {
        guidelines = input.strictAntiDefensive === undefined
          ? storedProfiles(this.storage).find(p => p.id === input.profileId)?.codingGuidelines
          : legacyGuidelines(input.strictAntiDefensive);
        guidelines ??= legacyGuidelines(input.engine === "codex_cli");
      }
      const id = reservedId ?? this.reserveTicketId();
      this.storage.db
        .prepare(
          `INSERT INTO tickets (
            id, title, mandate, profile_id, engine, status,
            workspace_root, base_commit_sha, worktree_path, branch_name,
            baseline_mode, baseline_ref, origin_head_sha, dirty_file_count_at_creation,
            gemini_workspace_mode,
            model_used, reasoning_effort_used, allow_subagents, require_review,
            coding_guidelines, created_at, updated_at, deliverable_kind, source_ticket_id, dispatch_id, dispatch_item
          ) VALUES (?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          id,
          input.title.trim(),
          input.mandate.trim(),
          input.profileId,
          input.engine,
          input.workspaceRoot,
          input.baseCommitSha,
          input.worktreePath,
          input.branchName,
          input.baselineMode ?? "head",
          input.baselineRef ?? null,
          input.originHeadSha === undefined ? input.baseCommitSha : input.originHeadSha,
          input.dirtyFileCountAtCreation ?? null,
          input.geminiWorkspaceMode ?? null,
          input.model,
          input.reasoningEffort,
          input.allowSubagents ? 1 : 0,
          input.deliverableKind !== "report" && input.requireReview ? 1 : 0,
          input.deliverableKind === "report" ? null : guidelines!,
          now,
          now,
          input.deliverableKind ?? "changes", input.sourceTicketId ?? null,
          input.dispatchId ?? null, input.dispatchItem ?? input.title.trim()
        );

      if (origin) bindTicketOrigin(this.storage.db, id, origin);
      const headLabel = input.originHeadSha === null
        ? "无（尚无首次提交）"
        : (input.originHeadSha ?? input.baseCommitSha).slice(0, 8);
      this.insertEvent(
        id,
        null,
        "info",
        "ticket_created",
        `已创建工单 ${id}（引擎=${input.engine}, 建单时 HEAD=${headLabel}）`,
        now
      );

      return this.getTicketOrThrow(id);
    };
    return this.storage.db.isTransaction ? save() : this.storage.withTransaction(save);
  }

  public setTicketWorktree(
    ticketId: string,
    worktreePath: string,
    branchName: string | null,
    baseCommitSha?: string,
    baselineMode?: BaselineMode
  ): TicketRecord {
    const now = new Date().toISOString();
    const save = () => {
      const current = this.getTicketOrThrow(ticketId);
      this.storage.db
        .prepare(
          `UPDATE tickets
           SET worktree_path = ?, branch_name = ?, base_commit_sha = ?, baseline_mode = ?, worktree_cleaned = 0, updated_at = ?
           WHERE id = ?`
        )
        .run(
          worktreePath,
          branchName,
          baseCommitSha ?? current.baseCommitSha,
          baselineMode ?? current.baselineMode,
          now,
          ticketId
        );
      if (current.activeRunId) {
        this.storage.db
          .prepare(
            `UPDATE ticket_runs
             SET worktree_path = ?, branch_name = ?
             WHERE run_id = ?`
          )
          .run(worktreePath, branchName, current.activeRunId);
      }
      return this.getTicketOrThrow(ticketId);
    };
    return this.storage.db.isTransaction ? save() : this.storage.withTransaction(save);
  }

  public getTicket(ticketId: string): TicketRecord | null {
    const row = this.storage.db
      .prepare(`${ticketReadQuery} WHERE id = ?`)
      .get(ticketId) as Record<string, unknown> | undefined;
    return row ? mapTicketRow(row) : null;
  }

  public getTicketOrThrow(ticketId: string): TicketRecord {
    const found = this.getTicket(ticketId);
    if (!found) {
      throw new Error(`未找到工单: ${ticketId}`);
    }
    return found;
  }

  public fileDiff(args: { ticketId: string; filePath: string; offsetLines?: number; limitLines?: number; offsetChars?: number }, defaultLines: number) {
    const ticket = this.getTicketOrThrow(args.ticketId);
    if (ticket.deliveryIsCurrent && ticket.deliveredCommitSha && ticket.deliveredSnapshotHash) {
      return getFrozenFileDiff(ticket.id, ticket.workspaceRoot, ticket.baseCommitSha, ticket.deliveredCommitSha, ticket.deliveredSnapshotHash,
        args.filePath, args.offsetLines, args.limitLines ?? defaultLines, args.offsetChars);
    }
    if (!ticket.worktreePath || ticket.worktreeCleaned) throw new Error(`工单 ${ticket.id} 的工作区不可访问或已清理。`);
    return getTicketFileDiff(ticket.id, ticket.worktreePath, ticket.baseCommitSha, args.filePath,
      args.offsetLines ?? 0, args.limitLines ?? defaultLines, args.offsetChars ?? 0);
  }

  public listTickets(limit = -1, offset = 0): Omit<TicketRecord, "codingGuidelines">[] {
    const rows = this.storage.db.prepare(`${ticketReadQuery} ${ticketListOrder} LIMIT ? OFFSET ?`).all(limit, offset);
    return rows.map(row => {
      const { codingGuidelines, ...ticket } = mapTicketRow(row);
      return ticket;
    });
  }

  public listDispatchTickets(workspaceRoot: string | undefined, includeArchived: boolean, limit: number, offset: number, conversationId?: string) {
    return this.storage.withTransaction(() => {
      const db = this.storage.db;
      let scope = "1";
      const params: string[] = [];
      if (workspaceRoot) {
        const target = canonicalPath(workspaceRoot);
        const roots = db.prepare("SELECT DISTINCT workspace_root FROM tickets").all();
        const matches = roots.map(row => String(row.workspace_root)).filter(root => canonicalPath(root) === target);
        scope = "workspace_root IN (SELECT value FROM json_each(?))";
        params.push(JSON.stringify(matches));
      }
      if (conversationId !== undefined) { scope += " AND origin_conversation=?"; params.push(conversationId); }
      const archived = db.prepare(`SELECT COUNT(*) AS count FROM tickets WHERE ${scope} AND status = 'archived'`).get(...params)!;
      const tickets = db.prepare(`
        SELECT id, substr(title, 1, 160) AS title, status, engine, profile_id AS profileId,
               deliverable_kind AS deliverableKind, active_run_id AS activeRunId, ${reportListColumns}
        FROM tickets WHERE ${scope} ${includeArchived ? "" : "AND status != 'archived'"}
        ${ticketListOrder} LIMIT ? OFFSET ?
      `).all(...params, limit, offset);
      return { tickets, archivedCount: Number(archived.count) };
    }, "DEFERRED");
  }

  public hasOpenGeminiTicket(): boolean {
    return Boolean(this.storage.db.prepare(
      "SELECT 1 FROM tickets WHERE engine = 'gemini_subagent' AND status NOT IN ('archived', 'stopped') LIMIT 1"
    ).get());
  }

  public listRuns(ticketId?: string, limit = 30): TicketRunRecord[] {
    if (ticketId) {
      const rows = this.storage.db
        .prepare(
          "SELECT * FROM ticket_runs WHERE ticket_id = ? ORDER BY started_at DESC, rowid DESC LIMIT ?"
        )
        .all(ticketId, limit) as Array<Record<string, unknown>>;
      return rows.map(mapRunRow);
    }
    const rows = this.storage.db
      .prepare("SELECT * FROM ticket_runs ORDER BY started_at DESC, rowid DESC LIMIT ?")
      .all(limit) as Array<Record<string, unknown>>;
    return rows.map(mapRunRow);
  }

  public listRunOverviews(ticketId: string, limit: number): RunOverview[] {
    return this.storage.db.prepare(`
      SELECT run_id AS runId, engine, status, slot_type AS slotType, outcome,
             started_at AS startedAt, ended_at AS endedAt, error_message AS errorMessage,
             verification_summary AS verificationSummary
      FROM ticket_runs WHERE ticket_id = ? ORDER BY started_at DESC, rowid DESC LIMIT ?
    `).all(ticketId, limit) as unknown as RunOverview[];
  }

  public runConclusion(runId: string, summaryLimit: number) {
    return this.storage.db.prepare(`SELECT run_id AS runId, status, outcome, substr(summary,1,?) AS summary,
      verification_summary AS verificationSummary, question, error_message AS errorMessage FROM ticket_runs WHERE run_id=?`)
      .get(summaryLimit, runId) as Pick<TicketRunRecord, "runId" | "status" | "outcome" | "summary" |
        "verificationSummary" | "question" | "errorMessage"> | undefined;
  }

  public getRun(runId: string): TicketRunRecord | null {
    const row = this.storage.db
      .prepare("SELECT * FROM ticket_runs WHERE run_id = ?")
      .get(runId) as Record<string, unknown> | undefined;
    return row ? mapRunRow(row) : null;
  }

  public listEvents(ticketId: string, limit = 80, omitSummaryEvents = false): TicketEventRecord[] {
    const rows = this.storage.db
      .prepare(
        `SELECT id, ticket_id, run_id, level, kind, message, created_at
         FROM ticket_events
         WHERE ticket_id = ?
         ${omitSummaryEvents ? "AND kind NOT IN ('agent_message', 'run_completed')" : ""}
         ORDER BY id DESC
         LIMIT ?`
      )
      .all(ticketId, limit) as Array<Record<string, unknown>>;
    return rows.reverse().map((r) => ({
      id: Number(r.id),
      ticketId: String(r.ticket_id),
      runId: r.run_id ? String(r.run_id) : null,
      level: r.level as TicketEventRecord["level"],
      kind: String(r.kind),
      message: String(r.message),
      createdAt: String(r.created_at),
    }));
  }

  public latestEventId(ticketId: string, runId?: string | null): number {
    const row = this.storage.db.prepare("SELECT MAX(id) AS id FROM ticket_events WHERE ticket_id = ? AND (? IS NULL OR run_id=?)").get(ticketId, runId ?? null, runId ?? null);
    return Number(row?.id ?? 0);
  }

  public listEventsAfter(
    ticketId: string,
    afterEventId: number,
    limit = 15,
    runId?: string
  ): TicketEventRecord[] {
    const rows = this.storage.db
      .prepare(
        `SELECT id, ticket_id, run_id, level, kind, message, created_at
         FROM ticket_events
         WHERE ticket_id = ? AND id > ? ${runId ? "AND run_id = ?" : ""}
         ORDER BY id DESC
         LIMIT ?`
      )
      .all(ticketId, afterEventId, ...(runId ? [runId] : []), limit) as Array<Record<string, unknown>>;
    return rows.reverse().map((r) => ({
      id: Number(r.id),
      ticketId: String(r.ticket_id),
      runId: r.run_id ? String(r.run_id) : null,
      level: r.level as TicketEventRecord["level"],
      kind: String(r.kind),
      message: String(r.message),
      createdAt: String(r.created_at),
    }));
  }

  public appendEvent(
    ticketId: string,
    runId: string | null,
    level: TicketEventRecord["level"],
    kind: string,
    message: string
  ): void {
    const now = new Date().toISOString();
    this.insertEvent(ticketId, runId, level, kind, message, now);
  }

  public recordCommand(ticketId: string, runId: string, command: string, exitCode: number | null, output = "") {
    this.storage.withTransaction(() => {
      const id = this.insertEvent(ticketId, runId, exitCode === 0 ? "info" : "warn", "command_execution",
        `${command.slice(0, 240)} · exit=${exitCode ?? "unknown"}`, new Date().toISOString());
      const excerpt = output.length <= 4096 ? output : output.slice(0, 1024) + "\n…\n" + output.slice(-3072);
      this.storage.db.prepare("INSERT INTO command_evidence(event_id,run_id,command,exit_code,output_excerpt) VALUES(?,?,?,?,?)")
        .run(id, runId, command, exitCode, excerpt);
      if (exitCode===0) {
        try { recordValidationTree(this.storage,ticketId,runId,id,command); }
        catch(error) { this.insertEvent(ticketId,runId,"warn","verification_snapshot_failed",String(error),new Date().toISOString()); }
      }
    });
  }

  private insertEvent(
    ticketId: string,
    runId: string | null,
    level: TicketEventRecord["level"],
    kind: string,
    message: string,
    createdAt: string
  ) {
    return this.storage.db
      .prepare(
        `INSERT INTO ticket_events (ticket_id, run_id, level, kind, message, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run(ticketId, runId, level, kind, message.slice(0, 4000), createdAt).lastInsertRowid;
  }

  /**
   * Transactionally claims a concurrency slot and enforces single-active-run per ticket.
   */
  public beginRun(input: BeginRunInput): {
    run: TicketRunRecord;
    ticket: TicketRecord;
  } {
    this.reconcileOrphansIfNeeded({ force: true });
    const now = new Date().toISOString();
    return this.storage.withTransaction(() => {
      const ticket = this.getTicketOrThrow(input.ticketId);
      const activeRun = this.storage.db
        .prepare(
          "SELECT run_id FROM ticket_runs WHERE ticket_id = ? AND status = 'running' LIMIT 1"
        )
        .get(input.ticketId) as { run_id: string } | undefined;

      if (activeRun || ticket.status === "running") {
        throw new Error(
          `工单 ${input.ticketId} 已有活跃轮次 (${activeRun?.run_id ?? ticket.activeRunId})，禁止并发启动；请使用追问队列排队等待本轮结束。`
        );
      }

      if (ticket.reportUri) throw new Error("报告已交付，请建立关联工单。");
      if (input.initial && ticket.status !== "queued") throw new Error("工单已离开初始排队状态。");
      const queuedRequest = input.consumeFollowupId === undefined ? null : this.storage.db.prepare(
        "SELECT dispatch_id, wait_strategy FROM ticket_followups WHERE id = ? AND ticket_id = ?"
      ).get(input.consumeFollowupId, ticket.id);
      const dispatchId = queuedRequest?.dispatch_id ? String(queuedRequest.dispatch_id) : input.dispatchId ?? null;
      if (dispatchId && input.consumeFollowupId === undefined && this.dispatchReceipt(ticket.id, dispatchId)) {
        throw new Error("该请求已受理，请读取原执行回执。");
      }

      assertTransition(ticket.status, "running");

      // Only existing tickets that already ran at least once are eligible for the +1 human follow-up slot.
      // Brand-new tickets MUST use normal slots even if source="human".
      const priorRunRow = this.storage.db
        .prepare("SELECT COUNT(*) as cnt FROM ticket_runs WHERE ticket_id = ?")
        .get(ticket.id) as { cnt: number };
      const hasPriorRun = Number(priorRunRow?.cnt ?? 0) > 0;
      if (input.initial && hasPriorRun) throw new Error("工单已有首轮，请查询原轮次。");
      const eligibleForFollowupReserve = input.isHumanFollowup && hasPriorRun;

      const usage = getSlotUsage(this.storage, input.config);
      const slotType = resolveAvailableSlot(usage, eligibleForFollowupReserve);
      if (!slotType) {
        throw new SlotUnavailableError(
          `并发槽位已满（普通槽 ${usage.normalActive}/${usage.normalLimit}，人工响应槽 ${usage.followupActive}/${usage.followupLimit}），请等待在途工单完成或停止后再派发。`
        );
      }

      // Atomically claim the queued follow-up with CAS (changes === 1) before creating a Run,
      // preventing duplicate execution across windows or repeated calls.
      const runId = `run_${Date.now()}_${crypto.randomBytes(4).toString("hex")}`;
      if (input.consumeFollowupId !== undefined) {
        const consumeRes = this.storage.db
          .prepare(
            `UPDATE ticket_followups
             SET status = 'claimed', run_id = ?, updated_at = ?
             WHERE id = ? AND ticket_id = ? AND status = 'queued'`
          )
          .run(runId, now, input.consumeFollowupId, ticket.id);
        if (Number(consumeRes.changes) !== 1) {
          throw new Error(
            `队列追问 #${input.consumeFollowupId} 已被其他进程消费或取消，拒绝重复执行。`
          );
        }
      }

      const subagentConversationId =
        input.subagentConversationId !== undefined
          ? input.subagentConversationId
          : ticket.geminiSubagentState === "idle"
            ? ticket.geminiSubagentId
            : null;
      const freshReportWorkspace = ticket.engine === "gemini_subagent" &&
        ticket.deliverableKind === "report" && !subagentConversationId;
      const worktreePath = freshReportWorkspace ? null : ticket.worktreePath;
      const branchName = freshReportWorkspace ? null : ticket.branchName;
      this.storage.db
        .prepare(
          `INSERT INTO ticket_runs (
            run_id, ticket_id, engine, project_root, worktree_path, branch_name,
            base_commit_sha, sandbox_mode, slot_type, status, owner_pid, thread_id,
            subagent_conversation_id, model, reasoning_effort, allow_subagents,
            prompt, log_file_path, started_at, dispatch_id, wait_strategy
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'running', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          runId,
          ticket.id,
          ticket.engine,
          ticket.workspaceRoot,
          worktreePath,
          branchName,
          ticket.baseCommitSha,
          input.sandboxMode,
          slotType,
          process.pid,
          ticket.codexThreadId,
          subagentConversationId,
          input.model,
          input.reasoningEffort,
          input.allowSubagents ? 1 : 0,
          input.prompt,
          input.logFilePath,
          now,
          dispatchId,
          queuedRequest?.wait_strategy ?? selectWaitStrategy(this.storage, ticket)
        );

      withdrawNotifications(this.storage, ticket.id);
      // Starting a new execution invalidates any prior approved snapshot.
      const nextGeminiState: GeminiSubagentState =
        ticket.engine === "gemini_subagent" ? "running" : ticket.geminiSubagentState;
      this.storage.db
        .prepare(
          `UPDATE tickets
           SET status = 'running', delivery_is_current = 0, execution_confirmed = 0, last_dispatch_id = ?,
               active_run_id = ?, worktree_path = ?, branch_name = ?,
               sandbox_mode = COALESCE(sandbox_mode, ?),
               gemini_subagent_id = CASE WHEN engine = 'gemini_subagent' THEN ? ELSE gemini_subagent_id END,
               gemini_subagent_state = ?,
               model_used = ?,
               reasoning_effort_used = ?,
               allow_subagents = ?,
               pending_question = NULL,
               last_error = NULL,
               approved_snapshot_hash = NULL,
               updated_at = ?
           WHERE id = ?`
        )
        .run(
          dispatchId,
          runId,
          worktreePath,
          branchName,
          input.sandboxMode,
          subagentConversationId,
          nextGeminiState,
          input.model,
          input.reasoningEffort,
          input.allowSubagents ? 1 : 0,
          now,
          ticket.id
        );

      this.insertEvent(
        ticket.id,
        runId,
        "info",
        "run_started",
        ticket.engine === "gemini_subagent"
          ? `启动 Gemini 子代理轮次 ${runId}（槽位=${slotType}, 模式=${ticket.geminiWorkspaceMode ?? "share"}）`
          : `启动执行轮次 ${runId}（槽位=${slotType}, 沙箱=${input.sandboxMode ?? "default"}, 推理=${input.reasoningEffort ?? "default"}, 委派=${input.allowSubagents ? "开" : "关"}）${input.codexSpeedNote ? " " + input.codexSpeedNote : ""}`,
        now
      );

      return {
        run: this.getRun(runId)!,
        ticket: this.getTicketOrThrow(ticket.id),
      };
    });
  }

  private confirmFollowupDelivery(runId: string, now: string): void {
    this.storage.db.prepare("UPDATE ticket_followups SET status = 'delivered', updated_at = ? WHERE run_id = ? AND status = 'claimed'")
      .run(now, runId);
  }

  public attachWorkerPid(runId: string, workerPid: number): void {
    this.storage.withTransaction(() => {
      this.storage.db.prepare("UPDATE ticket_runs SET worker_pid = ? WHERE run_id = ?").run(workerPid, runId);
      this.confirmFollowupDelivery(runId, new Date().toISOString());
      this.storage.db.prepare("UPDATE tickets SET execution_confirmed = 1 WHERE active_run_id = ?").run(runId);
    });
  }

  public attachCodexThreadId(
    ticketId: string,
    runId: string,
    threadId: string,
    speed: CodexSpeed
  ): void {
    const now = new Date().toISOString();
    this.storage.withTransaction(() => {
      const ticket = this.getTicketOrThrow(ticketId);
      const run = this.getRun(runId);
      if (!run || run.ticketId !== ticketId || run.status !== "running") {
        return;
      }
      this.storage.db
        .prepare("UPDATE ticket_runs SET thread_id = ? WHERE run_id = ?")
        .run(threadId, runId);
      if (ticket.activeRunId === runId || !ticket.codexThreadId) {
        this.storage.db
          .prepare(
            "UPDATE tickets SET codex_thread_id = ?, codex_thread_speed = ?, updated_at = ? WHERE id = ?"
          )
          .run(threadId, speed, now, ticketId);
      }
      this.insertEvent(
        ticketId,
        runId,
        "info",
        "thread_attached",
        `已绑定 Codex thread_id: ${threadId}`,
        now
      );
    });
  }

  public attachGeminiSubagent(
    ticketId: string,
    runId: string,
    subagentConversationId: string,
    confirmed = true
  ): TicketRecord {
    const now = new Date().toISOString();
    const cleaned = subagentConversationId.trim();
    if (!cleaned) {
      throw new Error("subagentConversationId 不能为空");
    }
    return this.storage.withTransaction(() => {
      const ticket = this.getTicketOrThrow(ticketId);
      const run = this.getRun(runId);
      if (!run || run.ticketId !== ticketId || run.status !== "running" || ticket.activeRunId !== runId) {
        throw new Error(`未找到工单 ${ticketId} 的运行记录 ${runId}`);
      }
      if (cleaned === ticket.originConversation || (run.subagentConversationId && run.subagentConversationId !== cleaned) ||
          this.storage.db.prepare("SELECT 1 FROM ticket_runs WHERE subagent_conversation_id=? AND run_id!=?").get(cleaned, runId)) {
        throw new Error("原生执行者必须使用本轮独立的子代理会话。");
      }
      if (run.subagentConversationId === cleaned && (!confirmed || ticket.executionConfirmed)) return ticket;
      this.storage.db
        .prepare(
          "UPDATE ticket_runs SET subagent_conversation_id = ? WHERE run_id = ?"
        )
        .run(cleaned, runId);
      if (confirmed) this.confirmFollowupDelivery(runId, now);
      if (ticket.activeRunId === runId || !ticket.geminiSubagentId) {
        this.storage.db
          .prepare(
            `UPDATE tickets
             SET execution_confirmed = CASE WHEN active_run_id = ? AND ? THEN 1 ELSE execution_confirmed END,
                 gemini_subagent_id = ?,
                 gemini_subagent_state = CASE WHEN status = 'running' THEN 'running' ELSE gemini_subagent_state END,
                 updated_at = ?
             WHERE id = ?`
          )
          .run(runId, Number(confirmed), cleaned, now, ticketId);
      }
      this.insertEvent(
        ticketId,
        runId,
        "info",
        "subagent_attached",
        `已绑定 Gemini 子代理会话: ${cleaned}`,
        now
      );
      return this.getTicketOrThrow(ticketId);
    });
  }

  public recordDelegation(
    ticketId: string,
    runId: string,
    event: DelegationEvent
  ): void {
    const now = new Date().toISOString();
    this.storage.withTransaction(() => {
      const ticket = this.getTicketOrThrow(ticketId);
      const next = [...ticket.delegations, event].slice(-50);
      this.storage.db
        .prepare(
          "UPDATE tickets SET delegations_json = ?, updated_at = ? WHERE id = ?"
        )
        .run(JSON.stringify(next), now, ticketId);
      this.insertEvent(
        ticketId,
        runId,
        "info",
        "subagent_delegation",
        `实际子代理委派 (${event.toolOrType}): ${event.summary}`,
        now
      );
    });
  }

  public completeRunWithStructuredOutput(
    ticketId: string,
    runId: string,
    output: WorkerStructuredOutput,
    usage?: Partial<TokenUsage>,
    options?: { geminiSubagentState?: GeminiSubagentState }
  ): TicketRecord {
    const now = new Date().toISOString();
    return this.storage.withTransaction(() => {
      const ticket = this.getTicketOrThrow(ticketId);
      const run = this.getRun(runId);
      // Guard against stale exit callbacks from a run already stopped/superseded by another window.
      if (!run || run.status !== "running" || ticket.activeRunId !== runId) {
        return ticket;
      }

      const nextStatus = mapOutcomeToTicketStatus(
        output.outcome,
        ticket.requireReview && ticket.deliverableKind !== "report"
      );

      const mergedUsage: TokenUsage = {
        inputTokens: ticket.tokenUsage.inputTokens + (usage?.inputTokens ?? 0),
        cachedInputTokens:
          ticket.tokenUsage.cachedInputTokens + (usage?.cachedInputTokens ?? 0),
        outputTokens: ticket.tokenUsage.outputTokens + (usage?.outputTokens ?? 0),
      };

      const questionText =
        output.outcome === "out_of_scope"
          ? `[超出原授权范围] ${output.question ?? output.summary}`
          : output.outcome === "blocked"
            ? `[受阻] ${output.question ?? output.summary}`
            : output.question;

      const nextGeminiState: GeminiSubagentState =
        ticket.engine === "gemini_subagent"
          ? (options?.geminiSubagentState ?? (ticket.geminiSubagentId ? "idle" : "none"))
          : ticket.geminiSubagentState;

      this.storage.db
        .prepare(
          `UPDATE ticket_runs
           SET status = 'completed', outcome = ?, summary = ?, verification_summary = ?, question = ?, ended_at = ?
           WHERE run_id = ? AND status = 'running'`
        )
        .run(output.outcome, output.summary, output.verification_summary?.trim() || null, questionText ?? null, now, runId);

      this.storage.db
        .prepare(
          `UPDATE tickets
           SET status = ?,
               active_run_id = NULL,
               gemini_subagent_state = ?,
               latest_summary = ?,
               pending_question = ?,
               last_error = NULL,
               token_usage_json = ?,
               updated_at = ?
           WHERE id = ? AND active_run_id = ?`
        )
        .run(
          nextStatus,
          nextGeminiState,
          output.summary.slice(0, ticket.deliverableKind === "report" ? 320 : CODE_SUMMARY_LIMIT),
          nextStatus === "needs_input" ? questionText ?? output.summary : null,
          JSON.stringify(mergedUsage),
          now,
          ticketId,
          runId
        );

      this.confirmFollowupDelivery(runId, now);
      enqueueCompletion(this.storage, runId, nextStatus, now);
      const compactPreview = output.summary.replace(/\s+/g, " ").trim().slice(0, 240);
      this.insertEvent(
        ticketId,
        runId,
        "info",
        "run_completed",
        `轮次完成: outcome=${output.outcome} -> status=${nextStatus} | ${compactPreview}`,
        now
      );

      return this.getTicketOrThrow(ticketId);
    });
  }

  public failRun(
    ticketId: string,
    runId: string,
    errorMessage: string,
    usage?: Partial<TokenUsage>,
    options?: { geminiSubagentKilled?: boolean }
  ): TicketRecord {
    const now = new Date().toISOString();
    return this.storage.withTransaction(() => {
      const ticket = this.getTicketOrThrow(ticketId);
      const run = this.getRun(runId);
      // Guard against stale exit callbacks from a run already stopped/superseded by another window.
      if (!run || run.status !== "running" || ticket.activeRunId !== runId) {
        return ticket;
      }

      const mergedUsage: TokenUsage = {
        inputTokens: ticket.tokenUsage.inputTokens + (usage?.inputTokens ?? 0),
        cachedInputTokens:
          ticket.tokenUsage.cachedInputTokens + (usage?.cachedInputTokens ?? 0),
        outputTokens: ticket.tokenUsage.outputTokens + (usage?.outputTokens ?? 0),
      };

      const nextGeminiState: GeminiSubagentState =
        ticket.engine === "gemini_subagent"
          ? options?.geminiSubagentKilled
            ? "killed"
            : ticket.geminiSubagentId
              ? "idle"
              : "none"
          : ticket.geminiSubagentState;

      this.storage.db
        .prepare(
          `UPDATE ticket_runs
           SET status = 'failed', error_message = ?, ended_at = ?
           WHERE run_id = ? AND status = 'running'`
        )
        .run(errorMessage, now, runId);

      this.storage.db
        .prepare(
          `UPDATE tickets
           SET status = 'failed',
               active_run_id = NULL,
               gemini_subagent_state = ?,
               last_error = ?,
               token_usage_json = ?,
               updated_at = ?
           WHERE id = ? AND active_run_id = ?`
        )
        .run(nextGeminiState, errorMessage, JSON.stringify(mergedUsage), now, ticketId, runId);

      this.storage.db.prepare(`UPDATE ticket_followups SET status = 'failed_delivery', delivery_error = ?, updated_at = ?
        WHERE run_id = ? AND status = 'claimed'`).run(errorMessage, now, runId);
      enqueueCompletion(this.storage, runId, "failed", now);
      this.insertEvent(ticketId, runId, "error", "run_failed", errorMessage, now);
      return this.getTicketOrThrow(ticketId);
    });
  }

  public stopTicket(
    ticketId: string,
    reason = "人工停止工单",
    options?: { markGeminiKilled?: boolean; expectedStatus?: "queued"; expectedRunId?: string | null }
  ): TicketRecord {
    const now = new Date().toISOString();
    return this.storage.withTransaction(() => {
      const ticket = this.getTicketOrThrow(ticketId);
      if (ticket.status === "stopped") {
        withdrawNotifications(this.storage, ticketId);
        return ticket;
      }
      // BEGIN IMMEDIATE serializes this check and the stop with beginRun across hosts.
      if (options?.expectedStatus && ticket.status !== options.expectedStatus) {
        throw new Error(`工单 ${ticketId} 已离开排队状态（${ticket.status}），请刷新后查看当前轮次。`);
      }
      if (options?.expectedRunId !== undefined && ticket.activeRunId !== options.expectedRunId) {
        const observedRunId = ticket.activeRunId ?? this.listRunOverviews(ticketId, 1)[0]?.runId;
        if (observedRunId !== options.expectedRunId) {
          throw new Error(`工单 ${ticketId} 已切换轮次，请刷新后查看当前轮次。`);
        }
      }
      withdrawNotifications(this.storage, ticketId);
      assertTransition(ticket.status, "stopped");
      if (ticket.activeRunId) {
        this.storage.db
          .prepare(
            `UPDATE ticket_runs
             SET status = 'stopped', error_message = ?, ended_at = ?
             WHERE run_id = ? AND status = 'running'`
          )
          .run(reason, now, ticket.activeRunId);
      }

      // Cancel pending queued followups so stopped ticket does not auto-resume unexpectedly.
      this.storage.db
        .prepare(
          "UPDATE ticket_followups SET status = 'cancelled', updated_at = ? WHERE ticket_id = ? AND status IN ('queued', 'claimed')"
        )
        .run(now, ticketId);

      const nextGeminiState: GeminiSubagentState =
        ticket.engine === "gemini_subagent"
          ? options?.markGeminiKilled === false
            ? (ticket.geminiSubagentId ? "idle" : "none")
            : ticket.geminiSubagentId
              ? "killed"
              : "none"
          : ticket.geminiSubagentState;

      this.storage.db
        .prepare(
          `UPDATE tickets
           SET status = 'stopped',
               active_run_id = NULL,
               gemini_subagent_state = ?,
               last_error = ?,
               updated_at = ?
           WHERE id = ?`
        )
        .run(nextGeminiState, reason, now, ticketId);

      this.insertEvent(ticketId, ticket.activeRunId, "warn", "ticket_stopped", reason, now);
      return this.getTicketOrThrow(ticketId);
    });
  }

  public enqueueFollowup(input: {
    dispatchId?: string;
    ticketId: string;
    prompt: string;
    source: "human" | "review_rework";
    reasoningEffort?: ReasoningEffort | null;
    allowSubagents?: boolean | null;
    model?: string | null;
  }): FollowupRecord {
    const now = new Date().toISOString();
    return this.storage.withTransaction(() => {
      const ticket = this.getTicketOrThrow(input.ticketId);
      assertTransition(ticket.status, "running");
      if (input.dispatchId && this.dispatchReceipt(ticket.id, input.dispatchId)) throw new Error("该请求已受理。");
      const reasoningEffort = input.reasoningEffort === undefined
        ? ticket.reasoningEffortUsed
        : input.reasoningEffort;
      const allowSubagents = input.allowSubagents ?? ticket.allowSubagents;
      const res = this.storage.db
        .prepare(
          `INSERT INTO ticket_followups (
            ticket_id, prompt, source, reasoning_effort, allow_subagents, model, status, created_at, updated_at, dispatch_id, wait_strategy
          ) VALUES (?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?)`
        )
        .run(
          input.ticketId,
          input.prompt.trim(),
          input.source,
          reasoningEffort,
          allowSubagents ? 1 : 0,
          input.model === undefined ? ticket.modelUsed : input.model,
          now, now, input.dispatchId ?? null, selectWaitStrategy(this.storage, ticket)
        );

      this.insertEvent(
        input.ticketId,
        null,
        "info",
        "followup_queued",
        `追问已入队（source=${input.source}）`,
        now
      );

      const row = this.storage.db
        .prepare("SELECT * FROM ticket_followups WHERE id = ?")
        .get(Number(res.lastInsertRowid)) as Record<string, unknown>;
      return mapFollowupRow(row);
    });
  }

  public requeueFailedFollowup(ticketId: string, id: number): void {
    const now = new Date().toISOString();
    this.storage.withTransaction(() => {
      const ticket = this.getTicketOrThrow(ticketId);
      if (ticket.status === "archived") throw new Error("工单已归档，无法重放追问。");
      const result = this.storage.db.prepare(`
        UPDATE ticket_followups SET status = 'queued', dispatch_id = NULL, run_id = NULL, delivery_error = NULL, updated_at = ?
        WHERE id = ? AND ticket_id = ? AND status = 'failed_delivery'
      `).run(now, id, ticketId);
      if (!result.changes) throw new Error("只能重放本工单送达失败的追问。");
      if (ticket.status === "stopped") {
        assertTransition(ticket.status, "queued", "failed_delivery");
        this.storage.db.prepare("UPDATE tickets SET status = 'queued', updated_at = ? WHERE id = ?").run(now, ticketId);
      }
    });
  }

  public listFailedFollowups(ticketId: string): FollowupRecord[] {
    return this.storage.db.prepare("SELECT * FROM ticket_followups WHERE ticket_id = ? AND status = 'failed_delivery' ORDER BY id")
      .all(ticketId).map(mapFollowupRow);
  }

  public listQueuedFollowups(ticketId?: string): FollowupRecord[] {
    if (ticketId) {
      const rows = this.storage.db
        .prepare(
          "SELECT * FROM ticket_followups WHERE ticket_id = ? AND status = 'queued' ORDER BY id ASC"
        )
        .all(ticketId) as Array<Record<string, unknown>>;
      return rows.map(mapFollowupRow);
    }
    const rows = this.storage.db
      .prepare(
        "SELECT * FROM ticket_followups WHERE status = 'queued' ORDER BY id ASC"
      )
      .all() as Array<Record<string, unknown>>;
    return rows.map(mapFollowupRow);
  }

  public listQueuedFollowupHeads(ticketId?: string): QueuedFollowupHead[] {
    // With a single MIN aggregate, SQLite takes source from the row with that unique ID.
    return this.storage.db.prepare(`
      SELECT ticket_id AS ticketId, MIN(id) AS id, source, COUNT(*) AS count
      FROM ticket_followups WHERE status = 'queued' ${ticketId ? "AND ticket_id = ?" : ""}
      GROUP BY ticket_id ORDER BY id
    `).all(...(ticketId ? [ticketId] : [])) as unknown as QueuedFollowupHead[];
  }

  public peekNextFollowup(ticketId: string): FollowupRecord | null {
    const row = this.storage.db
      .prepare(
        "SELECT * FROM ticket_followups WHERE ticket_id = ? AND status = 'queued' ORDER BY id ASC LIMIT 1"
      )
      .get(ticketId) as Record<string, unknown> | undefined;
    return row ? mapFollowupRow(row) : null;
  }

  public getQueuedFollowup(ticketId: string, id: number): FollowupRecord | null {
    const row = this.storage.db.prepare(
      "SELECT * FROM ticket_followups WHERE ticket_id = ? AND id = ? AND status = 'queued'"
    ).get(ticketId, id);
    return row ? mapFollowupRow(row) : null;
  }

  public listIdleTicketsWithQueuedFollowups(): string[] {
    const rows = this.storage.db
      .prepare(
        `SELECT DISTINCT f.ticket_id
         FROM ticket_followups f
         JOIN tickets t ON t.id = f.ticket_id
         WHERE f.status = 'queued'
           AND t.status NOT IN ('running', 'stopped', 'archived')
         ORDER BY f.id ASC`
      )
      .all() as Array<{ ticket_id: string }>;
    return rows.map((r) => String(r.ticket_id));
  }

  public approveReview(
    ticketId: string,
    snapshotHash: string,
    reviewNote: string
  ): TicketRecord {
    const now = new Date().toISOString();
    return this.storage.withTransaction(() => {
      const ticket = this.getTicketOrThrow(ticketId);
      if (ticket.status !== "review_required" && ticket.status !== "ready") {
        throw new Error(
          `工单当前状态为 ${ticket.status}，仅 review_required / ready 状态可执行审核通过。`
        );
      }
      const res = this.storage.db
        .prepare(
          `UPDATE tickets
           SET status = 'ready',
               approved_snapshot_hash = ?,
               review_note = ?,
               updated_at = ?
           WHERE id = ? AND status IN ('review_required', 'ready')`
        )
        .run(snapshotHash, reviewNote.trim(), now, ticketId);
      if (Number(res.changes) !== 1) {
        throw new Error(`工单 ${ticketId} 状态在审核期间已发生变化，请刷新后重试。`);
      }

      this.insertEvent(
        ticketId,
        null,
        "info",
        "review_approved",
        `审核通过（绑定快照 ${snapshotHash.slice(0, 12)}）：${reviewNote.trim()}`,
        now
      );
      return this.getTicketOrThrow(ticketId);
    });
  }

  public markDelivered(
    ticketId: string,
    { deliveredCommitSha, deliveredBranch, snapshotHash }: Pick<DeliveryResult, "deliveredCommitSha" | "deliveredBranch" | "snapshotHash">
  ): TicketRecord {
    const now = new Date().toISOString();
    const record = () => {
      const ticket = this.getTicketOrThrow(ticketId);
      if (ticket.status === "running") {
        throw new Error(`工单 ${ticket.id} 已进入运行状态，拒绝写入交付结果。`);
      }
      if (ticket.deliveryIsCurrent &&
          ticket.deliveredCommitSha === deliveredCommitSha && ticket.deliveredBranch === deliveredBranch &&
          ticket.deliveredSnapshotHash === snapshotHash) return ticket;
      const res = this.storage.db
        .prepare(
          `UPDATE tickets
           SET status = 'ready',
               delivery_is_current = 1, delivered_commit_sha = ?,
               delivered_branch = ?,
               delivered_snapshot_hash = ?,
               updated_at = ?
           WHERE id = ? AND status != 'running'`
        )
        .run(
          deliveredCommitSha,
          deliveredBranch,
          snapshotHash,
          now,
          ticket.id
        );
      if (Number(res.changes) !== 1) {
        throw new Error(`工单 ${ticket.id} 状态在交付期间已发生变化，请刷新核查。`);
      }

      this.insertEvent(
        ticket.id,
        null,
        "info",
        "ticket_delivered",
        `成果已保存至分支 ${deliveredBranch} (${deliveredCommitSha.slice(0, 10)})`,
        now
      );
      return this.getTicketOrThrow(ticket.id);
    };
    return this.storage.db.isTransaction ? record() : this.storage.withTransaction(record);
  }

  public archive(ticketId: string): TicketRecord {
    if (!this.storage.db.isTransaction) return this.storage.withTransaction(() => this.archive(ticketId));
    const ticket = this.getTicketOrThrow(ticketId);
    const creation = this.lockCreation(ticketId);
    if (creation === null) throw new Error("工单工作副本正在初始化");
    if (creation) this.releaseCreation(creation, true);
    assertTransition(ticket.status, "archived");
    if (ticket.activeRunId || this.storage.db.prepare("SELECT 1 FROM ticket_runs WHERE ticket_id=? AND status='running'").get(ticketId))
      throw new Error("工单仍有运行中的轮次");
    const now = new Date().toISOString();
    withdrawNotifications(this.storage, ticketId);
    this.storage.db.prepare("UPDATE ticket_followups SET status='cancelled',updated_at=? WHERE ticket_id=? AND status IN ('queued','claimed')").run(now, ticketId);
    if (ticket.status !== "archived") {
      this.storage.db.prepare("UPDATE tickets SET status='archived',updated_at=? WHERE id=?").run(now, ticketId);
      this.insertEvent(ticketId, null, "info", "ticket_archived", "工单已归档", now);
    }
    return this.getTicketOrThrow(ticketId);
  }

  public deleteTicketRecord(ticketId: string): void {
    const remove = () => {
      this.archive(ticketId);
      const db = this.storage.db;
      const references = ["tickets", "ticket_runs", "ticket_followups", "completion_notifications"];
      const ids = references.flatMap(table => db.prepare(`SELECT dispatch_id FROM ${table} WHERE ${table === "tickets" ? "id" : "ticket_id"}=? AND dispatch_id IS NOT NULL`)
        .all(ticketId).map(row => row.dispatch_id));
      const lastDispatch = db.prepare("SELECT last_dispatch_id FROM tickets WHERE id=?").get(ticketId)?.last_dispatch_id;
      if (lastDispatch) ids.push(lastDispatch);
      db.prepare("DELETE FROM tickets WHERE id=?").run(ticketId);
      db.prepare(`DELETE FROM dispatches WHERE id IN (SELECT value FROM json_each(?)) AND NOT EXISTS (SELECT 1 FROM tickets WHERE last_dispatch_id=dispatches.id) AND ${references.map(table =>
        `NOT EXISTS (SELECT 1 FROM ${table} WHERE dispatch_id=dispatches.id)`).join(" AND ")}`).run(JSON.stringify(ids));
    };
    if (this.storage.db.isTransaction) remove();
    else this.storage.withTransaction(remove);
  }

  public listDispatchUpdates(dispatchIds: string[]): DispatchUpdate[] {
    if (!dispatchIds.length) return [];
    const rows = this.storage.db.prepare(`
      WITH requested AS (SELECT value AS id FROM json_each(?)),
      matches(dispatchId, ticketId) AS (
        SELECT dispatch_id, id FROM tickets WHERE dispatch_id IN (SELECT id FROM requested)
          AND (engine = 'gemini_subagent' OR worktree_path IS NOT NULL)
          AND NOT EXISTS (SELECT 1 FROM kv_settings WHERE key='creating:' || tickets.id)
        UNION SELECT dispatch_id, ticket_id FROM ticket_runs WHERE dispatch_id IN (SELECT id FROM requested)
        UNION SELECT dispatch_id, ticket_id FROM ticket_followups WHERE dispatch_id IN (SELECT id FROM requested)
      )
      SELECT m.dispatchId, m.ticketId, t.title, t.engine, t.status AS ticketStatus,
             t.require_review AND t.deliverable_kind != 'report' AS needsReview,
             r.run_id AS runId, r.status AS runStatus, r.outcome,
             f.status AS followupStatus
      FROM matches m JOIN tickets t ON t.id = m.ticketId
      LEFT JOIN ticket_runs r ON r.ticket_id = t.id AND r.dispatch_id = m.dispatchId
      LEFT JOIN ticket_followups f ON f.ticket_id = t.id AND f.dispatch_id = m.dispatchId
    `).all(JSON.stringify(dispatchIds)) as unknown as Array<Omit<DispatchUpdate, "status"> & {
      ticketStatus: TicketStatus; needsReview: number; runStatus: RunStatus | null;
      outcome: WorkerOutcome | null; followupStatus: FollowupRecord["status"] | null;
    }>;
    return rows.map(({ ticketStatus, needsReview, runStatus, outcome, followupStatus, ...identity }) => {
      let status: TicketStatus;
      if (runStatus === "completed" && outcome) status = mapOutcomeToTicketStatus(outcome, Boolean(needsReview));
      else if (runStatus && runStatus !== "completed") status = runStatus;
      else if (followupStatus === "cancelled") status = "stopped";
      else if (followupStatus === "queued") status = "queued";
      else status = ticketStatus;
      return { ...identity, status };
    });
  }
}
