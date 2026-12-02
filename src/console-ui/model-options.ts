import type { ModelCapability, ReasoningEffort } from "../shared/types.js";
import { getModelCapability } from "../registry/defaults.js";

const effortLabels: Record<ReasoningEffort, string> = {
  none: "无 · None",
  minimal: "极低 · Minimal",
  low: "低 · Low",
  medium: "中 · Medium",
  high: "高 · High",
  xhigh: "超高 · xHigh",
  max: "最高 · Max",
  ultra: "Ultra",
};

export const workerSubagentsLabel = "允许此 Worker 使用子代理";
export const ultraSubagentsDisabled = "保留 Ultra，子代理工具已禁用";

export function effortLabel(effort: ReasoningEffort, description?: string): string {
  if (effort === "ultra" && /(?:^|\bwith )automatic task delegation\b/i.test(description ?? "")) {
    return "Ultra · 允许时主动委派";
  }
  return effortLabels[effort];
}

interface EffortOption {
  effort: ReasoningEffort;
  description?: string;
}

export function modelEffortOptions(catalog: ModelCapability[], modelIds: string[]): EffortOption[] {
  const models = modelIds.map(id => getModelCapability(id, catalog));
  const first = models[0];
  if (!first) return [];
  return first.supportedEfforts
    .filter(effort => models.every(model => model?.supportedEfforts.includes(effort)))
    .map(effort => {
      const description = first.effortDescriptions?.[effort];
      const shared = models.every(model => model?.effortDescriptions?.[effort] === description);
      return { effort, description: shared ? description : undefined };
    });
}

export function setEffortOptions(
  select: HTMLSelectElement,
  supported: EffortOption[],
  selected: ReasoningEffort | null,
  inheritLabel: string
): void {
  select.replaceChildren(new Option(inheritLabel, ""));
  for (const { effort, description } of supported) {
    select.add(new Option(effortLabel(effort, description), effort));
  }
  if (selected && !supported.some(option => option.effort === selected)) {
    const saved = new Option(`${selected}（当前目录未确认）`, selected);
    saved.disabled = true;
    select.add(saved);
  }
  select.value = selected ?? "";
}
