import fs from "node:fs";
import path from "node:path";
import { relayHealth } from "../notification/outbox.js";
import { claimWait, getWaitToken } from "../notification/waiter.js";
import { takeHostOrigin } from "../orchestrator-guard/provenance.js";
import { readReport } from "../ticket/report.js";
import { mapOutcomeToTicketStatus } from "../ticket/state-machine.js";
import { CODE_SUMMARY_LIMIT } from "../ticket/service.js";
import { MAX_WAIT_MS } from "../worker-codex/runner.js";
import type { McpServer, RegisteredTool } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  routingProfile,
} from "../registry/defaults.js";
import { inspectWorkspaceGitState } from "../workspace/git-state.js";
import { listFrozenChanges, listTicketChanges } from "../workspace/diff.js";
import {
  previewText,
  type SuperAgentAppContext,
} from "./context.js";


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
      const origin = takeHostOrigin(ctx.storage, "superagent_get_state", args);
      if (!origin) throw new Error("请在原主对话读取调度状态。");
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
        args.includeAllWorkspaces ? undefined : scope, args.includeArchived ?? false, pageSize + 1, offset, origin.conversationId
      );
      const hasMore = tickets.length > pageSize;
      if (hasMore) tickets.pop();
      const selected = args.selectedTicketId ? ctx.tickets.getTicket(args.selectedTicketId) : null;
      const visibleIds = new Set(tickets.map(ticket => ticket.id));
      if (selected && selected.originConversation !== origin.conversationId) throw new Error("工单不在当前会话范围内。");
      if (selected) visibleIds.add(selected.id);
      const compact: Record<string, unknown> = {
        generatedAt: new Date().toISOString(),
        orchestratorReadOnly: config.orchestratorReadOnly,
        codexNetworkAccess: config.codexSandbox === "workspace-write" && config.codexNetworkAccess,
        autoRelayOnComplete: config.autoRelayOnComplete,
        relayHealth: relayHealth(ctx.storage, Date.now(), origin.conversationId),
        workspaceGitState,
        codexProbe: {
          ready: codexProbe.ready,
          selectedPath: codexProbe.selectedPath,
          version: codexProbe.version,
          error: codexProbe.error,
        },
        dshHealth: args.includeModelCatalog ? await ctx.dshRunner.ensureCatalog() : ctx.dshRunner.getHealth(),
        slotUsage: ctx.tickets.getSlotUsage(config),
        enabledEngines,
        enabledProfiles: enabledProfiles.map(routingProfile),
        routingDefaults: ctx.registry.getRoutingDefaults(),
        ...(exposeGemini
          ? {
              extensionGuides: {
                gemini_subagent: "skills/superagent/references/gemini-worker.md",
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

  function ticketFromOrigin(name: string, args: {ticketId: string}) {
    const ticket = ctx.tickets.getTicketOrThrow(args.ticketId);
    const origin = takeHostOrigin(ctx.storage, name, args);
    if (!origin || ticket.originConversation !== origin.conversationId) throw new Error("请在工单的原主对话操作。");
    return ticket;
  }

  const geminiTools: RegisteredTool[] = [];

  geminiTools.push(
    server.registerTool(
      "superagent_dispatch_gemini",
      {
        title: "准备并领取 Gemini 原生子代理工单槽位",
        description:
          "领取共享槽位，返回唤醒或新建 Gemini 子代理所需的参数与提示词。",
        inputSchema: {
          dispatchId: z.string().trim().min(1).max(160).describe("当前计划项原始派发回执的编号"),
          ticketId: z.string().min(1).describe("Gemini 工单编号"),
          prompt: z.string().min(1).describe("原样使用流程派发回执中的指令"),
          forceNewSubagent: z.literal(true).optional().describe("每项使用独立的新会话"),
        },
      },
      async (args) => {
        const ticket = ticketFromOrigin("superagent_dispatch_gemini", args);
        const allowed = ctx.storage.db.prepare(`SELECT k.value_json FROM workflow_assignments a
          JOIN workflows f ON f.id=a.flow JOIN kv_settings k ON k.key='native-prompt:'||a.id
          WHERE a.id=? AND a.retired=0 AND a.released=0 AND f.question IS NULL AND f.state IN ('planning','active')`).get(ticket.dispatchId);
        if (!allowed || args.dispatchId !== ticket.dispatchId || args.prompt !== JSON.parse(String(allowed.value_json)) ||
            ticket.status === "stopped") throw new Error("请使用当前计划项的原始派发回执。");
        const receipt = ctx.geminiTracker.prepareDispatch(ticket, args.dispatchId, args.prompt);
        return { content: [{ type: "text", text: jsonText({
          ...receipt, waitToken: getWaitToken(ctx.storage, receipt.runId),
          relayHealth: relayHealth(ctx.storage, Date.now(), ticket.originConversation ?? undefined),
        }) }] };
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
          runId: z.string().min(1).describe("派发回执中的轮次编号"),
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
          useReportFile: z.boolean().optional().describe("读取本轮 prepared 回执中固定位置的完整 Markdown Artifact"),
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
        const bound = ticketFromOrigin("superagent_sync_gemini", args);
        let summary = args.summary;
        if (args.useReportFile) {
          const run = ctx.tickets.getRun(args.runId);
          if (args.action !== "complete" || run?.ticketId !== bound.id) throw new Error("报告文件须对应当前工单的完成回执。");
          const origin = ctx.storage.db.prepare("SELECT artifact_directory FROM tickets WHERE id=?").get(bound.id);
          if (typeof origin?.artifact_directory !== "string") throw new Error("缺少宿主 Artifact 目录。");
          const file = path.join(fs.realpathSync(origin.artifact_directory),bound.id+"-"+run.runId+"-source.md");
          if (!fs.lstatSync(file).isFile() || fs.realpathSync(file)!==file) throw new Error("报告须为本轮 Artifact 目录中的普通文件。");
          summary = fs.readFileSync(file,"utf8");
        }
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
          summary,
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
        "等待本机执行轮次结束。选择 waiter 路径时由单个只读监听者按 runId 每次等待 120 秒。结束后按该 runId 回报状态、待确认问题 pendingQuestion 或错误 lastError，报告就绪时按同一 runId 读取。",
      inputSchema: {
        ticketId: z.string().min(1).describe("工单编号"),
        runId: z.string().min(1).describe("派发回执中的轮次编号"),
        waitToken: z.string().uuid().optional().describe("只读监听者使用派发回执中的令牌，原主对话可省略"),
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
      const origin = takeHostOrigin(ctx.storage, "superagent_wait_ticket", args);
      if (!origin) throw new Error("缺少监听会话的宿主来源。");
      claimWait(ctx.storage,args.ticketId,args.runId,origin.conversationId,args.waitToken);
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
        const cursor = ctx.tickets.latestEventId(ticket.id,targetRunId);
        const progressUnchanged = args.afterEventId !== undefined && cursor === args.afterEventId;
        return {
          content: [
            {
              type: "text",
              text: jsonText({
                settled: false,
                progressUnchanged,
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
              pendingQuestion: status === "needs_input" ? target?.question ?? ticket.pendingQuestion : null,
              handlingReason: status === "blocked" || status === "out_of_scope" ? target?.question ?? target?.summary : null,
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
      const ticket = ticketFromOrigin("superagent_list_ticket_changes", args);
      if (ticket.deliveryIsCurrent && ticket.deliveredCommitSha && ticket.deliveredSnapshotHash) {
        const snapshot = listFrozenChanges(ticket.id, ticket.workspaceRoot, ticket.baseCommitSha, ticket.deliveredCommitSha, ticket.deliveredSnapshotHash);
        return { content: [{ type: "text", text: jsonText(snapshot) }] };
      }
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
      ticketFromOrigin("superagent_get_ticket_file_diff", args);
      const page = ctx.tickets.fileDiff(args, 200);
      return {
        content: [{ type: "text", text: jsonText(page) }],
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
  }, async args => {
    ticketFromOrigin("superagent_read_report", args);
    const report = readReport(ctx, args.ticketId, args.runId);
    return { content: [{ type: "text", text: jsonText(report) }] };
  });

  server.registerTool(
    "superagent_stop_ticket",
    {
      title: "停止工单执行",
      description: "立即终止指定工单的活跃进程并取消排队中的追问。",
      inputSchema: {
        ticketId: z.string().min(1).describe("工单编号"),
        reason: z.string().optional().describe("停止原因"),
        terminatedSubagentId: z.string().min(1).optional().describe("由宿主终止的原生子会话编号"),
      },
    },
    async (args) => {
      const reason = args.reason?.trim() || "主调度/人工停止工单";
      const existing = ticketFromOrigin("superagent_stop_ticket", args);
      if (existing.engine === "gemini_subagent") {
        if (existing.geminiSubagentState === "running" && existing.geminiSubagentId &&
            existing.geminiSubagentId !== args.terminatedSubagentId) {
          throw new Error("请先由宿主终止正在执行的子会话，再以 terminatedSubagentId 确认。");
        }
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
      const runner = existing.engine === "dsh_cli" ? ctx.dshRunner : ctx.codexRunner;
      const updated = await runner.stop(args.ticketId, reason);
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
