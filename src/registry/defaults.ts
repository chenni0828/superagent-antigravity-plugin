import type {
  ModelCapability,
  ReasoningEffort,
  SuperAgentConfig,
  WorkerProfile,
} from "../shared/types.js";

export const ALL_REASONING_EFFORTS = [
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultra",
] as const satisfies readonly ReasoningEffort[];

export const DEFAULT_CODING_GUIDELINES = "保持实现简洁直接，避免多余判空、宽泛吞异常的 try/catch 和未请求的抽象。UI 文案只提供操作所需的信息，避免在控件旁重复标题或状态含义。";

export function legacyGuidelines(enabled: boolean): string {
  return enabled ? DEFAULT_CODING_GUIDELINES : "";
}

export function routingProfile(p: WorkerProfile) {
  const { id, name, engine, enabled, model, reasoningEffort, allowSubagents, requireReview, routingHint, writable } = p;
  return { id, name, engine, enabled, model, reasoningEffort, allowSubagents, requireReview, routingHint, writable,
    hasCodingGuidelines: Boolean(p.codingGuidelines) };
}

export const DEFAULT_CONFIG: SuperAgentConfig = {
  codexExecutable: "",
  codexSpeed: "inherit",
  codexSandbox: "workspace-write",
  codexNetworkAccess: true,
  maxNormalConcurrency: 3,
  maxFollowupConcurrency: 1,
  defaultWorkspaceRoot: "",
  orchestratorReadOnly: true,
  autoRelayOnComplete: false,
};

export const DEFAULT_PROFILES: WorkerProfile[] = [
  {
    id: "codex-core",
    name: "Codex CLI 核心开发",
    engine: "codex_cli",
    enabled: true,
    model: "",
    reasoningEffort: null,
    allowSubagents: false,
    requireReview: true,
    codingGuidelines: DEFAULT_CODING_GUIDELINES,
    routingHint:
      "擅长后端逻辑、工程实现、重构与复杂问题定位。",
  },
  {
    id: "gemini-review",
    name: "宿主只读探索与审查",
    engine: "gemini_subagent",
    enabled: true,
    model: "",
    reasoningEffort: null,
    allowSubagents: false,
    requireReview: true,
    codingGuidelines: "",
    workspaceMode: "share",
    routingHint:
      "在独立的只读宿主子会话中调查需求，或对冻结提交核对完整变更与验收证据。",
  },
  {
    id: "gemini-frontend",
    name: "Gemini 前端实现",
    engine: "gemini_subagent",
    enabled: true,
    model: "",
    reasoningEffort: null,
    allowSubagents: false,
    requireReview: true,
    codingGuidelines: DEFAULT_CODING_GUIDELINES,
    workspaceMode: "branch",
    writable: true,
    routingHint: "在宿主隔离工作副本中实现前端界面和交互，记录验证与截图证据。",
  },
  {
    id: "dsh-research",
    name: "DSH 搜索与调查",
    engine: "dsh_cli",
    enabled: true,
    model: "",
    reasoningEffort: null,
    allowSubagents: false,
    requireReview: true,
    codingGuidelines: "记录可核对的原始来源，区分实测、推断及未确认事项。",
    routingHint: "只读搜索、代码调查与来源核对。",
  },
];

export function getModelCapability(
  modelId: string,
  catalog: ModelCapability[] = []
): ModelCapability | undefined {
  const normalized = modelId.trim();
  if (normalized) return catalog.find((item) => item.id === normalized);
  const defaults = catalog.filter((item) => item.isDefault);
  return defaults.length === 1 ? defaults[0] : undefined;
}

/** A missing tier list means the CLI hasn't reported capabilities for this model. */
export function getFastServiceTier(model?: ModelCapability) {
  if (!model?.serviceTiers) return undefined;
  return model.serviceTiers.find(tier => tier.id === "priority") ?? null;
}

export function validateReasoningEffortForModel(
  modelId: string,
  effort: ReasoningEffort | null,
  catalog: ModelCapability[] = [],
  savedSelection?: Pick<WorkerProfile, "model" | "reasoningEffort">
): { valid: boolean; supported: ReasoningEffort[]; message?: string } {
  const model = modelId.trim();
  const supported = getModelCapability(model, catalog)?.supportedEfforts ?? [];
  if (effort === null || supported.includes(effort)) {
    return { valid: true, supported };
  }
  if (!supported.length) {
    if (savedSelection?.model?.trim() === model && savedSelection.reasoningEffort === effort) {
      return { valid: true, supported };
    }
    return {
      valid: false,
      supported,
      message: `尚未从本机 Codex 获取模型 "${model || "默认模型"}" 的可用推理档位，请刷新模型列表或选择继承 CLI 配置。`,
    };
  }
  return {
    valid: false,
    supported,
    message: `模型 "${model || "默认模型"}" 不支持推理档位 "${effort}"，可用档位: ${supported.join(", ")}`,
  };
}
