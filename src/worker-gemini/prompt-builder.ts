import type { GeminiWorkspaceMode } from "../shared/types.js";

export interface GeminiSubagentDefinition {
  Name: string;
  Description: string;
  EnableWriteTools: boolean;
  EnableMCPTools: false;
  EnableSubagentTools: false;
  SystemPrompt: string;
}

export const GEMINI_REPORT_DEFINITION: GeminiSubagentDefinition = {
  Name: "superagent-report-worker",
  Description: "Read-only exploration and independent review of frozen changes.",
  EnableWriteTools: false,
  EnableMCPTools: false,
  EnableSubagentTools: false,
  SystemPrompt: "你是只读探索与审查执行者。在授权范围内核实证据和位置，将完整 Markdown 报告和待决问题回报给原主对话。",
};

export const GEMINI_WRITE_DEFINITION: GeminiSubagentDefinition = {
  Name: "superagent-implementation-worker",
  Description: "Implement a SuperAgent ticket in a dedicated Git worktree.",
  EnableWriteTools: true,
  EnableMCPTools: false,
  EnableSubagentTools: false,
  SystemPrompt: "只能在宿主为本轮创建的独立 Git 工作副本修改项目。先验证工作区、分支和派发基线。所有进展和问题回报原主对话。",
};

export function buildGeminiSubagentPrompt(params: {
  ticketId: string;
  title: string;
  mandate: string;
  instruction: string;
  workspaceMode: GeminiWorkspaceMode;
  baseCommitSha: string;
  writing?: boolean;
  repository?: string;
  guidelines?: string | null;
}): string {
  return [
    `# 工单 ${params.ticketId} · ${params.title}`,
    params.mandate,
    ...(params.instruction === params.mandate ? [] : [params.instruction]),
    `工作区模式 ${params.workspaceMode}，基线 ${params.baseCommitSha}。`,
    params.writing
      ? `动手前验证实际 Git 根目录与主工作区 ${params.repository} 不同，并确认它是宿主创建的独立分支工作副本。保持工作区清洁，必要时在本副本对 ${params.baseCommitSha} 执行 git merge --ff-only，再核实 HEAD 等于该基线。无法确认时返回 blocked。只编辑本副本内文件，由插件冻结提交和交付。`
      : "只读核对授权材料。按派单基线通过 git show 和 git grep 查阅已提交源码，当前打开目录可能处于其他版本。以仓库相对路径和行号引用证据。以冻结候选为对象的审查须完整核对派发包。",
    ...(params.guidelines ? ["执行指引：" + params.guidelines] : []),
    "仅向主对话回报。报告包含 worktreePath（实际工作区绝对根路径）、outcome、summary（完整 Markdown）、question、verification_summary 与 changed_files。",
    "outcome 使用 ready、needs_input、blocked 或 out_of_scope。需求取舍写入 question，环境受阻或超出授权时说明原因。",
  ].join("\n");
}
