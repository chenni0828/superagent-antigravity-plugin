import { retryNotifications } from "../notification/outbox.js";
import { retryDeliveryCleanup } from "../ticket/delivery.js";
import { publishReport } from "../ticket/report.js";
import { takeHostOrigin } from "../orchestrator-guard/provenance.js";
import { listWorkflows, readWorkflow } from "../workflow/store.js";
import { cleanupFinalIntegration } from "../workflow/integration.js";
import { issuePanelScope, resolvePanelScope, scopedTicket, type PanelSurface } from "./panel-scope.js";
import { panelEvents } from "./panel-events.js";
import { PanelRevisions } from "./panel-delta.js";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { ALL_REASONING_EFFORTS } from "../registry/defaults.js";
import { CODEX_SPEEDS, WORKER_ENGINES } from "../shared/types.js";
import {
  buildDashboardSnapshot,
  CONSOLE_RESOURCE_URI,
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
  const scopeToken = z.string().uuid();
  const revisions = new PanelRevisions();
  const requireSettings = (token:string) => {
    if (resolvePanelScope(ctx.storage,token).surface === "inline") throw new Error("请从工作台设置维护执行者和运行环境。");
  };
  for (const { name, title, surface } of [
    { name: "superagent_mode_card", title: "SuperAgent 会话模式", surface: "inline" },
    { name: "open_superagent_console", title: "本次会话", surface: "side" },
    { name: "open_superagent_workspace", title: "SuperAgent 流程", surface: "global" },
  ] as const) {
    registerAppTool(server, name, {
      title, description: surface === "global" ? "查看所有仓库的工作流历史" : "显示原对话绑定的 SuperAgent 工作流",
      inputSchema: { selectedTicketId: z.string().optional() },
      _meta: {
        ui: { resourceUri: CONSOLE_RESOURCE_URI, ...(surface === "global" ? { visibility: ["app"] as Array<"app"> } : {}) },
        ...(surface === "inline" ? {} : { "com.google.antigravity/ui": {
          entrypoints: [{ type: surface === "side" ? "aux_pane" : "global", title: "SuperAgent" }]
        } }),
      }
    }, async args => {
      const conversationId = surface === "global" ? null : takeHostOrigin(ctx.storage, name, args)?.conversationId ?? null;
      if (surface !== "global" && !conversationId) return {
        content: [{ type: "text", text: "请在原对话调用 /superagent 并打开会话侧栏。" }],
        structuredContent: { surface, bound: false },
      };
      const scope = { surface: surface as PanelSurface, conversationId };
      const token = issuePanelScope(ctx.storage, scope);
      const flows = surface === "global" ? [] : listWorkflows(ctx.storage, conversationId!, 1);
      const mode = flows[0]?.mode === "enhanced" ? "增强流程" : "初始模式";
      return {
        content: [{ type: "text", text: surface === "global" ? "已打开 SuperAgent 全屏流程。" : "当前会话 · " + mode }],
        structuredContent: { surface, bound: true, scopeToken: token, initialTicketId: args.selectedTicketId, workflows: flows },
      };
    });
  }

  registerAppTool(server, "app_get_dashboard", {
    title: "读取流程、证据与运行环境", inputSchema: {
      scopeToken, selectedTicketId: z.string().optional(), includeChanges: z.boolean().optional(), selectedProfileId: z.string().optional(), revision:z.string().uuid().optional(),
    }, _meta: APP_ONLY_META,
  }, async args => {
    const scope = resolvePanelScope(ctx.storage, args.scopeToken);
    if (scope.surface === "inline") return { content: [], structuredContent: {
      surface: scope.surface, workflows: listWorkflows(ctx.storage, scope.conversationId!, 1),
    } };
    return { content: [], structuredContent: revisions.encode(args.scopeToken,args.revision,buildDashboardSnapshot(ctx,scope,args)) };
  });

  registerAppTool(server, "app_get_panel_events", {
    title: "分页读取流程或工单时间线", inputSchema: {
      scopeToken, kind:z.enum(["flow","ticket"]), id:z.string().min(1), runId:z.string().optional(), milestones:z.boolean().optional(),
      before:z.number().int().positive().optional(), after:z.number().int().nonnegative().optional(),
    }, _meta: APP_ONLY_META,
  }, async args => {
    const page = panelEvents(ctx,resolvePanelScope(ctx.storage,args.scopeToken),args);
    return {content:[],structuredContent:{...page}};
  });

  registerAppTool(server, "app_update_routing_defaults", {
    title: "保存默认派单", inputSchema: {scopeToken,frontend:z.string(),backend:z.string(),search:z.string(),
      reviewCodex:z.string(),reviewGemini:z.string()}, _meta: APP_ONLY_META,
  }, async ({scopeToken: token,...routes}) => {
    requireSettings(token);
    return {content:[],structuredContent:{routingDefaults:ctx.registry.updateRoutingDefaults(routes)}};
  });

  registerAppTool(server, "app_get_check_evidence", {
    title: "查看已核验的命令与输出", inputSchema: {scopeToken,flowId:z.string().uuid(),itemId:z.string(),checkId:z.string()}, _meta: APP_ONLY_META,
  }, async args => {
    const scope = resolvePanelScope(ctx.storage,args.scopeToken);
    const flow = readWorkflow(ctx.storage,args.flowId);
    if (scope.surface === "inline" || scope.surface !== "global" && flow.conversationId !== scope.conversationId)
      throw new Error("验证记录不在此视图的范围内。");
    const item = flow.items.find(i=>i.id === args.itemId);
    const check = item?.checkResults.find(c=>c.id === args.checkId);
    if (!item || !check?.eventId || !check.runId || ![item.runId,item.reviewRunId,item.verifierRunId].includes(check.runId))
      throw new Error("此项没有已核验的命令证据。");
    const record = ctx.storage.db.prepare(`SELECT command,exit_code AS exitCode,output_excerpt AS output,
      run_id AS runId,event_id AS eventId FROM command_evidence WHERE event_id=? AND run_id=?`).get(check.eventId,check.runId);
    if (!record) throw new Error("对应轮次的验证记录不存在。");
    return {content:[],structuredContent:record};
  });

  registerAppTool(server, "app_retry_integration_cleanup", {
    title: "安全重试集成工作副本回收", inputSchema: {scopeToken,flowId:z.string().uuid()}, _meta: APP_ONLY_META,
  }, async args => {
    const scope = resolvePanelScope(ctx.storage,args.scopeToken);
    const flow = readWorkflow(ctx.storage,args.flowId,0);
    if (scope.surface === "inline" || scope.surface !== "global" && flow.conversationId !== scope.conversationId)
      throw new Error("流程不在当前视图范围内。");
    if (!flow.integration || flow.integration.state === "active") throw new Error("保留待终验的集成副本。");
    cleanupFinalIntegration(ctx.storage,flow.id,flow.workspaceRoot);
    const result = readWorkflow(ctx.storage,flow.id,0).integration;
    if (result?.cleanupError) throw new Error(result.cleanupError);
    return {content:[{type:"text",text:"集成副本已回收。"}]};
  });

  registerAppTool(server, "app_retry_cleanup", {
    title: "安全重试资源回收", inputSchema: { scopeToken, ticketId: z.string() }, _meta: APP_ONLY_META,
  }, async args => {
    scopedTicket(ctx, resolvePanelScope(ctx.storage, args.scopeToken), args.ticketId);
    const existing = ctx.tickets.getTicketOrThrow(args.ticketId);
    const ticket = existing.deliverableKind === "report" && existing.status === "archived" && existing.reportUri
      ? publishReport(ctx, args.ticketId, undefined, undefined, true)
      : await retryDeliveryCleanup(ctx, args.ticketId);
    return { content: [{ type: "text", text: ticket.cleanupError ?? "回收检查已完成" }] };
  });

  registerAppTool(server, "app_retry_notifications", {
    title: "重试本视图通知", inputSchema: { scopeToken }, _meta: APP_ONLY_META,
  }, async args => {
    const scope = resolvePanelScope(ctx.storage, args.scopeToken);
    if (scope.surface === "inline") throw new Error("请在运行环境页重试通知。");
    const count = retryNotifications(ctx.storage, Date.now(), scope.conversationId ?? undefined);
    return { content: [{ type: "text", text: "已重试 " + count + " 项通知" }] };
  });

  registerAppTool(
    server,
    "app_probe_codex",
    {
      title: "重新探测本机 Codex CLI",
      description: "扫描 PATH 与本机常见安装目录，校验 CLI 版本并刷新模型目录。",
      inputSchema: {scopeToken},
      _meta: APP_ONLY_META,
    },
    async ({scopeToken: token}) => {
      requireSettings(token);
      const modelCatalogStatus = await ctx.codexRunner.ensureModelCatalog(true);
      const probe = ctx.codexRunner.getCachedProbe();
      return {
        content: [
          {
            type: "text",
            text: probe.ready
              ? `已检测 Codex CLI · ${probe.version}`
              : probe.error ?? "未检测到 Codex CLI",
          },
        ],
        structuredContent: { ...probe, modelCatalogStatus },
      };
    }
  );

  registerAppTool(
    server,
    "app_probe_dsh",
    {
      title: "检测 DSH 与当前模型目录",
      description: "检测本机 DSH 版本，通过 ACP 查询实际目录。",
      inputSchema: {scopeToken},
      _meta: APP_ONLY_META,
    },
    async ({scopeToken: token}) => {
      requireSettings(token);
      const health = await ctx.dshRunner.ensureCatalog(true);
      return {
        content: [{ type: "text", text: health.error ?? `DSH ${health.version} · ${health.modelCatalog.length} 个模型` }],
        structuredContent: { ...health },
      };
    }
  );

  async function validateDshModel(model: string | undefined) {
    if (!model?.trim()) return;
    const health = await ctx.dshRunner.ensureCatalog();
    if (!health.modelCatalog.some(item => item.id === model.trim()))
      throw new Error(health.error || "所选 DSH 模型不在当前目录中。");
  }

  registerAppTool(
    server,
    "app_select_codex_candidate",
    {
      title: "从探测白名单切换 Codex 二进制",
      description:
        "仅允许在服务端已探测验证的候选路径或空值（自动选择最新版本）之间切换，防止任意可执行路径注入。",
      inputSchema: {
        scopeToken,
        candidatePath: z.string(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      requireSettings(args.scopeToken);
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
        "设置执行者启用状态、模型或宿主档位、职责、工作空间和执行指令。",
      inputSchema: {
        scopeToken,
        id: z.string().min(1),
        name: z.string().min(1).optional(),
        enabled: z.boolean().optional(),
        model: z.string().optional(),
        reasoningEffort: REASONING_EFFORT_ENUM.nullable().optional(),

        codingGuidelines: z.string().optional(),

        routingHint: z.string().optional(),
        workspaceMode: z.enum(["share", "branch"]).optional(),
        writable: z.boolean().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const { id, scopeToken:token, ...patch } = args;
      requireSettings(token);
      const existing = ctx.registry.getProfile(id);
      if (existing?.engine === "codex_cli") {
        await ctx.codexRunner.ensureModelCatalog();
      }
      if (existing?.engine === "dsh_cli" && patch.model !== existing.model) await validateDshModel(patch.model);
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
      description: "新增 Codex CLI、Gemini 原生子代理或 DeepSeek DSH 执行者配置。",
      inputSchema: {
        scopeToken,
        id: z.string().min(2).max(32),
        name: z.string().min(1),
        engine: z.enum(WORKER_ENGINES),
        enabled: z.boolean().optional(),
        model: z.string().optional(),
        reasoningEffort: REASONING_EFFORT_ENUM.nullable().optional(),

        codingGuidelines: z.string().optional(),

        routingHint: z.string().optional(),
        workspaceMode: z.enum(["share", "branch"]).optional(),
        writable: z.boolean().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async ({scopeToken:token,...args}) => {
      requireSettings(token);
      if (args.engine === "codex_cli") {
        await ctx.codexRunner.ensureModelCatalog();
      }
      if (args.engine === "dsh_cli") await validateDshModel(args.model);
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
        scopeToken,
        id: z.string().min(1),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      requireSettings(args.scopeToken);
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
        scopeToken,
        ticketId: z.string().min(1),
        filePath: z.string().min(1),
        offsetLines: z.number().int().min(0).optional(),
        offsetChars: z.number().int().min(0).optional(),
        limitLines: z.number().int().min(1).max(300).optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      scopedTicket(ctx, resolvePanelScope(ctx.storage, args.scopeToken), args.ticketId);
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
        scopeToken,
        codexSpeed: z.enum(CODEX_SPEEDS).optional(),
        codexSandbox: z.enum(["workspace-write", "read-only"]).optional(),
        codexNetworkAccess: z.boolean().optional(),
        defaultWorkspaceRoot: z.string().optional(),
        maxNormalConcurrency: z.number().int().min(1).max(10).optional(),
        maxFollowupConcurrency: z.number().int().min(0).max(5).optional(),

        autoRelayOnComplete: z.boolean().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async ({scopeToken:token,...args}) => {
      requireSettings(token);
      const updated = ctx.registry.updateConfig(args);
      return {
        content: [{ type: "text", text: "ok" }],
        structuredContent: updated as unknown as Record<string, unknown>,
      };
    }
  );

  registerAppTool(server, "app_ticket_action", {
    title: "停止当前轮次", inputSchema: {
      scopeToken, ticketId: z.string(), action: z.literal("stop"), expectedRunId: z.string().nullable(), expectedStatus: z.enum(["running", "queued"]),
    }, _meta: APP_ONLY_META,
  }, async args => {
    const ticket = scopedTicket(ctx, resolvePanelScope(ctx.storage, args.scopeToken), args.ticketId);
    if (ticket.status !== args.expectedStatus || ticket.activeRunId !== args.expectedRunId)
      throw new Error("工单已进入其他状态，请刷新后核对轮次。");
    if (ticket.status === "queued") {
      ctx.tickets.stopTicket(ticket.id, "面板取消排队", { expectedStatus: "queued", expectedRunId: null, markGeminiKilled: false });
    } else if (ticket.engine === "gemini_subagent") {
      throw new Error("请在原对话由主调度停止宿主子代理。");
    } else {
      const runner = ticket.engine === "dsh_cli" ? ctx.dshRunner : ctx.codexRunner;
      await runner.stop(ticket.id, "面板停止当前轮次");
    }
    ctx.syncEngineTools();
    return { content: [{ type: "text", text: "已停止 " + ticket.id }] };
  });
}
