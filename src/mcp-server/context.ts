import { readOrchestratorSessions } from "../orchestrator-guard/guard.js";
import { relayHealth } from "../notification/outbox.js";
import fs from "node:fs";
import path from "node:path";
import { HISTORY_PAGE_SIZE } from "../shared/types.js";
import type {
  BoardTicket,
  CodexProbeResult,
  FollowupRecord,
  ModelCapability,
  ModelCatalogStatus,
  SuperAgentConfig,
  TicketEventRecord,
  TicketRecord,
  WorkerProfile,
} from "../shared/types.js";
import type { SuperAgentDatabase } from "../storage/db.js";
import type { RegistryStore } from "../registry/store.js";
import type { SlotUsageSnapshot } from "../ticket/concurrency.js";
import { reportListColumns, type DispatchUpdate, type QueuedFollowupHead, type RunOverview, type TicketService } from "../ticket/service.js";
import type { CodexWorkerRunner } from "../worker-codex/runner.js";
import type { GeminiWorkerTracker } from "../worker-gemini/tracker.js";
import { inspectTicketWorkspace, type TicketWorkspacePreflight } from "../workspace/preflight.js";

export const CONSOLE_RESOURCE_URI = "ui://superagent/console.html";
export type { DispatchUpdate } from "../ticket/service.js";

export function previewText(text: string | null | undefined, maxLen = 200): string | null {
  if (!text) return null;
  const normalized = text.replace(/\s+/g, " ").trim();
  if (!normalized) return null;
  return normalized.length > maxLen ? `${normalized.slice(0, maxLen)}…` : normalized;
}

export interface SuperAgentAppContext {
  storage: SuperAgentDatabase;
  registry: RegistryStore;
  tickets: TicketService;
  codexRunner: CodexWorkerRunner;
  geminiTracker: GeminiWorkerTracker;
  syncEngineTools: () => void;
  consoleHtmlPath: string;
  outputSchemaPath: string;
}

export interface DashboardSnapshot {
  generatedAt: string;
  sessions?: Array<{ id: string; activatedAt: string; reason: string; bypassReadOnly?: boolean; related: string[] }>;
  relayMigrationNotice?: boolean;
  relayHealth: ReturnType<typeof relayHealth>;
  counts: Record<"active" | "ended" | "archived", number>;
  history: BoardTicket[];
  historyHasMore: boolean;
  pendingCleanup: string[];
  config: SuperAgentConfig;
  hostConfigFilePath: string;
  codexExecutableManagedByHost: boolean;
  codexProbe: CodexProbeResult;
  modelCatalog: ModelCapability[];
  modelCatalogStatus: ModelCatalogStatus;
  profiles: (Omit<WorkerProfile, "codingGuidelines"> & { codingGuidelines?: string })[];
  slotUsage: SlotUsageSnapshot;
  tickets: BoardTicket[];
  queuedFollowups: QueuedFollowupHead[];
  dispatchUpdates?: DispatchUpdate[];
  selectedTicketDetail: (TicketWorkspacePreflight & {
    ticket: TicketRecord;
    failedFollowups: FollowupRecord[];
    runs: RunOverview[];
    events: TicketEventRecord[];
  }) | null;
}

