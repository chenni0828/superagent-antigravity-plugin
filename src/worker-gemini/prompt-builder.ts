import type { GeminiWorkspaceMode } from "../shared/types.js";

export const GEMINI_SUBAGENT_TYPE = "superagent-gemini-worker";

export interface GeminiSubagentDefinition {
  Name: string;
  Description: string;
  EnableWriteTools: boolean;
  EnableMCPTools: false;
  EnableSubagentTools: false;
  SystemPrompt: string;
}

export const GEMINI_SUBAGENT_DEFINITION: GeminiSubagentDefinition = {
  Name: GEMINI_SUBAGENT_TYPE,
  Description:
    "Isolated SuperAgent implementation worker for direct code edits, UI styling, and core verification.",
  EnableWriteTools: true,
  EnableMCPTools: false,
  EnableSubagentTools: false,
  SystemPrompt: [
    "你是 SuperAgent 派发的独立代码实现执行者（Worker），不是主调度（Orchestrator）。",
    "1. 你直接在当前隔离工作副本内完成代码编写、样式调整与核心静态检查/构建验证，绝不进行工单二次调度。",
    "2. 严格遵守工单授权范围（Mandate）；如任务明显超出授权范围或遇到必须由用户拍板的歧义，立即停止编码并汇报。",
    "3. 结束时务必使用 `git rev-parse --show-toplevel` 与 `git rev-parse --abbrev-ref HEAD` 获取你的实际工作区路径与分支名，并按约定字段返回结构化摘要。",
  ].join("\n"),
};

export const GEMINI_REPORT_DEFINITION: GeminiSubagentDefinition = {
  ...GEMINI_SUBAGENT_DEFINITION,
  Name: "superagent-report-worker",
  Description: "Read-only reviewer for evidence-based Markdown reports.",
  EnableWriteTools: false,
  SystemPrompt: "你是只读审查执行者。查阅授权范围内的材料，给出带证据和位置的 Markdown 报告。",
};

export interface BuildGeminiPromptParams {
  reportOnly?: boolean;
  ticketId: string;
  title: string;
  mandate: string;
  instruction: string;
  workspaceMode: GeminiWorkspaceMode;
  baseCommitSha: string;
  codingGuidelines: string | null;
  isFollowup: boolean;
}

export function buildGeminiSubagentPrompt(params: BuildGeminiPromptParams): string {
  if (params.isFollowup) return params.instruction;
  const lines = [`# 工单 ${params.ticketId}: ${params.title}`, "## 授权范围", params.mandate];
  lines.push("## 本轮任务");
  lines.push(params.instruction);
  lines.push("");
  lines.push("## 执行与回报规范");
  lines.push(
    params.reportOnly ? "1. 在授权范围内只读查阅并核对证据。" : `1. 请直接在当前隔离工作副本（Workspace=${params.workspaceMode}，基准提交 ${params.baseCommitSha.slice(0, 12)}）中修改授权范围内的代码，不要尝试创建或调度其他工单。`
  );
  lines.push(
    "2. 若指令明显超出授权范围，停止编码并在回报中标明 outcome='out_of_scope' 及原因；若存在必须确认的需求歧义，标明 outcome='needs_input' 并给出清晰问题。"
  );
  if (params.reportOnly) {
    lines.push("在 summary 中提供完整 Markdown 审查报告，正文与证据链接统一使用仓库相对路径和行号，禁止使用 .superagent-worktrees/ 或绝对临时路径。");
  } else {
    if (params.codingGuidelines) lines.push("## 编码与审核规范", params.codingGuidelines);
    lines.push("运行核心静态检查或冒烟验证。");
  }
  lines.push("4. 完成后请在最终回复末尾汇报以下字段：");
  if (params.reportOnly) {
    lines.push("   - worktreePath: 从宿主会话上下文或只读目录信息确认的当前隔离工作区绝对根路径；无法确认时返回 needs_input，请主调度提供真实路径。服务端核验路径和分支。");
  } else {
    lines.push("   - worktreePath: 当前隔离工作区根目录绝对路径（git rev-parse --show-toplevel）");
    lines.push("   - branchName: 当前 Git 分支名（detached HEAD 时填 null）");
  }
  lines.push("   - outcome: ready | needs_input | blocked | out_of_scope");
  lines.push(params.reportOnly ? "   - summary: 完整审查报告" : "   - summary: 本轮改动与结果简述");
  lines.push("   - question: 仅在 needs_input / blocked / out_of_scope 时填写");
  lines.push("   - verification_summary: 运行的检查与结果");
  lines.push("   - changed_files: 改动或新增文件的相对路径列表");

  return lines.join("\n");
}
