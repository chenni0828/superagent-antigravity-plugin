import type { CodexSpeed, ReasoningEffort } from "../shared/types.js";

export interface CodexSpawnSpec {
  command: string;
  args: string[];
  cwd: string;
  shell: false;
  windowsVerbatimArguments?: boolean;
  codexArgs: string[];
  executableKind: "exe" | "cmd" | "other";
}

export type SubagentFeature = "multi_agent_v2" | "multi_agent" | "collab";

type CodexArgsOptions = {
  worktreePath: string;
  sandbox: "workspace-write" | "read-only";
  networkAccess: boolean;
  outputSchemaPath: string;
  outputLastMessagePath: string;
  threadId?: string | null;
  model?: string | null;
  reasoningEffort?: ReasoningEffort | null;
  codexSpeed?: CodexSpeed;
} & ({ allowSubagents: true } | { allowSubagents: false; subagentFeature: SubagentFeature });

export type BuildCodexCommandOptions = CodexArgsOptions & {
  executablePath: string;
  executableKind?: "exe" | "cmd" | "other";
  platform?: NodeJS.Platform;
};

export function detectExecutableKind(
  executablePath: string
): "exe" | "cmd" | "other" {
  const lower = executablePath.trim().toLowerCase();
  if (lower.endsWith(".exe")) {
    return "exe";
  }
  if (lower.endsWith(".cmd") || lower.endsWith(".bat")) {
    return "cmd";
  }
  return "other";
}

function quoteCmdArg(arg: string): string {
  if (/[\r\n]/.test(arg)) {
    throw new Error("命令参数中不允许包含换行符");
  }
  if (arg === "") {
    return '""';
  }
  if (!/[\s"&|<>^()]/.test(arg)) {
    return arg;
  }
  // Escape internal quotes and trailing backslashes for Windows command line.
  const escaped = arg
    .replace(/(\\*)"/g, '$1$1\\"')
    .replace(/(\\+)$/, "$1$1");
  return `"${escaped}"`;
}

export function formatWindowsCmdCommand(
  executablePath: string,
  args: string[]
): string {
  const parts = [quoteCmdArg(executablePath), ...args.map(quoteCmdArg)];
  // Outer quotes for `cmd /d /s /c "..."` so cmd strips exactly the outermost pair.
  return `"${parts.join(" ")}"`;
}

export function buildCodexArgs(opts: CodexArgsOptions): string[] {
  const isResume = Boolean(opts.threadId && opts.threadId.trim());
  const args: string[] = isResume
    ? [
        "exec",
        "resume",
        opts.threadId!.trim(),
        "--json",
        "-c",
        `sandbox_mode="${opts.sandbox}"`,
      ]
    : ["exec", "--json", "--sandbox", opts.sandbox, "-C", opts.worktreePath];

  args.push("--output-schema", opts.outputSchemaPath);
  args.push("-o", opts.outputLastMessagePath);
  if (opts.sandbox === "workspace-write") {
    args.push("-c", `sandbox_workspace_write.network_access=${opts.networkAccess}`);
  }
  if (opts.sandbox === "read-only") args.push("-c", opts.networkAccess ? 'web_search="live"' : 'web_search="disabled"');
  args.push("-c", 'approval_policy="never"');

  if (opts.model && opts.model.trim()) {
    args.push("-m", opts.model.trim());
  }

  if (opts.reasoningEffort) {
    args.push("-c", `model_reasoning_effort="${opts.reasoningEffort}"`);
  }

  // Codex persists the tier on the thread, but reads the feature flag on every launch.
  if (opts.codexSpeed === "fast") args.push("--enable", "fast_mode");
  if (!isResume && opts.codexSpeed && opts.codexSpeed !== "inherit") {
    args.push("-c", `service_tier="${opts.codexSpeed === "fast" ? "fast" : "default"}"`);
  }

  args.push("-c", `agents.enabled=${opts.allowSubagents}`);
  if (!opts.allowSubagents) args.push("--disable", opts.subagentFeature);

  // Always pass prompt via stdin (`-`) to avoid Windows command line length/escaping bugs.
  args.push("-");
  return args;
}

export function buildCodexSpawnSpec(
  opts: BuildCodexCommandOptions
): CodexSpawnSpec {
  const platform = opts.platform ?? process.platform;
  const kind = opts.executableKind ?? detectExecutableKind(opts.executablePath);
  const codexArgs = buildCodexArgs(opts);

  if (platform === "win32" && kind === "cmd") {
    const comspec = process.env.ComSpec || "cmd.exe";
    const cmdLine = formatWindowsCmdCommand(opts.executablePath, codexArgs);
    return {
      command: comspec,
      args: ["/d", "/s", "/c", cmdLine],
      cwd: opts.worktreePath,
      shell: false,
      windowsVerbatimArguments: true,
      codexArgs,
      executableKind: kind,
    };
  }

  return {
    command: opts.executablePath,
    args: codexArgs,
    cwd: opts.worktreePath,
    shell: false,
    codexArgs,
    executableKind: kind,
  };
}

export function buildWorkerPrompt(params: {
  ticketId: string;
  reportOnly?: boolean;
  title: string;
  mandate: string;
  instruction: string;
  allowSubagents: boolean;
  codingGuidelines: string | null;
  delegationChanged?: boolean;
  isResume: boolean;
}): string {
  const delegation = params.allowSubagents ? "本轮可委派独立子任务。" : "本轮禁用子代理。";
  if (params.isResume) return [params.instruction, ...(params.delegationChanged ? [delegation] : [])].join("\n");
  const lines = [
    `# SuperAgent 工单 ${params.ticketId}: ${params.title}`,
    "## 授权范围", params.mandate, "## 本轮任务", params.instruction,
    "只向主对话回报。需求取舍返回 needs_input，工具链或验证条件受阻返回 blocked。合并本地 main、清理分支和重新派单由主对话调用插件办理，收到此类指令时返回 out_of_scope 并标出原工单。",
  ];
  if (params.codingGuidelines) lines.push("## 执行指引", params.codingGuidelines);
  if (params.reportOnly) {
    lines.push("只读审查。在 summary 中提交完整 Markdown 报告，正文与证据链接统一使用仓库相对路径和行号，禁止使用 .superagent-worktrees/ 或绝对临时路径。");
  } else {
    lines.push("先在当前沙箱探测所需工具和缓存，按验收项分别报告命令、环境和结果。明确标记未执行、环境受阻或需真机验证。使用本轮缓存与宿主已登记的工具链。");
  }
  if (params.allowSubagents) lines.push(delegation);
  return lines.join("\n");
}