export async function buildDashboardSnapshot(
  ctx: SuperAgentAppContext,
  selectedTicketId?: string | null,
  options?: { settings?: boolean; profileSettings?: boolean; history?: "ended" | "archived"; historyQuery?: string; offset?: number; includeDefaultDetail?: boolean; includeChanges?: boolean; cachedCatalog?: boolean; dispatchIds?: string[] }
): Promise<DashboardSnapshot> {
  const includeDefaultDetail = options?.includeDefaultDetail ?? false;
  const includeChanges = options?.includeChanges ?? true;
  const modelCatalogStatus = options?.cachedCatalog
    ? ctx.codexRunner.getModelCatalogStatus()
    : await ctx.codexRunner.ensureModelCatalog();
  const config = ctx.registry.getConfig();
  const profiles = ctx.registry.listProfiles();
  const modelCatalog = ctx.registry.getModelCatalog();
  const codexProbe = ctx.codexRunner.getCachedProbe();
  ctx.tickets.reconcileOrphansIfNeeded();
  const slotUsage = ctx.tickets.getSlotUsage(config);
  const db = ctx.storage.db;
  const stage = `CASE WHEN status='archived' THEN 'archived' WHEN status='stopped' OR
    (status='ready' AND (delivery_is_current=1 OR report_uri IS NOT NULL)) THEN 'ended' ELSE 'active' END`;
  const counts = { active: 0, ended: 0, archived: 0 };
  for (const row of db.prepare(`SELECT ${stage} AS stage,count(*) AS n FROM tickets GROUP BY stage`).all())
    counts[row.stage as keyof typeof counts] = Number(row.n);
  const page = (group: keyof typeof counts, limit: number, offset: number, query = "") => db.prepare(`SELECT id,title,status,engine,
    profile_id AS profileId, deliverable_kind AS deliverableKind, delivery_is_current AS deliveryIsCurrent,
    delivered_commit_sha AS deliveredCommitSha,report_uri AS reportUri,execution_confirmed AS executionConfirmed,
    model_used AS modelUsed,reasoning_effort_used AS reasoningEffortUsed,allow_subagents AS allowSubagents,
    worktree_cleaned AS worktreeCleaned,worktree_path AS worktreePath, ${reportListColumns} FROM tickets WHERE ${stage}=?
    ${query ? "AND (instr(unicode_lower(title), ?) > 0 OR instr(lower(id), ?) > 0)" : ""}
    ORDER BY CASE status WHEN 'needs_input' THEN 0 WHEN 'review_required' THEN 1 WHEN 'failed' THEN 2 WHEN 'running' THEN 3 ELSE 4 END,
    updated_at DESC,id DESC LIMIT ? OFFSET ?`).all(group, ...(query ? [query, query] : []), limit, offset).map(row => ({
    ...row,
    executionConfirmed: Boolean(row.executionConfirmed), deliveryIsCurrent: Boolean(row.deliveryIsCurrent),
    allowSubagents: Boolean(row.allowSubagents), worktreeCleaned: Boolean(row.worktreeCleaned)
  })) as BoardTicket[];
  const tickets = page("active", -1, 0);
  const history = options?.history
    ? page(options.history, HISTORY_PAGE_SIZE + 1, options.offset ?? 0, options.historyQuery?.trim().toLowerCase())
    : [];
  const historyHasMore = history.length > HISTORY_PAGE_SIZE;
  if (historyHasMore) history.pop();
  const sessions = options?.settings ? Object.entries(readOrchestratorSessions(ctx.storage.dataDir).sessions).map(([id, record]) => ({
    id, ...record, related: db.prepare("SELECT id, workspace_root FROM tickets WHERE origin_conversation=? ORDER BY id").all(id)
      .map(row => row.id + " · " + row.workspace_root),
  })) : undefined;
  const queuedFollowups = ctx.tickets.listQueuedFollowupHeads();

  let selectedTicketDetail: DashboardSnapshot["selectedTicketDetail"] = null;
  const targetId = selectedTicketId ?? (includeDefaultDetail ? tickets[0]?.id ?? null : null);
  if (targetId) {
    const ticket = ctx.tickets.getTicket(targetId);
    if (ticket) {
      const runs = ctx.tickets.listRunOverviews(ticket.id, 10);
      const events = ctx.tickets.listEvents(ticket.id, 60);
      selectedTicketDetail = {
        ticket: targetId === selectedTicketId ? ticket : { ...ticket, codingGuidelines: null },
        failedFollowups: ctx.tickets.listFailedFollowups(ticket.id),
        runs,
        events,
        ...inspectTicketWorkspace(ticket, includeChanges),
      };
    }
  }

  return {
    pendingCleanup: options?.history === "archived" ? db.prepare("SELECT substr(key,9) AS id FROM kv_settings WHERE key GLOB 'cleanup:*' ORDER BY key").all().map(row => String(row.id)) : [],
    sessions, counts, history, historyHasMore, relayHealth: relayHealth(ctx.storage),
    relayMigrationNotice: options?.settings && Boolean(db.prepare("DELETE FROM kv_settings WHERE key='relay_migration_notice' RETURNING key").get()),
    generatedAt: new Date().toISOString(),
    config,
    hostConfigFilePath: ctx.registry.getHostConfigFilePath(),
    codexExecutableManagedByHost: Boolean(ctx.registry.getHostCodexExecutable()),
    codexProbe,
    modelCatalog,
    modelCatalogStatus,
    profiles: options?.profileSettings ? profiles : profiles.map(({ codingGuidelines, ...routing }) => routing),
    slotUsage,
    tickets,
    queuedFollowups,
    ...(options?.dispatchIds?.length ? { dispatchUpdates: ctx.tickets.listDispatchUpdates(options.dispatchIds) } : {}),
    selectedTicketDetail,
  };
}

export function readConsoleHtml(consoleHtmlPath: string): string {
  const override = process.env.SUPERAGENT_CONSOLE_HTML?.trim();
  const target = override ? path.resolve(override) : consoleHtmlPath;
  if (!fs.existsSync(target)) {
    throw new Error(
      `未找到控制台 HTML 资源文件: ${target}。请先运行 npm run build。`
    );
  }
  return fs.readFileSync(target, "utf-8");
}
