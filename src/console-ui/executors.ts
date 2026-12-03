import type { DashboardSnapshot } from "../mcp-server/context.js";
import { GEMINI_MODEL_TIERS, type WorkerEngine, type WorkerProfile } from "../shared/types.js";
import { el } from "./dom.js";

export const harnessNames: Record<WorkerEngine,string> = {
  codex_cli:"Codex CLI", gemini_subagent:"Antigravity Gemini", dsh_cli:"DeepSeek DSH",
};

export function modelLabel(profile: Pick<WorkerProfile,"engine"|"model"|"reasoningEffort">) {
  if (profile.engine==="gemini_subagent") return !profile.model || profile.model==="inherit" ? "跟随主对话" : "宿主档位 · "+profile.model;
  const model = profile.model || (profile.engine==="dsh_cli" ? "跟随 DSH 配置" : "跟随 Codex 配置");
  return [model,profile.reasoningEffort].filter(Boolean).join(" · ");
}

export function readiness(profile: Pick<WorkerProfile,"engine"|"model"|"id">, data: DashboardSnapshot) {
  const active = data.tickets.filter(t=>t.profileId===profile.id && t.status==="running" && t.executionConfirmed).length;
  if (active) return "执行中 · "+active;
  if (profile.engine==="gemini_subagent") return "由原对话启动";
  if (profile.engine==="dsh_cli") {
    if (data.dshHealth.status === "ready" && profile.model && !data.dshHealth.modelCatalog.some(m=>m.id===profile.model)) return "模型待核对";
    return ({ready:"实测可执行",detected:"已检测，待验证",unavailable:"不可用"} as const)[data.dshHealth.status];
  }
  if (!data.codexProbe.ready) return data.codexProbe.checkedAt ? "不可用" : "待检测";
  if (profile.model && !data.modelCatalog.some(m=>m.id===profile.model)) return "模型待核对";
  return "已检测 CLI";
}

export function modelPicker(engine: WorkerEngine, model: string, data: DashboardSnapshot) {
  const select=el("select");
  if(engine==="gemini_subagent") {
    const reported = data.hostModels ?? [];
    const options = new Set(["inherit", ...(reported.length ? reported : GEMINI_MODEL_TIERS)]);
    for (const id of options) select.add(new Option(id==="inherit" ? "跟随主对话" : (reported.length ? "" : "兼容档位 · ")+id,id));
    if (model && !options.has(model)) {
      const saved = new Option(model+"（当前目录未列出）",model);
      saved.disabled=true;
      select.add(saved);
    }
    select.value=model || "inherit";
    return select;
  }
  select.add(new Option(engine==="dsh_cli" ? "跟随 DSH 配置" : "跟随 Codex 配置",""));
  const catalog=engine==="dsh_cli" ? data.dshHealth.modelCatalog : data.modelCatalog;
  for(const entry of catalog){
    select.add(new Option(entry.label && entry.label!==entry.id ? entry.label+" · "+entry.id : entry.id,entry.id));
  }
  if(model && !catalog.some(entry=>entry.id===model)){
    const option=new Option(model+"（当前目录未列出）",model);option.disabled=true;select.add(option);
  }
  select.value=model;
  return select;
}
