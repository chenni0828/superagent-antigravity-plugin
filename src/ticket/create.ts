import { setTimeout as delay } from "node:timers/promises";
import { getWaitToken } from "../notification/waiter.js";
import type { SuperAgentAppContext } from "../mcp-server/context.js";
import { bindTicketOrigin, type HostOrigin } from "../orchestrator-guard/provenance.js";
import { validateReasoningEffortForModel } from "../registry/defaults.js";
import type { BaselineMode, ReasoningEffort, WorkerEngine } from "../shared/types.js";
import { inspectWorkspaceGitState, resolveTicketBaseline, validateBaselineRequest } from "../workspace/git-state.js";
import { assertGitRepoWithBaseCommit, canonicalPath, planTicketWorktree, runGit, ticketBaselineRef } from "../workspace/worktree.js";
import { SlotUnavailableError } from "./service.js";

type Context = Pick<SuperAgentAppContext, "registry" | "tickets" | "storage" | "codexRunner" | "dshRunner">;

interface CreateRequest {
  title: string;
  mandate: string;
  workspaceRoot: string;
  deliverableKind: "changes" | "report";
  activeWorkspaceRoot?: string;
  profileId?: string;
  dispatchId?: string;
  dispatchItem?: string;
  sourceTicketId?: string;
  baselineMode?: BaselineMode;
  baseRef?: string;
  model?: string;
  reasoningEffort?: ReasoningEffort | null;
  allowSubagents?: boolean;
  codingGuidelines?: string;
  strictAntiDefensive?: boolean;
  initialPrompt?: string;
  requireSearch?: boolean;
}

function validateEngineBaseline(engine: WorkerEngine, mode?: BaselineMode, baseRef?: string, workflowRef = false) {
  if (engine === "gemini_subagent" && mode && mode !== "head" && !(workflowRef && mode === "ref")) {
    throw new Error("Gemini 子代理只支持 head 基线。要使用 working_tree 或 ref，请选择 Codex 执行者。");
  }
  validateBaselineRequest(mode, baseRef);
}

function assertCurrentWorkflowAssignment(ctx: Context,args: CreateRequest,origin: HostOrigin | null) {
  if (!args.dispatchId?.startsWith("wf-")) return;
  const row=ctx.storage.db.prepare(`SELECT a.item,a.profile,w.conversation,w.question,w.state
    FROM workflow_assignments a JOIN workflows w ON w.id=a.flow WHERE a.id=? AND a.retired=0 AND a.released=0`).get(args.dispatchId);
  if (!origin || !row || row.item!==args.dispatchItem || row.profile!==args.profileId || row.conversation!==origin.conversationId ||
      row.question || !["active","planning"].includes(String(row.state))) throw new Error("流程已暂停或该分配已失效，请回原对话核对当前计划");
  if (args.deliverableKind==="changes" && !ctx.storage.db.prepare("SELECT 1 FROM workflow_main_slots WHERE assignment=?").get(args.dispatchId))
    throw new Error("本仓库的实施名额已释放，请重新派发当前计划项。");
}

