import { retryNotifications } from "../notification/outbox.js";
import { executeLifecycle, previewLifecycle } from "../ticket/lifecycle.js";
import { setSessionReadOnlyBypass, retireOldSessions } from "../orchestrator-guard/guard.js";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { ALL_REASONING_EFFORTS } from "../registry/defaults.js";
import { CODEX_SPEEDS } from "../shared/types.js";
import {
  buildDashboardSnapshot,
  CONSOLE_RESOURCE_URI,
  previewText,
  type SuperAgentAppContext,
} from "./context.js";

const APP_ONLY_META = {
  ui: {
    resourceUri: CONSOLE_RESOURCE_URI,
    visibility: ["app"] as Array<"app" | "model">,
  },
};

const REASONING_EFFORT_ENUM = z.enum(ALL_REASONING_EFFORTS);

export function registerAppOnlyTools(
  server: McpServer,
  ctx: SuperAgentAppContext
): void {
  registerAppTool(
    server,
    "app_get_dashboard",
    {
      title: "刷新看板快照",
      description: "控制台面板轮询工单状态、并发槽位、日志与变更文件。",
      inputSchema: {
        selectedTicketId: z.string().optional(),
        profileSettings: z.boolean().optional(),
        settings: z.boolean().optional(),
        history: z.enum(["ended", "archived"]).optional(),
        historyQuery: z.string().optional(),
        offset: z.number().int().nonnegative().optional(),
        includeDefaultDetail: z.boolean().optional(),
        includeChanges: z.boolean().optional(),
        dispatchIds: z.array(z.string()).optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const snapshot = await buildDashboardSnapshot(ctx, args?.selectedTicketId, {
        includeDefaultDetail: args?.includeDefaultDetail,
        includeChanges: args?.includeChanges,
        profileSettings: args.profileSettings,
        settings: args.settings, history: args.history, historyQuery: args.historyQuery, offset: args.offset,
        cachedCatalog: true,
        dispatchIds: args?.dispatchIds,
      });
      return {
        content: [{ type: "text", text: "ok" }],
        structuredContent: snapshot as unknown as Record<string, unknown>,
      };
    }
  );

  registerAppTool(
    server,
    "app_list_ticket_followups",
    {
      title: "查看工单排队追问",
      inputSchema: { ticketId: z.string().min(1) },
      _meta: APP_ONLY_META,
    },
    async ({ ticketId }) => {
      ctx.tickets.getTicketOrThrow(ticketId);
      const followups = [...ctx.tickets.listQueuedFollowups(ticketId), ...ctx.tickets.listFailedFollowups(ticketId)]
        .map(({ id, source, createdAt, updatedAt, status, runId, deliveryError, prompt }) => ({
          id, source, createdAt, updatedAt, status, runId, deliveryError, promptPreview: previewText(prompt) ?? "",
        }));
      return { content: [{ type: "text", text: "ok" }], structuredContent: { followups } };
    }
  );

  const lifecycleInput = { ticketId: z.string(), action: z.enum(["archive", "delete"]) };
  registerAppTool(server, "app_preview_ticket_cleanup", {
    title: "预览归档或删除", inputSchema: lifecycleInput, _meta: APP_ONLY_META,
  }, async ({ ticketId, action }) => ({ content: [], structuredContent: previewLifecycle(ctx, ticketId, action) }));
  registerAppTool(server, "app_confirm_ticket_cleanup", {
    title: "确认归档或删除", inputSchema: { ...lifecycleInput, token: z.string().min(1), discard: z.boolean().optional(), deleteBranch: z.boolean().optional() }, _meta: APP_ONLY_META,
  }, async ({ ticketId, action, ...options }) => {
    const result = executeLifecycle(ctx, ticketId, action, options);
    ctx.syncEngineTools();
    return { content: [], structuredContent: result };
  });
  registerAppTool(server, "app_clean_sessions", { title: "清理过期会话", inputSchema: {}, _meta: APP_ONLY_META }, async () => {
    const active = ctx.storage.db.prepare("SELECT DISTINCT origin_conversation FROM tickets WHERE status NOT IN ('archived','stopped')").all();
    return { content: [], structuredContent: { count: retireOldSessions(ctx.storage.dataDir, new Set(active.map(row => String(row.origin_conversation)))) } };
  });

  registerAppTool(server, "app_retry_notifications", {
    title: "立即重试回推", inputSchema: {}, _meta: APP_ONLY_META,
  }, async () => ({ content: [], structuredContent: { accepted: retryNotifications(ctx.storage) } }));

  registerAppTool(server, "app_set_session_bypass", {
    title: "临时放行或恢复会话只读",
    inputSchema: { conversationId: z.string().min(1), bypass: z.boolean() }, _meta: APP_ONLY_META,
  }, async ({ conversationId, bypass }) => {
    setSessionReadOnlyBypass(ctx.storage.dataDir, conversationId, bypass);
    return { content: [{ type: "text", text: "ok" }] };
  });

  registerAppTool(
    server,
    "app_get_dispatch_status",
    {
      title: "查询当前面板的派单回执",
      inputSchema: { dispatchIds: z.array(z.string()) },
      _meta: APP_ONLY_META,
    },
    async ({ dispatchIds }) => {
      return {
        content: [{ type: "text", text: "ok" }],
        structuredContent: {
          updates: ctx.tickets.listDispatchUpdates(dispatchIds),
        },
      };
    }
  );

  registerAppTool(
    server,
    "app_probe_codex",
    {
      title: "重新探测本机 Codex CLI",
      description: "扫描 PATH 与本机常见安装目录，校验 CLI 版本并刷新模型目录。",
      inputSchema: {},
      _meta: APP_ONLY_META,
    },
    async () => {
      const modelCatalogStatus = await ctx.codexRunner.ensureModelCatalog(true);
      const probe = ctx.codexRunner.getCachedProbe();
      return {
        content: [
          {
            type: "text",
            text: probe.ready
              ? `Codex CLI 就绪: ${probe.version}`
              : probe.error ?? "未检测到 Codex CLI",
          },
        ],
        structuredContent: { ...probe, modelCatalogStatus },
      };
    }
  );

  registerAppTool(
    server,
    "app_select_codex_candidate",
    {
      title: "从探测白名单切换 Codex 二进制",
      description:
        "仅允许在服务端已探测验证的候选路径或空值（自动选择最新版本）之间切换，防止任意可执行路径注入。",
      inputSchema: {
        candidatePath: z.string(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const candidates = await ctx.codexRunner.scanCodexCandidates();
      const allowedPaths = candidates.map((c) => c.path);
      const updatedConfig = ctx.registry.updateConfig(
        { codexExecutable: args.candidatePath.trim() },
        {
          allowExecutableUpdate: true,
          allowedVerifiedPaths: allowedPaths,
        }
      );
      const modelCatalogStatus = await ctx.codexRunner.ensureModelCatalog(true, candidates);
      const refreshedProbe = ctx.codexRunner.getCachedProbe();
      return {
        content: [{ type: "text", text: "ok" }],
        structuredContent: {
          config: updatedConfig,
          codexProbe: refreshedProbe,
          modelCatalogStatus,
        },
      };
    }
  );

  registerAppTool(
    server,
    "app_save_profile",
    {
      title: "更新执行者配置",
      description:
        "启用/禁用执行者、选择 Codex 模型、设置独立推理档位与子代理开关、编辑路由提示词。",
      inputSchema: {
        id: z.string().min(1),
        name: z.string().min(1).optional(),
        enabled: z.boolean().optional(),
        model: z.string().optional(),
        reasoningEffort: REASONING_EFFORT_ENUM.nullable().optional(),
        allowSubagents: z.boolean().optional(),
        requireReview: z.boolean().optional(),
        codingGuidelines: z.string().optional(),
        strictAntiDefensive: z.boolean().optional().describe("过渡兼容，请使用 codingGuidelines"),
        routingHint: z.string().optional(),
        workspaceMode: z.enum(["share", "branch"]).optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const { id, ...patch } = args;
      const existing = ctx.registry.getProfile(id);
      if (existing?.engine === "codex_cli") {
        await ctx.codexRunner.ensureModelCatalog();
      }
      const updated = ctx.registry.updateProfile(id, patch);
      ctx.syncEngineTools();
      return {
        content: [{ type: "text", text: `已保存 ${updated.id}` }],
        structuredContent: updated as unknown as Record<string, unknown>,
      };
    }
  );

  registerAppTool(
    server,
    "app_create_profile",
    {
      title: "新建执行者配置",
      description: "新增自定义 Codex CLI 或 Gemini 原生子代理执行者配置。",
      inputSchema: {
        id: z.string().min(2).max(32),
        name: z.string().min(1),
        engine: z.enum(["codex_cli", "gemini_subagent"]),
        enabled: z.boolean().optional(),
        model: z.string().optional(),
        reasoningEffort: REASONING_EFFORT_ENUM.nullable().optional(),
        allowSubagents: z.boolean().optional(),
        requireReview: z.boolean().optional(),
        codingGuidelines: z.string().optional(),
        strictAntiDefensive: z.boolean().optional().describe("过渡兼容，请使用 codingGuidelines"),
        routingHint: z.string().optional(),
        workspaceMode: z.enum(["share", "branch"]).optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      if (args.engine === "codex_cli") {
        await ctx.codexRunner.ensureModelCatalog();
      }
      const created = ctx.registry.createProfile(args);
      ctx.syncEngineTools();
      return {
        content: [{ type: "text", text: `已创建执行者 ${created.id}` }],
        structuredContent: created as unknown as Record<string, unknown>,
      };
    }
  );

  registerAppTool(
    server,
    "app_delete_profile",
    {
      title: "删除执行者配置",
      description: "移除指定的执行者配置（至少保留一个执行者）。",
      inputSchema: {
        id: z.string().min(1),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const res = ctx.registry.deleteProfile(args.id);
      ctx.syncEngineTools();
      return {
        content: [{ type: "text", text: `已删除执行者 ${res.deletedId}` }],
        structuredContent: res as unknown as Record<string, unknown>,
      };
    }
  );

  registerAppTool(
    server,
    "app_get_file_diff",
    {
      title: "面板分页查看文件 Diff",
      description: "在控制台工单详情中分页读取单个变更文件的 Diff。",
      inputSchema: {
        ticketId: z.string().min(1),
        filePath: z.string().min(1),
        offsetLines: z.number().int().min(0).optional(),
        offsetChars: z.number().int().min(0).optional(),
        limitLines: z.number().int().min(1).max(300).optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const page = ctx.tickets.fileDiff(args, 160);
      return {
        content: [{ type: "text", text: "ok" }],
        structuredContent: page as unknown as Record<string, unknown>,
      };
    }
  );

  registerAppTool(
    server,
    "app_update_settings",
    {
      title: "更新全局运行设置",
      description: "更新新建 Codex 工单的速度、沙箱与联网设置、默认工作区路径及并发上限。",
      inputSchema: {
        codexSpeed: z.enum(CODEX_SPEEDS).optional(),
        codexSandbox: z.enum(["workspace-write", "read-only"]).optional(),
        codexNetworkAccess: z.boolean().optional(),
        defaultWorkspaceRoot: z.string().optional(),
        maxNormalConcurrency: z.number().int().min(1).max(10).optional(),
        maxFollowupConcurrency: z.number().int().min(0).max(5).optional(),
        orchestratorReadOnly: z.boolean().optional(),
        autoRelayOnComplete: z.boolean().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const updated = ctx.registry.updateConfig(args);
      return {
        content: [{ type: "text", text: "ok" }],
        structuredContent: updated as unknown as Record<string, unknown>,
      };
    }
  );

  registerAppTool(
    server,
    "app_ticket_action",
    {
      title: "面板工单快捷操作",
      description: "在控制台直接停止工单或向已有 Codex 工单发送人工追问/恢复。",
      inputSchema: {
        ticketId: z.string().min(1),
        action: z.enum(["stop", "followup", "replay_followup"]),
        followupId: z.number().int().positive().optional(),
        expectedStatus: z.literal("queued").optional().describe("取消等待时校验工单仍在排队"),
        prompt: z.string().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      if (args.action === "replay_followup") {
        if (!args.followupId) throw new Error("请指定要重放的 followupId");
        ctx.tickets.requeueFailedFollowup(args.ticketId, args.followupId);
        ctx.codexRunner.drainQueuedFollowups();
        return { content: [{ type: "text", text: "已重新排队" }] };
      }
      if (args.action === "stop") {
        if (args.expectedStatus === "queued") {
          const ticket = ctx.tickets.stopTicket(args.ticketId, "控制台取消等待", {
            expectedStatus: args.expectedStatus, markGeminiKilled: false,
          });
          ctx.syncEngineTools();
          return { content: [{ type: "text", text: `已取消 ${ticket.id} 的等待` }], structuredContent: { ticket: { id: ticket.id, status: ticket.status } } };
        }
        const existing = ctx.tickets.getTicketOrThrow(args.ticketId);
        if (existing.engine === "gemini_subagent") {
          if (existing.status === "running") {
            throw new Error(
              `安全限制：运行中的 Gemini 子代理 (${existing.geminiSubagentId ?? "未登记"}) 无法由后台 MCP 直接终止。为避免子代理继续后台改代码，请在对话侧栏让主调度先调用 manage_subagents(kill) 终止后再调用 superagent_stop_ticket。`
            );
          }
          const stopped = ctx.geminiTracker.stopTicket(
            args.ticketId,
            "控制台停止 Gemini 工单",
            true
          );
          ctx.syncEngineTools();
          return {
            content: [{ type: "text", text: `已停止 ${stopped.ticket.id}` }],
            structuredContent: { ticketId: stopped.ticket.id, unsavedWorkWarning: stopped.unsavedWorkWarning },
          };
        }
        const ticket = await ctx.codexRunner.stop(args.ticketId, "控制台人工停止工单");
        return {
          content: [{ type: "text", text: `已停止 ${ticket.id}` }],
          structuredContent: { ticket: { id: ticket.id, status: ticket.status } },
        };
      }
      const promptText = args.prompt?.trim();
      if (!promptText) {
        throw new Error("追问内容不能为空");
      }
      await ctx.codexRunner.ensureModelCatalog();
      const res = ctx.codexRunner.dispatch({
        ticketId: args.ticketId,
        prompt: promptText,
        isHumanFollowup: true,
        source: "human",
      });
      return {
        content: [{ type: "text", text: `已提交追问 (${res.mode})` }],
        structuredContent: { mode: res.mode, ticketId: res.ticket.id, ...(res.mode === "started" ? { runId: res.run.runId } : { followupId: res.followup.id }) },
      };
    }
  );
}
