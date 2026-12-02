import { randomUUID } from "node:crypto";
import { executeLifecycle } from "../ticket/lifecycle.js";
import { relayHealth } from "../notification/outbox.js";
import { bindTicketOrigin, takeHostOrigin } from "../orchestrator-guard/provenance.js";
import { publishReport, readReport } from "../ticket/report.js";
import { finalizeCodeTicket } from "../ticket/delivery.js";
import { mapOutcomeToTicketStatus } from "../ticket/state-machine.js";
import { CODE_SUMMARY_LIMIT } from "../ticket/service.js";
import { MAX_WAIT_MS } from "../worker-codex/runner.js";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer, RegisteredTool } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  ALL_REASONING_EFFORTS,
  routingProfile,
} from "../registry/defaults.js";
import { inspectWorkspaceGitState } from "../workspace/git-state.js";
import { assertCompleteSnapshot, listTicketChanges } from "../workspace/diff.js";
import { createWorkerTicket } from "../ticket/create.js";
import {
  buildDashboardSnapshot,
  CONSOLE_RESOURCE_URI,
  previewText,
  type SuperAgentAppContext,
} from "./context.js";

const REASONING_EFFORT_ENUM = z.enum(ALL_REASONING_EFFORTS);

function jsonText(payload: unknown): string {
  return JSON.stringify(payload);
}

function workspaceStateForDispatch(workspaceRoot: string) {
  try {
    const state = inspectWorkspaceGitState(workspaceRoot);
    if (state.isDirty) return state;
    const { repoRoot, currentBranch, hasHead, headSha, isDirty } = state;
    return { repoRoot, currentBranch, hasHead, headSha, isDirty };
  } catch (error) {
    return { workspaceRoot, error: (error as Error).message };
  }
}