async function initialize(ctx: Context, args: CreateRequest, origin: HostOrigin | null) {
  const findPrior = () => args.dispatchId ? ctx.tickets.findDispatchItem(args.dispatchId, args.dispatchItem ?? args.title.trim()) : null;
  const prior = findPrior();
  if (prior) return { ticket: prior, reused: true };
  const requestedId = args.profileId?.trim();
  const defaultProfile =
    ctx.registry.getProfile("codex-core")?.enabled
      ? "codex-core"
      : (ctx.registry.listEnabledProfiles()[0]?.id ?? "codex-core");
  const profileId = requestedId || defaultProfile;
  const profile = ctx.registry.getProfile(profileId);
  if (!profile) {
    throw new Error(`未找到执行者配置: ${profileId}`);
  }
  if (!profile.enabled) {
    throw new Error(`执行者 "${profileId}" 当前处于禁用状态，请先在控制台启用或改选其他已启用的执行者。`);
  }
  if (args.initialPrompt && profile.engine === "gemini_subagent") throw new Error("Gemini 请使用宿主显式派发流程");
  if (profile.engine === "dsh_cli" && args.deliverableKind !== "report") throw new Error("DSH 当前只接受只读报告工单。");
  const nativeChanges = profile.engine === "gemini_subagent" && args.deliverableKind === "changes";
  if (nativeChanges && (!profile.writable || args.baselineMode !== "ref" || !args.dispatchId?.startsWith("wf-"))) {
    throw new Error("Gemini 实施需要已授权写入的配置和隔离流程基线。");
  }
  validateEngineBaseline(profile.engine, args.baselineMode, args.baseRef, Boolean(args.dispatchId?.startsWith("wf-")));

  if (profile.engine === "codex_cli") {
    await ctx.codexRunner.ensureModelCatalog();
  }

  const model = profile.engine === "gemini_subagent" ? profile.model || "inherit" :
    (args.model !== undefined ? args.model.trim() : profile.model);
  const reasoningEffort =
    profile.engine === "codex_cli"
      ? (args.reasoningEffort === undefined ? profile.reasoningEffort : args.reasoningEffort)
      : null;
  if (args.allowSubagents) throw new Error("派发权限属于主对话，请将独立任务列为计划项。");
  const allowSubagents = false;

  if (profile.engine === "codex_cli") {
    const check = validateReasoningEffortForModel(
      model,
      reasoningEffort,
      ctx.registry.getModelCatalog(),
      profile
    );
    if (!check.valid) {
      throw new Error(check.message);
    }
  }

  const isGemini = profile.engine === "gemini_subagent";
  const state = inspectWorkspaceGitState(args.workspaceRoot);
  if (isGemini && !state.headSha) {
    throw new Error(
      "目标 Git 仓库尚无首次提交（HEAD 不存在）。Gemini 原生子代理依赖宿主工作副本的 HEAD 基线，请先创建首次提交，或改选 Codex 执行者。"
    );
  }
  if (!isGemini && !state.headSha && args.baselineMode === "head") {
    throw new Error(
      '目标 Git 仓库尚无首次提交（HEAD 不存在），无法使用 baselineMode="head"。请改用 baselineMode="working_tree" 或省略 baselineMode 以自动基于当前工作区快照创建工单。'
    );
  }
  if (!isGemini && state.headSha && state.isDirty && !args.baselineMode) {
    throw new Error(`工作区有 ${state.dirtyFileCount} 个未提交文件（${state.sampleFiles.join("、")}）。请明确选择 baselineMode="working_tree" 包含当前改动，或 "head" 仅使用已提交的 HEAD。`);
  }
  if (isGemini && args.activeWorkspaceRoot?.trim()) {
    const active = assertGitRepoWithBaseCommit(args.activeWorkspaceRoot);
    if (canonicalPath(active.repoRoot) !== canonicalPath(state.repoRoot)) {
      throw new Error(`Gemini 原生子代理仅支持当前打开的工作区（${active.repoRoot}），无法操作外部仓库 ${state.repoRoot}。`);
    }
  }

  const requestedBaselineMode: BaselineMode = args.baselineMode ?? (state.headSha ? "head" : "working_tree");
  let id = ctx.tickets.reserveTicketId();
  // An older interrupted installation may have left an unowned baseline in Git.
  while (!isGemini && requestedBaselineMode === "working_tree" &&
    runGit(state.repoRoot, ["show-ref", "--verify", "--quiet", ticketBaselineRef(id)], { allowFailure: true }).exitCode === 0) {
    id = ctx.tickets.reserveTicketId();
  }
  const baseline = isGemini && requestedBaselineMode === "head" ? { baseCommitSha: state.headSha!, baselineMode: "head" as const, baselineRef: null } :
    resolveTicketBaseline({ repoRoot: state.repoRoot, headCommitSha: state.headSha, currentBranch: state.currentBranch },
      id, requestedBaselineMode, args.baseRef);
  const workspace = isGemini ? { worktreePath: null, branchName: null } :
    planTicketWorktree(state.repoRoot, id, args.deliverableKind === "report");

  // Persist the immutable Git plan and the dispatch identity together before
  // publishing the baseline ref or creating a checkout. A retry can finish either.
  return ctx.storage.withTransaction(() => {
    assertCurrentWorkflowAssignment(ctx,args,origin);
    const concurrent = findPrior();
    if (concurrent) return { ticket: concurrent, reused: true };
    const ticket = ctx.tickets.createTicket({
      deliverableKind: args.deliverableKind, dispatchId: args.dispatchId, dispatchItem: args.dispatchItem,
      sourceTicketId: args.sourceTicketId, title: args.title, mandate: args.mandate,
      profileId: profile.id, engine: profile.engine, workspaceRoot: state.repoRoot,
      ...baseline, originHeadSha: state.headSha, dirtyFileCountAtCreation: state.dirtyFileCount, ...workspace,
      model: model || null, reasoningEffort, allowSubagents,
      requireReview: args.deliverableKind === "changes", codingGuidelines: args.codingGuidelines ?? profile.codingGuidelines, strictAntiDefensive: args.strictAntiDefensive,
      ...(isGemini ? { geminiWorkspaceMode: nativeChanges ? "branch" as const : profile.workspaceMode ?? "share" } : {}),
    }, origin, id);
    if (!isGemini) ctx.storage.db.prepare("INSERT INTO kv_settings VALUES(?,'true',CURRENT_TIMESTAMP)").run("creating:" + id);
    return { ticket, reused: false };
  });
}

