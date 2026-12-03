import { relayHealth } from "../notification/outbox.js";
import fs from "node:fs";
import path from "node:path";
import type {
  BoardTicket,
  CodexProbeResult,

  ModelCapability,
  ModelCatalogStatus,
  SuperAgentConfig,
  TicketEventRecord,
  TicketRecord,
  WorkerProfile,
} from "../shared/types.js";
import type { SuperAgentDatabase } from "../storage/db.js";
import type { RegistryStore } from "../registry/store.js";

import type { RunOverview, TicketService } from "../ticket/service.js";
import { listWorkflows } from "../workflow/store.js";
import { listCapabilityObservations } from "../worker-codex/capabilities.js";
import { scopedTicket, type PanelScope } from "./panel-scope.js";
import { listFrozenChanges } from "../workspace/diff.js";
import type { CodexWorkerRunner } from "../worker-codex/runner.js";
import type { GeminiWorkerTracker } from "../worker-gemini/tracker.js";
import type { DshHealth, DshWorkerRunner } from "../worker-dsh/runner.js";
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
  dshRunner: DshWorkerRunner;
  geminiTracker: GeminiWorkerTracker;
  syncEngineTools: () => void;
  consoleHtmlPath: string;
  outputSchemaPath: string;
}

export interface DashboardSnapshot {
  surface: PanelScope["surface"];
  workflows: ReturnType<typeof listWorkflows>;
  tickets: (Pick<BoardTicket, "id" | "title" | "status" | "engine" | "profileId"> & { workspaceRoot: string; updatedAt: string; cleanupError: string | null; executionConfirmed: number })[];
  relayHealth: ReturnType<typeof relayHealth>;
  capabilities: ReturnType<typeof listCapabilityObservations>;
  config: SuperAgentConfig;
  hostConfigFilePath: string;
  codexExecutableManagedByHost: boolean;
  codexProbe: CodexProbeResult;
  dshHealth: DshHealth;
  hostModels: string[];
  modelCatalog: ModelCapability[];
  routingDefaults: ReturnType<RegistryStore["getRoutingDefaults"]>;
  modelCatalogStatus: ModelCatalogStatus;
  profiles: (Omit<WorkerProfile, "codingGuidelines"> & { codingGuidelines?: string })[];
  selectedTicketDetail: (TicketWorkspacePreflight & {
    ticket: TicketRecord;
    runs: RunOverview[];
    events: TicketEventRecord[];
  }) | null;
}

export function buildDashboardSnapshot(ctx: SuperAgentAppContext, scope: PanelScope, options: {
  selectedTicketId?: string; selectedProfileId?: string; includeChanges?: boolean;
} = {}): DashboardSnapshot {
  const conversation = scope.surface === "global" ? undefined : scope.conversationId ?? "";
  const db = ctx.storage.db;
  const tickets = db.prepare(`SELECT id,title,status,engine,execution_confirmed AS executionConfirmed,profile_id AS profileId,workspace_root AS workspaceRoot,
    updated_at AS updatedAt,cleanup_error AS cleanupError FROM tickets ${conversation !== undefined ? "WHERE origin_conversation=?" : ""}
    ORDER BY updated_at DESC,id DESC`).all(...(conversation === undefined ? [] : [conversation])) as DashboardSnapshot["tickets"];
  let selectedTicketDetail: DashboardSnapshot["selectedTicketDetail"] = null;
  if (options.selectedTicketId) {
    const ticket = scopedTicket(ctx, scope, options.selectedTicketId);
    const state = inspectTicketWorkspace(ticket, options.includeChanges ?? false);
    if (options.includeChanges && ticket.deliveryIsCurrent && ticket.deliveredCommitSha && ticket.deliveredSnapshotHash) {
      try {
        state.changes = listFrozenChanges(ticket.id, ticket.workspaceRoot, ticket.baseCommitSha, ticket.deliveredCommitSha, ticket.deliveredSnapshotHash);
        state.changesError = null;
      } catch (error) { state.changesError = (error as Error).message; }
    }
    selectedTicketDetail = {
      ...state, ticket, runs: ctx.tickets.listRunOverviews(ticket.id, 50), events: ctx.tickets.listEvents(ticket.id, 1),
    };
  }
  return {
    surface: scope.surface,
    workflows: listWorkflows(ctx.storage, conversation, 1),
    hostModels: ctx.registry.getHostModels(), routingDefaults: ctx.registry.getRoutingDefaults(),
    tickets, selectedTicketDetail, relayHealth: relayHealth(ctx.storage, Date.now(), conversation),
    capabilities: listCapabilityObservations(ctx.storage, undefined, conversation),
    config: ctx.registry.getConfig(), profiles: ctx.registry.listProfiles().map(profile => {
      const { codingGuidelines, ...rest } = profile;
      return options.selectedProfileId === profile.id ? profile : rest;
    }),
    codexProbe: ctx.codexRunner.getCachedProbe(), dshHealth: ctx.dshRunner.getHealth(), modelCatalog: ctx.registry.getModelCatalog(),
    modelCatalogStatus: ctx.codexRunner.getModelCatalogStatus(), hostConfigFilePath: ctx.registry.getHostConfigFilePath(),
    codexExecutableManagedByHost: Boolean(ctx.registry.getHostCodexExecutable()),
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