export function registerOrchestratorTools(
  server: McpServer,
  ctx: SuperAgentAppContext
): void {
  // Primary MCP App entrypoint: opens in aux_pane ("+" menu / auto-open) and global sidebar.
  registerAppTool(
    server,
    "open_superagent_console",
    {
      title: "SuperAgent",
      description:
        "打开 SuperAgent 工作台。提供 selectedTicketId 可直接打开工单详情。",
      inputSchema: {
        selectedTicketId: z
          .string()
          .optional()
          .describe("可选：初始聚焦的工单编号，如 T-001"),
      },
      _meta: {
        ui: {
          resourceUri: CONSOLE_RESOURCE_URI,
        },
        "com.google.antigravity/ui": {
          entrypoints: [
            { type: "aux_pane", title: "SuperAgent" },
            { type: "global", title: "SuperAgent" },
          ],
        },
      },
    },
    async (args) => {
      const snapshot = await buildDashboardSnapshot(ctx, args?.selectedTicketId, { includeDefaultDetail: false });
      const summary = [
        `SuperAgent 控制台已就绪`,
        `槽位: 并行 ${snapshot.slotUsage.normalActive}/${snapshot.slotUsage.normalLimit} · 追问 ${snapshot.slotUsage.followupActive}/${snapshot.slotUsage.followupLimit}`,
        `Codex CLI: ${snapshot.codexProbe.ready ? `${snapshot.codexProbe.version} (${snapshot.codexProbe.selectedPath})` : `未就绪 (${snapshot.codexProbe.error ?? "未知"})`}`,
        `工单总数: ${Object.values(snapshot.counts).reduce((sum, n) => sum + n, 0)}`,
      ].join(" | ");
      return {
        content: [{ type: "text", text: summary }],
        structuredContent: { ...snapshot, initialTicketId: args?.selectedTicketId ?? null },
      };
    }
  );

  server.registerTool(
    "superagent_get_state",
    {
      title: "获取 SuperAgent 调度状态",
      description:
        "主调度（Orchestrator）在派单或路由前调用：获取已启用执行者配置、模型能力档位、Codex 健康状态、并发槽位与当前工单列表。",
      inputSchema: {
        workspaceRoot: z.string().trim().min(1).optional().describe("查询此 Git 工作区，省略时使用默认工作区"),
        includeAllWorkspaces: z.boolean().optional().describe("列出所有工作区的工单，默认仅查目标工作区"),
        includeArchived: z.boolean().optional().describe("在分页列表中包含归档工单，默认隐藏"),
        refreshCodexProbe: z
          .boolean()
          .optional()
          .describe("是否强制重新探测本机 Codex CLI"),
        selectedTicketId: z
          .string()
          .optional()
          .describe("附带指定工单的授权、结论及近期轮次的验证结果，可直接查询历史工单"),
        ticketOffset: z.number().int().min(0).optional().describe("翻页时传上次返回的 nextTicketOffset"),
        includeModelCatalog: z
          .boolean()
          .optional()
          .describe("需要校验指定模型或推理档位时传 true，默认 false"),
      },
    },
    async (args) => {
      const modelCatalogStatus = args.includeModelCatalog || args.refreshCodexProbe
        ? await ctx.codexRunner.ensureModelCatalog(args.refreshCodexProbe)
        : ctx.codexRunner.getModelCatalogStatus();
      const codexProbe = await ctx.codexRunner.probeAvailableCli();
      const config = ctx.registry.getConfig();
      const workspaceRoot = args.workspaceRoot ?? config.defaultWorkspaceRoot;
      const enabledProfiles = ctx.registry.listEnabledProfiles();
      const enabledEngines = [...new Set(enabledProfiles.map((p) => p.engine))];
      const exposeGemini = syncGeminiTools(enabledEngines.includes("gemini_subagent"));
      const pageSize = 20;
      const offset = args.ticketOffset ?? 0;
      ctx.tickets.reconcileOrphansIfNeeded();
      const workspaceGitState = workspaceRoot ? workspaceStateForDispatch(workspaceRoot) : undefined;
      const scope = workspaceGitState?.repoRoot ?? workspaceRoot;
      const { tickets, archivedCount } = ctx.tickets.listDispatchTickets(
        args.includeAllWorkspaces ? undefined : scope, args.includeArchived ?? false, pageSize + 1, offset
      );
      const hasMore = tickets.length > pageSize;
      if (hasMore) tickets.pop();
      const selected = args.selectedTicketId ? ctx.tickets.getTicket(args.selectedTicketId) : null;
      const visibleIds = new Set(tickets.map(ticket => ticket.id));
      if (selected) visibleIds.add(selected.id);
      const compact: Record<string, unknown> = {
        generatedAt: new Date().toISOString(),
        orchestratorReadOnly: config.orchestratorReadOnly,
        codexNetworkAccess: config.codexSandbox === "workspace-write" && config.codexNetworkAccess,
        autoRelayOnComplete: config.autoRelayOnComplete,
        relayHealth: relayHealth(ctx.storage),
        workspaceGitState,
        codexProbe: {
          ready: codexProbe.ready,
          selectedPath: codexProbe.selectedPath,
          version: codexProbe.version,
          error: codexProbe.error,
        },
        slotUsage: ctx.tickets.getSlotUsage(config),
        enabledEngines,
        enabledProfiles: enabledProfiles.map(routingProfile),
        ...(exposeGemini
          ? {
              extensionGuides: {
                gemini_subagent: "skills/superagent-orchestrator/references/gemini-worker.md",
              },
            }
          : {}),
        ...(args.includeModelCatalog ? { modelCatalog: ctx.registry.getModelCatalog() } : {}),
        modelCatalogStatus,
        ...(hasMore ? { nextTicketOffset: offset + pageSize } : {}),
        archivedCount,
        tickets,
        queuedFollowups: ctx.tickets.listQueuedFollowupHeads().filter(head => visibleIds.has(head.ticketId)),
        selectedTicketDetail: selected
          ? {
              ticketId: selected.id,
              ...selected,
              delegations: undefined,
              delegationsCount: selected.delegations.length,
              failedFollowups: ctx.tickets.listFailedFollowups(selected.id),
              runs: ctx.tickets.listRunOverviews(selected.id, 5),
              recentEvents: ctx.tickets.listEvents(selected.id, 15, true).map(e => ({
                id: e.id, kind: e.kind, message: previewText(e.message),
              })),
            }
          : null,
      };
      return {
        content: [{ type: "text", text: JSON.stringify(compact, (key, value) => key === "reasoningEffort" ? value : value ?? undefined) }],
      };
    }
  );

  server.registerTool(
    "superagent_create_ticket",
    {
      title: "创建 SuperAgent 工单",
      description:
        "在 Git 仓库中创建隔离 worktree 工单并记录授权范围（Mandate）；尚无首次提交（HEAD 不存在）的仓库默认以当前工作区快照为 Codex 创建隔离 worktree。",
      inputSchema: {
        dispatchId: z.string().trim().min(1).max(160).optional(),
        dispatchItem: z.string().trim().min(1).max(200).optional().describe("拆单项的稳定标识，重试复用"),
        baselineMode: z.enum(["head", "working_tree", "ref"]).optional().describe("Codex 工单起点；有 HEAD 的脏工作区需显式选择，无 HEAD 仓库默认 working_tree"),
        baseRef: z.string().trim().optional().describe("ref 模式使用的分支名或提交"),
        deliverableKind: z.enum(["report", "changes"]).default("changes"),
        sourceTicketId: z.string().optional().describe("所依据的审查工单"),
        title: z.string().min(1).describe("工单简短标题"),
        mandate: z
          .string()
          .min(1)
          .describe("明确的授权范围与验收边界，防止执行者范围漂移"),
        workspaceRoot: z
          .string()
          .min(1)
          .describe("目标 Git 仓库根目录绝对路径"),
        activeWorkspaceRoot: z
          .string()
          .optional()
          .describe("可选：当前宿主打开的工作区根路径（用于校验受限引擎的工作区匹配）"),
        profileId: z
          .string()
          .optional()
          .describe("执行者 Profile ID，默认 codex-core"),
        model: z
          .string()
          .optional()
          .describe("可选：覆写该工单使用的模型 ID"),
        reasoningEffort: REASONING_EFFORT_ENUM.nullable().optional().describe(
          "省略时使用执行者配置，传 null 时继承 Codex CLI 的推理配置"
        ),
        allowSubagents: z
          .boolean()
          .optional()
          .describe("可选：是否允许该工单按需委派子代理"),
        initialPrompt: z.string().trim().min(1).optional().describe("Codex 一步建单并启动首轮，须传稳定 dispatchId"),
        codingGuidelines: z.string().optional(),
        strictAntiDefensive: z
          .boolean()
          .optional()
          .describe("过渡兼容，请使用 codingGuidelines"),
      },
    },
    async (args) => {
      const origin = takeHostOrigin(ctx.storage, "superagent_create_ticket", args);
      const receipt = await createWorkerTicket(ctx, args, origin);
      if (receipt.engine === "gemini_subagent") ctx.syncEngineTools();
      return { content: [{ type: "text", text: jsonText({ ...receipt, relayHealth: relayHealth(ctx.storage) }) }] };
    }
  );

  function acceptDispatchOrigin(name: string, args: { ticketId: string; dispatchId?: string }) {
    const origin = takeHostOrigin(ctx.storage, name, args);
    if (origin) bindTicketOrigin(ctx.storage.db, args.ticketId, origin);
  }

  server.registerTool(
    "superagent_dispatch_codex",
    {
      title: "派发或恢复 Codex 工单执行",
      description:
        "在工单专属 worktree（强制 cwd）中启动本机 Codex CLI 执行或按原 thread_id 恢复。若该工单正在运行，则将追问安全排入队列等待当前轮次结束后自动 resume。",
      inputSchema: {
        dispatchId: z.string().trim().min(1).max(160).optional().describe("同一工单沿用原编号查询派发回执；确认失败后重新执行须使用新编号"),
        ticketId: z.string().min(1).describe("工单编号，如 T-001"),
        prompt: z.string().min(1).describe("本轮执行指令或追问回复"),
        source: z
          .enum(["human", "review_rework"])
          .optional()
          .describe("触发来源：human（人工指令/回复，可用+1高优槽）或 review_rework（审核返工，仅走普通槽）"),
        model: z.string().optional().describe("可选：覆盖本次模型 ID"),
        reasoningEffort: REASONING_EFFORT_ENUM.nullable().optional().describe(
          "省略时沿用工单档位，传 null 时继承 Codex CLI 的推理配置"
        ),
        allowSubagents: z
          .boolean()
          .optional()
          .describe("可选：是否允许本次委派子代理（agents.enabled=true）"),
      },
    },
    async (args) => {
      acceptDispatchOrigin("superagent_dispatch_codex", args);
      const receipt = args.dispatchId ? ctx.tickets.dispatchReceipt(args.ticketId, args.dispatchId) : null;
      if (receipt) return { content: [{ type: "text", text: jsonText({ ...receipt, relayHealth: relayHealth(ctx.storage) }) }] };
      const source = args.source ?? "human";
      await ctx.codexRunner.ensureModelCatalog();
      const dispatchId = args.dispatchId ?? randomUUID();
      const result = ctx.codexRunner.dispatch({
        dispatchId,
        ticketId: args.ticketId,
        prompt: args.prompt,
        isHumanFollowup: source === "human",
        source,
        modelOverride: args.model,
        reasoningEffortOverride: args.reasoningEffort,
        allowSubagentsOverride: args.allowSubagents,
      });
      const compact =
        result.mode === "started"
          ? {
              mode: "started",
              originConversation: result.ticket.originConversation,
              ticketId: result.ticket.id,
              status: result.ticket.status,
              runId: result.run.runId,
              slotType: result.run.slotType,
              sandboxMode: result.run.sandboxMode,
              model: result.run.model,
              reasoningEffort: result.run.reasoningEffort,
              allowSubagents: result.run.allowSubagents,
              worktreePath: result.ticket.worktreePath,
              branchName: result.ticket.branchName,
              codexThreadId: result.ticket.codexThreadId,
              logFilePath: result.run.logFilePath,
            }
          : {
              mode: "queued_followup",
              ticketId: result.ticket.id,
              status: result.ticket.status,
              followupId: result.followup.id,
              source: result.followup.source,
            };
      return {
        content: [{ type: "text", text: jsonText({ ...compact, dispatchId, relayHealth: relayHealth(ctx.storage), waitStrategy: result.mode === "queued_followup" ? result.followup.waitStrategy : result.run.waitStrategy }) }],
      };
    }
  );

  server.registerTool("superagent_archive_ticket", {
    title: "安全归档工单", description: "归档已停止执行的工单。有未交付改动时保留工作副本。", inputSchema: { ticketId: z.string().min(1) },
  }, async ({ ticketId }) => {
    const result = executeLifecycle(ctx, ticketId, "archive");
    ctx.syncEngineTools();
    return { content: [{ type: "text", text: jsonText(result) }] };
  });

  const geminiTools: RegisteredTool[] = [];

  geminiTools.push(
    server.registerTool(
      "superagent_dispatch_gemini",
      {
        title: "准备并领取 Gemini 原生子代理工单槽位",
        description:
          "领取共享槽位，返回唤醒或新建 Gemini 子代理所需的参数与提示词。",
        inputSchema: {
          dispatchId: z.string().trim().min(1).max(160).optional().describe("同一工单沿用原编号查询派发回执；确认失败后重新执行须使用新编号"),
          ticketId: z.string().min(1).describe("Gemini 工单编号"),
          prompt: z.string().optional().describe("本轮执行指令或追问内容（传入 consumeFollowupId 时可省略以自动读取原队列指令）"),
          source: z
            .enum(["human", "review_rework"])
            .optional()
            .describe("触发来源：human（人工指令/回复）或 review_rework（审核返工，仅走并行槽）"),
          forceNewSubagent: z
            .boolean()
            .optional()
            .describe("本次派发新建子代理会话。查旧回执时省略；已失败的轮次须换新 dispatchId 重派"),
          consumeFollowupId: z
            .number()
            .int()
            .positive()
            .optional()
            .describe("可选：原子消费一条已排队的追问 ID"),
        },
      },
      async (args) => {
        acceptDispatchOrigin("superagent_dispatch_gemini", args);
        const receipt = args.dispatchId ? ctx.tickets.dispatchReceipt(args.ticketId, args.dispatchId) : null;
        if (args.forceNewSubagent && receipt?.mode === "existing_run" && receipt.status === "failed") {
          throw new Error(`轮次 ${receipt.runId} 已失败（failed），本次未重派。请使用新的 dispatchId 重派，或省略 forceNewSubagent 查询原回执。`);
        }
        const consumingReceipt = receipt?.mode === "existing_followup" && receipt.followupId === args.consumeFollowupId;
        if (receipt && !consumingReceipt) return { content: [{ type: "text", text: jsonText({ ...receipt, relayHealth: relayHealth(ctx.storage) }) }] };
        const promptText = args.prompt?.trim() ?? "";
        if (!promptText && args.consumeFollowupId === undefined) {
          throw new Error("未传 consumeFollowupId 时必须提供非空 prompt。");
        }
        const source = args.source ?? "human";
        const result = ctx.geminiTracker.prepareDispatch({
          dispatchId: args.dispatchId,
          ticketId: args.ticketId,
          prompt: promptText,
          isHumanFollowup: source === "human",
          source,
          forceNewSubagent: args.forceNewSubagent,
          consumeFollowupId: args.consumeFollowupId,
        });
        const compact =
          result.mode === "prepared"
            ? {
                mode: "prepared",
                originConversation: result.ticket.originConversation,
                ticketId: result.ticket.id,
                status: result.ticket.status,
                runId: result.run.runId,
                slotType: result.run.slotType,
                invocationMode: result.invocationMode,
                ...(result.invocationMode === "send_message"
                  ? { subagentConversationId: result.subagentConversationId }
                  : { subagentType: result.subagentType, subagentDefinition: result.subagentDefinition, workspaceMode: result.workspaceMode }),
                prompt: result.prompt,
              }
            : {
                mode: "queued_followup",
                ticketId: result.ticket.id,
                status: result.ticket.status,
                followupId: result.followup.id,
                source: result.followup.source,
              };
        return {
          content: [{ type: "text", text: jsonText({ ...compact, relayHealth: relayHealth(ctx.storage), waitStrategy: result.mode === "queued_followup" ? result.followup.waitStrategy : result.run.waitStrategy }) }],
        };
      }
    )
  );

  geminiTools.push(
    server.registerTool(
      "superagent_sync_gemini",
      {
        title: "同步 Gemini 子代理会话、真实目录与执行结果",
        description:
          "绑定 Gemini 会话与真实工作副本（attach），或同步结果并释放槽位（complete / fail）。",
        inputSchema: {
          ticketId: z.string().min(1).describe("Gemini 工单编号"),
          action: z
            .enum(["attach", "complete", "fail"])
            .describe("attach=绑定子代理会话/目录；complete=汇报正常结构化结果；fail=汇报执行失败"),
          runId: z.string().optional().describe("可选：明确指定本次 Run ID"),
          subagentConversationId: z
            .string()
            .optional()
            .describe("Antigravity invoke_subagent 返回的 conversationId"),
          worktreePath: z
            .string()
            .optional()
            .describe("子代理回报的实际隔离工作副本根目录绝对路径（服务端将核验 Git 身份与基准提交）"),
          outcome: z
            .enum(["ready", "needs_input", "blocked", "out_of_scope"])
            .optional()
            .describe("action=complete 时的结构化结论，默认 ready"),
          summary: z.string().optional().describe("action=complete 时的结果摘要；报告就绪时传完整 Markdown 报告"),
          question: z.string().nullable().optional().describe("needs_input / out_of_scope / blocked 时的问题"),
          verificationSummary: z.string().nullable().optional().describe("验证结果摘要"),
          changedFiles: z.array(z.string()).optional().describe("变更文件相对路径列表"),
          errorMessage: z.string().optional().describe("action=fail 时的错误原因"),
          subagentKilled: z
            .boolean()
            .optional()
            .describe("该子代理是否已被销毁（true 则标记为 killed 不可恢复，下次重试须开新 Run）"),
        },
      },
      async (args) => {
        if (args.action === "attach") {
          if (!args.subagentConversationId?.trim()) {
            throw new Error("action=attach 时必须提供 subagentConversationId。");
          }
          const ticket = ctx.geminiTracker.attachSubagent({
            ticketId: args.ticketId,
            runId: args.runId,
            subagentConversationId: args.subagentConversationId,
            worktreePath: args.worktreePath,
          });
          return {
            content: [
              {
                type: "text",
                text: jsonText({
                  ticketId: ticket.id,
                  status: ticket.status,
                  activeRunId: ticket.activeRunId,
                  geminiSubagentId: ticket.geminiSubagentId,
                  geminiSubagentState: ticket.geminiSubagentState,
                  worktreePath: ticket.worktreePath,
                  branchName: ticket.branchName,
                }),
              },
            ],
          };
        }

        const result = ctx.geminiTracker.syncResult({
          ticketId: args.ticketId,
          runId: args.runId,
          subagentConversationId: args.subagentConversationId,
          worktreePath: args.worktreePath,
          outcome: args.outcome,
          summary: args.summary,
          question: args.question,
          verificationSummary: args.verificationSummary,
          changedFiles: args.changedFiles,
          failed: args.action === "fail",
          errorMessage: args.errorMessage,
          subagentKilled: args.subagentKilled,
        });
        ctx.syncEngineTools();
        return {
          content: [
            {
              type: "text",
              text: jsonText({
                ticketId: result.ticket.id,
                status: result.ticket.status,
                geminiSubagentId: result.ticket.geminiSubagentId,
                geminiSubagentState: result.ticket.geminiSubagentState,
                worktreePath: result.ticket.worktreePath,
                branchName: result.ticket.branchName,
                pendingQuestion: result.ticket.pendingQuestion,
                lastError: result.ticket.lastError,
                nextQueuedFollowup: result.nextQueuedFollowup,
              }),
            },
          ],
        };
      }
    )
  );

  function syncGeminiTools(hasEnabledGemini: boolean): boolean {
    const shouldExposeGemini = hasEnabledGemini || ctx.tickets.hasOpenGeminiTicket();
    for (const tool of geminiTools) {
      if (shouldExposeGemini && !tool.enabled) {
        tool.enable();
      } else if (!shouldExposeGemini && tool.enabled) {
        tool.disable();
      }
    }
    return shouldExposeGemini;
  }
  ctx.syncEngineTools = () => {
    syncGeminiTools(ctx.registry.listEnabledProfiles().some(p => p.engine === "gemini_subagent"));
  };
  // Apply initial visibility immediately so disabled engines expose zero tools to the model.
  ctx.syncEngineTools();

  server.registerTool(
    "superagent_wait_ticket",
    {
      title: "等待工单当前轮次结束",
      description:
        "等待 Codex 执行轮次结束。选择 waiter 路径时由单个只读监听者按 runId 每次等待 120 秒。结束后按该 runId 回报状态、待确认问题 pendingQuestion 或错误 lastError，报告就绪时按同一 runId 读取。",
      inputSchema: {
        ticketId: z.string().min(1).describe("工单编号"),
        runId: z.string().min(1).optional().describe("本次派发返回的轮次编号，追问接棒后仍只等待原轮次"),
        timeoutMs: z
          .number()
          .int()
          .min(200)
          .max(MAX_WAIT_MS)
          .optional()
          .describe("最多等待毫秒数，默认 60000，上限 150000"),
        afterEventId: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe("可选：上次返回的 lastEventId，仅拉取此后新增事件，避免重复消耗上下文"),
        includeEvents: z
          .boolean()
          .optional()
          .describe("附带最近三条精简事件，默认仅在失败时附带"),
      },
    },
    async (args, extra) => {
      const timeoutMs = args.timeoutMs ?? 60000;
      const progressToken = extra?._meta?.progressToken;
      let heartbeatTimer: NodeJS.Timeout | undefined;
      if (progressToken !== undefined && extra?.sendNotification) {
        let ticks = 0;
        heartbeatTimer = setInterval(() => {
          ticks += 1;
          void extra
            .sendNotification({
              method: "notifications/progress",
              params: {
                progressToken,
                progress: ticks,
                message: `等待工单 ${args.ticketId} 执行中…`,
              },
            })
            .catch(() => {});
        }, 15000);
      }

      let res: Awaited<ReturnType<typeof ctx.codexRunner.waitForIdle>>;
      try {
        res = await ctx.codexRunner.waitForIdle(args.ticketId, timeoutMs, args.runId);
      } finally {
        if (heartbeatTimer) {
          clearInterval(heartbeatTimer);
        }
      }

      const { ticket, settled, targetRunId } = res;
      const reportOnly = ticket.deliverableKind === "report";
      const target = targetRunId ? ctx.tickets.runConclusion(targetRunId, reportOnly ? 320 : CODE_SUMMARY_LIMIT) : null;
      const status = target?.status === "completed" && target.outcome
        ? mapOutcomeToTicketStatus(target.outcome, ticket.requireReview && ticket.deliverableKind !== "report")
        : target?.status ?? ticket.status;

      let eventFields;
      if (args.includeEvents || (settled && status === "failed" && args.includeEvents !== false)) {
        const events = ctx.tickets.listEventsAfter(ticket.id, args.afterEventId ?? 0, 3, targetRunId ?? undefined);
        eventFields = {
          lastEventId: events.at(-1)?.id ?? args.afterEventId ?? 0,
          recentEvents: events.map(ev => ({
            id: ev.id, kind: ev.kind, msg: ev.message.replace(/\s+/g, " ").trim().slice(0, 120),
          })),
        };
      }

      if (!settled) {
        return {
          content: [
            {
              type: "text",
              text: jsonText({
                settled: false,
                ticketId: ticket.id,
                runId: targetRunId,
                status,
                ...(eventFields ?? {
                  lastEventId: Math.max(args.afterEventId ?? 0, ctx.tickets.latestEventId(ticket.id, targetRunId)),
                }),
              }),
            },
          ],
        };
      }

      if (reportOnly) {
        return { content: [{ type: "text", text: jsonText({
          settled, ticketId: ticket.id, runId: targetRunId, status, latestSummary: target ? target.summary : ticket.latestSummary,
          ...(status === "needs_input" ? { pendingQuestion: target?.question ?? target?.summary } : {}),
          ...(status === "failed" ? { lastError: target ? target.errorMessage : ticket.lastError } : {}), ...eventFields,
        }) }] };
      }

      return {
        content: [
          {
            type: "text",
            text: jsonText({
              settled: true,
              ticketId: ticket.id,
              runId: target?.runId ?? null,
              status,
              worktreePath: ticket.worktreePath,
              branchName: ticket.branchName,
              codexThreadId: ticket.codexThreadId,
              latestSummary: target ? target.summary : ticket.latestSummary,
              verificationSummary: target?.verificationSummary ?? null,
              pendingQuestion: target
                ? target.question ?? (target.outcome === "needs_input" ? target.summary : null)
                : ticket.pendingQuestion,
              lastError: target ? target.errorMessage : ticket.lastError,
              tokenUsage: ticket.tokenUsage,
              delegationsCount: ticket.delegations.length,
              lastEventId: ctx.tickets.latestEventId(ticket.id, targetRunId),
              ...eventFields,
            }),
          },
        ],
      };
    }
  );

  server.registerTool(
    "superagent_list_ticket_changes",
    {
      title: "列出工单全量文件变更",
      description:
        "拉取工单相对 baseCommitSha 的全量变更文件（覆盖已提交、已暂存、未暂存与未跟踪新文件）及快照指纹 snapshotHash，供主调度审核与绑定版本。",
      inputSchema: {
        ticketId: z.string().min(1).describe("工单编号"),
      },
    },
    async (args) => {
      const ticket = ctx.tickets.getTicketOrThrow(args.ticketId);
      if (!ticket.worktreePath || ticket.worktreeCleaned) {
        throw new Error(
          `工单 ${ticket.id} 的 worktree 不存在或已清理（如已交付可查阅分支 ${ticket.deliveredBranch ?? "(无)"} / 提交 ${ticket.deliveredCommitSha ?? "(无)"}）。`
        );
      }
      const snapshot = listTicketChanges(
        ticket.id,
        ticket.worktreePath,
        ticket.baseCommitSha
      );
      return {
        content: [{ type: "text", text: jsonText(snapshot) }],
      };
    }
  );

  server.registerTool(
    "superagent_get_ticket_file_diff",
    {
      title: "分页读取单个工单文件 Diff",
      description:
        "按文件路径和行范围分页读取工单某个变更文件（或未跟踪新文件）的 Diff 内容，避免触发 MCP 1 MiB 结果上限。",
      inputSchema: {
        ticketId: z.string().min(1).describe("工单编号"),
        filePath: z.string().min(1).describe("相对工单 worktree 根的文件路径"),
        offsetLines: z.number().int().min(0).optional().describe("起始行号，默认 0"),
        offsetChars: z.number().int().min(0).optional().describe("行内 UTF-16 偏移，续读时与 nextOffsetLines 一同传回 nextOffsetChars"),
        limitLines: z
          .number()
          .int()
          .min(1)
          .max(400)
          .optional()
          .describe("本次返回最大行数，默认 200"),
      },
    },
    async (args) => {
      const page = ctx.tickets.fileDiff(args, 200);
      return {
        content: [{ type: "text", text: jsonText(page) }],
      };
    }
  );

  server.registerTool(
    "superagent_approve_review",
    {
      title: "审核通过并绑定快照",
      description:
        "主调度完成全量 Diff 审核（确认需求实现、验证通过、代码精简）后调用，绑定具体 snapshotHash 放行工单至 ready。",
      inputSchema: {
        ticketId: z.string().min(1).describe("工单编号"),
        snapshotHash: z
          .string()
          .min(8)
          .describe("审核时从 superagent_list_ticket_changes 获取的 snapshotHash"),
        reviewNote: z
          .string()
          .min(1)
          .describe("简要审核结论（需求、验证、代码精简核查结果）"),
      },
    },
    async (args) => {
      const ticket = ctx.tickets.getTicketOrThrow(args.ticketId);
      if (!ticket.worktreePath || ticket.worktreeCleaned) {
        throw new Error(`工单 ${ticket.id} 的 worktree 不存在或已清理，无法绑定审核快照。`);
      }
      const liveSnapshot = listTicketChanges(
        ticket.id,
        ticket.worktreePath,
        ticket.baseCommitSha
      );
      assertCompleteSnapshot(liveSnapshot);
      if (liveSnapshot.snapshotHash !== args.snapshotHash) {
        throw new Error(
          `工作区已变化：传入快照 ${args.snapshotHash.slice(0, 12)} 与当前实时快照 ${liveSnapshot.snapshotHash.slice(0, 12)} 不一致，请重新审阅后再通过。`
        );
      }
      const updated = ctx.tickets.approveReview(
        ticket.id,
        args.snapshotHash,
        args.reviewNote
      );
      return {
        content: [
          {
            type: "text",
            text: jsonText({
              ticketId: updated.id,
              status: updated.status,
              approvedSnapshotHash: updated.approvedSnapshotHash,
              reviewNote: updated.reviewNote,
            }),
          },
        ],
      };
    }
  );

  server.registerTool("superagent_read_report", {
    title: "读取指定轮次的审查报告",
    description: "读取就绪轮次的 Markdown 和 Artifact 文件名。isLatest 表示读取时是否为最新轮次。仅最新就绪轮次可交付，已交付时返回摘要与原对话 Artifact 地址。",
    inputSchema: {
      ticketId: z.string().min(1),
      runId: z.string().min(1).optional().describe("派发或监听的轮次编号，省略时读取最新轮次"),
    },
  }, async ({ ticketId, runId }) => {
    const report = readReport(ctx, ticketId, runId);
    return { content: [{ type: "text", text: jsonText(report) }] };
  });

  server.registerTool(
    "superagent_finalize_ticket",
    {
      title: "保存工单成果并可选清理 Worktree",
      description:
        "交付代码时保存改动到保留分支并校验提交。交付报告时确认本轮原生 Artifact。可按需清理托管工作副本。",
      inputSchema: {
        ticketId: z.string().min(1).describe("工单编号"),
        reportRunId: z.string().optional().describe("首次交付传最新就绪报告的轮次。已归档时可凭工单号重试清理"),
        reportSummary: z.string().optional().describe("看板上的审查结论"),
        applyToWorkspace: z.boolean().optional().describe("仅在用户明确确认后，将 head / working_tree 代码工单的增量回写目标工作区，默认 false"),
        expectedSnapshotHash: z
          .string()
          .optional()
          .describe("可选：二次校验交付快照指纹，防止交付前发生意外改动"),
        cleanupWorktree: z
          .boolean()
          .optional()
          .describe("交付后清理托管 worktree（默认 false）。报告清理核验基线后的只读副本，代码成果分支保留。"),
      },
    },
    async (args) => {
      const ticket = ctx.tickets.getTicketOrThrow(args.ticketId);
      if (ticket.deliverableKind === "report") {
        if (args.applyToWorkspace) throw new Error("报告工单不能回写主工作区。");
        const summary = z.string().trim().min(1).max(1200).optional().parse(args.reportSummary);
        const result = publishReport(ctx, ticket.id, args.reportRunId, summary, args.cleanupWorktree);
        ctx.syncEngineTools();
        return { content: [{ type: "text", text: jsonText({ id: result.id, status: result.status, reportUri: result.reportUri, worktreeCleaned: result.worktreeCleaned }) }] };
      }
      if (args.reportSummary !== undefined || args.reportRunId !== undefined) {
        throw new Error("reportSummary / reportRunId 仅适用于报告工单（deliverableKind='report'）");
      }
      const result = finalizeCodeTicket(ctx, ticket.id, args);
      if (ticket.engine === "gemini_subagent" && result.status === "archived") ctx.syncEngineTools();
      const alreadyCleaned = (ticket.worktreeCleaned || ticket.status === "archived") && !args.applyToWorkspace;
      return { content: [{ type: "text", text: jsonText(alreadyCleaned ? { ...result, alreadyCleaned } : result) }] };
    }
  );

  server.registerTool(
    "superagent_stop_ticket",
    {
      title: "停止工单执行",
      description: "立即终止指定工单的活跃进程并取消排队中的追问。",
      inputSchema: {
        ticketId: z.string().min(1).describe("工单编号"),
        reason: z.string().optional().describe("停止原因"),
      },
    },
    async (args) => {
      const reason = args.reason?.trim() || "主调度/人工停止工单";
      const existing = ctx.tickets.getTicketOrThrow(args.ticketId);
      if (existing.engine === "gemini_subagent") {
        const res = ctx.geminiTracker.stopTicket(args.ticketId, reason, true);
        ctx.syncEngineTools();
        return {
          content: [
            {
              type: "text",
              text: jsonText({
                ticketId: res.ticket.id,
                status: res.ticket.status,
                geminiSubagentState: res.ticket.geminiSubagentState,
                previousSubagentId: res.previousSubagentId,
                unsavedFilesCount: res.unsavedFilesCount,
                unsavedWorkWarning: res.unsavedWorkWarning,
              }),
            },
          ],
        };
      }
      const updated = await ctx.codexRunner.stop(args.ticketId, reason);
      return {
        content: [
          {
            type: "text",
            text: jsonText({
              ticketId: updated.id,
              status: updated.status,
              lastError: updated.lastError,
            }),
          },
        ],
      };
    }
  );
}