export async function createWorkerTicket(ctx: Context, args: CreateRequest, origin: HostOrigin | null) {
  assertCurrentWorkflowAssignment(ctx,args,origin);
  if (args.initialPrompt && !args.dispatchId) throw new Error("一步派发需要稳定的 dispatchId，拆单时各项使用独立 dispatchItem。");
  const reservation = await initialize(ctx, args, origin);
  const { reused } = reservation;
  let { ticket } = reservation;
  if (reused) {
    if (origin) bindTicketOrigin(ctx.storage.db, ticket.id, origin);
    validateEngineBaseline(ticket.engine, args.baselineMode, args.baseRef, Boolean(ticket.dispatchId?.startsWith("wf-")));
  }
  if (ticket.engine !== "gemini_subagent") {
    const deadline = Date.now() + 30_000;
    while (!ctx.tickets.finishTicketCreation(ticket.id)) {
      if (Date.now() >= deadline) throw new Error(`工单 ${ticket.id} 仍在检出工作副本，请以原请求重试。`);
      await delay(100);
    }
    ticket = ctx.tickets.getTicketOrThrow(ticket.id);
  }
  const receipt = {
    id: ticket.id, ticketId: ticket.id, title: ticket.title, status: ticket.status, engine: ticket.engine,
    profileId: ticket.profileId, dispatchId: ticket.dispatchId, reused, workspaceRoot: ticket.workspaceRoot,
    baseCommitSha: ticket.baseCommitSha, baselineMode: ticket.baselineMode, baselineRef: ticket.baselineRef,
    originHeadSha: ticket.originHeadSha, dirtyFileCountAtCreation: ticket.dirtyFileCountAtCreation,
    deliverableKind: ticket.deliverableKind, requireReview: ticket.requireReview,
    ...(ticket.deliverableKind === "changes" ? { hasCodingGuidelines: Boolean(ticket.codingGuidelines) } : {}),
    ...(ticket.engine === "gemini_subagent" ? { geminiWorkspaceMode: ticket.geminiWorkspaceMode } : {
      worktreePath: ticket.worktreePath, branchName: ticket.branchName, modelUsed: ticket.modelUsed,
      reasoningEffortUsed: ticket.reasoningEffortUsed, allowSubagents: ticket.allowSubagents,
    }),
  };
  assertCurrentWorkflowAssignment(ctx,args,origin);
  if (!args.initialPrompt) return receipt;
  if (ticket.engine === "gemini_subagent") throw new Error("Gemini 请使用宿主显式派发流程");
  const dispatchId = args.dispatchId!;
  const existing = () => {
    const run = ctx.tickets.firstRunReceipt(ticket.id);
    if (!run) return null;
    return { ...receipt, runId: run.runId, status: run.status, mode: "existing_run", waitStrategy: run.waitStrategy, waitToken: getWaitToken(ctx.storage, run.runId),
      ...(run.status === "failed" ? { failedStage: run.workerPid ? "run" : "start", error: run.error,
        recovery: "请由主对话核实失败原因，记录返工并重新派发此计划项。" } : {}) };
  };
  const prior = existing();
  if (prior) return prior;
  if (ticket.status === "stopped" || ticket.status === "archived") return receipt;
  try {
    const run = ticket.engine === "dsh_cli"
      ? await ctx.dshRunner.startInitial(ticket.id, dispatchId, args.initialPrompt, args.requireSearch)
      : await ctx.codexRunner.startInitial(ticket.id, dispatchId, args.initialPrompt);
    return { ...receipt, mode: "started", runId: run.runId, status: run.status, waitStrategy: run.waitStrategy, waitToken: getWaitToken(ctx.storage, run.runId) };
  } catch (error) {
    const recorded = existing();
    if (recorded && recorded.status !== "failed") return recorded;
    if (!recorded) {
      const current = ctx.tickets.getTicketOrThrow(ticket.id);
      if (current.status === "stopped" || current.status === "archived") return { ...receipt, status: current.status };
    }
    return { ...(recorded ?? receipt), failedStage: error instanceof SlotUnavailableError ? "capacity" : "start",
      error: (error as Error).message, recovery: recorded ? recorded.recovery : "排除原因后以原 dispatchId 和 dispatchItem 重试建单。" };
  }
}
