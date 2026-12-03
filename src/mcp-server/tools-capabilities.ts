import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { takeHostOrigin } from "../orchestrator-guard/provenance.js";
import { assertGitRepo } from "../workspace/worktree.js";
import { capabilityNames, probeWorkerCapabilities } from "../worker-codex/capabilities.js";
import type { SuperAgentAppContext } from "./context.js";

export function registerCapabilityTools(server: McpServer, ctx: SuperAgentAppContext) {
  server.registerTool("superagent_probe_capabilities", {
    description: "原对话在派单前探测执行者的工具链、缓存或原生检索能力。只探测计划项实际需要的能力。",
    inputSchema: { workspaceRoot: z.string().min(1), profileId: z.string().min(1), sandbox: z.enum(["read-only","workspace-write"]),
      capabilities: z.array(z.enum(capabilityNames)).min(1).max(capabilityNames.length) },
  }, async args => {
    const origin = takeHostOrigin(ctx.storage, "superagent_probe_capabilities", args);
    if (!origin) throw new Error("请从原主对话探测执行环境。");
    const profile = ctx.registry.getProfile(args.profileId);
    if (profile?.enabled && profile.engine === "dsh_cli") {
      if (args.sandbox !== "read-only" || args.capabilities.some(item => item !== "search"))
        throw new Error("当前 DSH 只接受只读搜索能力探测。");
      await ctx.dshRunner.assertCapability(profile.model, "search");
      return { content: [{ type: "text", text: "DSH ACP 与所选模型已就绪。账号搜索权限与实际 web_search 调用将在工单中核验。" }] };
    }
    if (!profile?.enabled || profile.engine !== "codex_cli") throw new Error("请选择已启用的执行者；原生子代理的能力由实际报告核验。");
    const repo = assertGitRepo(args.workspaceRoot);
    const cli = await ctx.codexRunner.probeAvailableCli();
    if (!cli.selectedPath) throw new Error(cli.error || "未找到 Codex CLI。");
    if (args.sandbox === "workspace-write" && ctx.registry.getConfig().codexSandbox === "read-only") throw new Error("当前执行环境配置为只读。");
    const observations = await probeWorkerCapabilities(ctx.storage, cli.selectedPath, profile.id, repo.repoRoot, origin.conversationId, args.sandbox, args.capabilities);
    return { content: [{ type: "text", text: JSON.stringify(observations) }] };
  });
}
