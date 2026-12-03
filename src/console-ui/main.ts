import { App, applyDocumentTheme, applyHostStyleVariables } from "@modelcontextprotocol/ext-apps";
import { z } from "zod/v4";
import type { DashboardSnapshot } from "../mcp-server/context.js";
import type { FileDiffPage, TicketRecord } from "../shared/types.js";
import type { PanelSurface } from "../mcp-server/panel-scope.js";
import { RegistryPanelController, type SettingsGroup } from "./registry-panel.js";
import { TicketBoardController } from "./ticket-board.js";
import { button, el } from "./dom.js";
import { timeElement } from "./local-time.js";
import type { EventPage } from "../mcp-server/panel-events.js";

const app = new App({ name: "SuperAgent", version: "0.1.0" }, {});
const flowView = document.querySelector<HTMLElement>("#flow-view")!;
const settingsView = document.querySelector<HTMLElement>("#settings-view")!;
const scopeLabel = document.querySelector<HTMLElement>("#scope-label")!;
const operations = document.querySelector<HTMLElement>("#operations-mount")!;
const toast = document.querySelector<HTMLElement>("#toast")!;
const topbar = document.querySelector<HTMLElement>(".topbar")!;
let surface: PanelSurface = "side";
let scopeToken = "";
let view: "workflow" | "settings" = "workflow";
let settings: SettingsGroup = "profiles";
let snapshot: DashboardSnapshot | null = null;
let revision: string | undefined;
let timer: number | undefined;
let epoch = 0;
let refreshPending = false;
let refreshRunning = false;
let foregroundPending = false;
let requestedEnhanced = false;
let evidenceSampleAt = 0;

function message(text: string, error = false) {
  toast.textContent = text;
  toast.className = "toast" + (error ? " error" : "");
  window.setTimeout(() => { if (toast.textContent === text) toast.className = "toast hidden"; }, 4500);
}

async function call(name: string, args: Record<string, unknown> = {}) {
  const result = await app.callServerTool({ name, arguments: args });
  if (result.isError) {
    const explanation = result.content?.find(c => c.type === "text");
    throw new Error(explanation?.text ?? "操作失败，请刷新后重试。");
  }
  return result;
}

async function requestMain(text: string) {
  try {
    const res = await app.sendMessage({ role: "user", content: [{ type: "text", text }] });
    if (res?.isError) throw new Error("请回原对话输入“" + text + "”。");
    return true;
  } catch (error) { message((error as Error).message, true); return false; }
}

async function operate(tool: string, args: Record<string, unknown>) {
  try {
    const res = await call(tool, {scopeToken, ...args});
    message(res.content?.find(c => c.type === "text")?.text ?? "已完成");
    await refresh();
  } catch (error) { message((error as Error).message, true); }
}

function stop(ticket: TicketRecord) {
  const modal = el("dialog", "cleanup-dialog");
  modal.setAttribute("aria-label", "停止当前轮次");
  modal.append(el("h2",undefined,"停止当前轮次？"),el("p",undefined,ticket.id + " · " + ticket.title));
  const cancel = button("返回", "btn btn-quiet"), yes = button("停止", "btn btn-warn");
  cancel.autofocus = true;
  cancel.onclick = () => modal.close();
  yes.onclick = () => {
    modal.close();
    void operate("app_ticket_action", {ticketId:ticket.id,action:"stop",expectedRunId:ticket.activeRunId,expectedStatus:ticket.status});
  };
  modal.append(cancel,yes); document.body.append(modal); modal.onclose=()=>modal.remove(); modal.showModal();
}

const board = new TicketBoardController(flowView, {
  events: async query => {
    const response = await call("app_get_panel_events",{scopeToken,...query});
    return response.structuredContent as unknown as EventPage;
  },
  selectTicket: () => { void refresh(); }, error: text => message(text, true), stop,
  cleanup: id => void operate("app_retry_cleanup", { ticketId: id }),
  cleanupIntegration: flowId => void operate("app_retry_integration_cleanup",{flowId}),
  command: async (flowId,itemId,checkId) => {
    const result = await call("app_get_check_evidence",{scopeToken,flowId,itemId,checkId});
    return result.structuredContent as {command:string;exitCode:number;output:string|null};
  },
  openArtifact: async uri => {
    try {
      const result = await app.request({
        method: "com.google.antigravity/toggle-aux-pane", params: { tabType: "fileView", uri },
      } as unknown as Parameters<typeof app.request>[0], z.object({ isError: z.boolean().optional() }).passthrough());
      if (result.isError) throw new Error("请在原对话的 Artifacts 中打开报告。");
    } catch { message("请在原对话的 Artifacts 中打开报告。", true); }
  },
  diff: async (ticketId, filePath, offsetLines, offsetChars) => {
    const res = await call("app_get_file_diff", {scopeToken,ticketId,filePath,offsetLines,offsetChars,limitLines:160});
    return res.structuredContent as unknown as FileDiffPage;
  },
});

async function save(tool: string, fields: object, clear?: string) {
  try {
    await call(tool, {scopeToken,...fields});
    if (clear) registry.clearDraft(clear);
    if (tool === "app_create_profile") registry.closeCreateForm();
    message("设置已更新");
    await refresh();
    return true;
  } catch (e) { message((e as Error).message,true); return false; }
}

const registry = new RegistryPanelController(document.getElementById("registry-mount")!, {
  onReadProfile: () => {void refresh();},
  onProbeCodex: () => save("app_probe_codex",{}),
  onProbeDsh: () => save("app_probe_dsh",{}),
  onSaveRoutes: routes => save("app_update_routing_defaults",{scopeToken,...routes},"routes"),
  onSelectCodexCandidate: candidatePath => save("app_select_codex_candidate",{candidatePath}),
  onCreateProfile: profile => save("app_create_profile",profile),
  onDeleteProfile: id => save("app_delete_profile",{id},id),
  onSaveProfile: profile => save("app_save_profile",profile, profile.id),
  onSaveSettings: config => save("app_update_settings",config,"global"),
});

function maintenance(data: DashboardSnapshot) {
  const panel = el("section","panel");
  panel.append(el("h2","section-title","环境与资源"));
  const relay = data.relayHealth;
  const relayLine = el("p",undefined,"通知中继 · " + ({healthy:"正常",degraded:"待恢复",disabled:"已关闭"}[relay.status] ?? relay.status));
  if (relay.lastHeartbeat) relayLine.append(document.createTextNode(" · "),timeElement(relay.lastHeartbeat));
  panel.append(relayLine);
  if (relay.lastError) panel.append(el("p","muted",relay.lastError));
  if (relay.status === "degraded" && relay.pending > 0) {
    const retry = button("重试通知 · "+relay.pending,"btn btn-quiet");
    retry.onclick = () => void operate("app_retry_notifications",{}); panel.append(retry);
  }
  const failures = data.tickets.filter(t=>t.cleanupError);
  for (const t of failures) {
    const row=el("div","maintenance-row"); const retry=button("安全重试回收","btn btn-quiet");
    retry.onclick=()=>void operate("app_retry_cleanup",{ticketId:t.id});
    row.append(el("strong",undefined,t.id+" · "+t.title),el("p","muted",t.cleanupError!),retry);panel.append(row);
  }
  if(!failures.length)panel.append(el("p","muted","没有待重试的资源回收。"));
  for(const cap of data.capabilities) {
    const row=el("div","maintenance-row");
    row.append(el("strong",undefined,cap.capability + " · " + (cap.available ? "可用" : "受阻")), el("p","muted",cap.profileId + " · " + cap.sandbox), el("p","muted",cap.detail),timeElement(cap.checkedAt));
    panel.append(row);
  }
  if(!data.capabilities.length)panel.append(el("p","muted","尚无当前范围内的执行环境探测记录。"));
  operations.replaceChildren(panel);
}

function modeCard(flows: DashboardSnapshot["workflows"]) {
  const flow=flows.find(f=>f.status!=="completed") ?? flows[0];
  const card=el("article","mode-card");
  card.append(el("span","scope-label","SuperAgent"),el("h2","flow-title",flow?.mode==="enhanced" ? "增强流程" : "初始模式"));
  if(flow?.goal) card.append(el("p",undefined,flow.goal));
  if(flow?.question)card.append(el("p","status-line",flow.question));
  if(flow?.status==="awaiting_acceptance")card.append(el("p","status-line","隔离成果已就绪，请在原对话完成终验。"));
  if(flow?.mode!=="enhanced"){
    if(app.getHostCapabilities()?.message) {
      const start=button(requestedEnhanced ? "已送达原对话" : "进入增强流程","btn");
      start.disabled = requestedEnhanced;
      start.onclick=async ()=>{
        if (requestedEnhanced) return;
        requestedEnhanced = start.disabled = true;
        const requestEpoch = epoch;
        const sent = await requestMain("为当前 SuperAgent 会话进入增强流程。");
        if (epoch === requestEpoch) {
          requestedEnhanced = sent;
          modeCard(flows);
        }
      };
      card.append(start);
    } else card.append(el("p","muted","在原对话输入“进入增强流程”即可启动。"));
  }
  if(!flowView.firstElementChild?.isEqualNode(card))flowView.replaceChildren(card);
}

function navigate(next: typeof view) {
  view=next;
  flowView.hidden=next!=="workflow";settingsView.hidden=next!=="settings";
  document.querySelectorAll<HTMLButtonElement>("[data-tab]").forEach(b=>{
    const active=b.dataset.tab===next;b.classList.toggle("active",active);
    if(active)b.setAttribute("aria-current","page");else b.removeAttribute("aria-current");
  });
  void refresh();
}

type CollectionDelta<T> = {updated:T[];removed:string[]};
type SnapshotDelta = {
  fields: Partial<DashboardSnapshot>;
  flows: CollectionDelta<DashboardSnapshot["workflows"][number]>;
  tickets: CollectionDelta<DashboardSnapshot["tickets"][number]>;
};
function mergeRows<T extends {id:string}>(prior:T[], delta: CollectionDelta<T>) {
  const updated = new Map(delta.updated.map(row=>[row.id,row]));
  const removed = new Set(delta.removed);
  const kept = prior.filter(row=>!removed.has(row.id)).map(row=>{
    const next=updated.get(row.id) ?? row;updated.delete(row.id);return next;
  });
  return [...updated.values(),...kept];
}

async function refresh(background=false) {
  if (!scopeToken || document.hidden) return;
  if(refreshRunning){refreshPending=true;if(!background)foregroundPending=true;return;}
  refreshRunning=true;
  const currentEpoch=epoch;
  const requestedId = board.selectedTicketId;
  const sample = board.needsChanges && (!background || Date.now() - evidenceSampleAt >= 30_000);
  try {
    const res=await call("app_get_dashboard",{scopeToken,revision,
      ...(view==="workflow" && requestedId && surface!=="inline" ? {selectedTicketId:requestedId,includeChanges:sample}:{}),
      selectedProfileId:view==="settings" && settings==="profiles" ? registry.editingProfileId : undefined,
    });
    if(currentEpoch!==epoch || requestedId!==board.selectedTicketId) return;
    const payload = res.structuredContent!;
    const delta = payload.delta as SnapshotDelta | undefined;
    if (delta && !snapshot) {revision=undefined;refreshPending=foregroundPending=true;return;}
    const data=delta && snapshot ? {...snapshot,...delta.fields,
      workflows:mergeRows(snapshot.workflows,delta.flows),
      tickets:mergeRows(snapshot.tickets,delta.tickets).sort((a,b)=>b.updatedAt.localeCompare(a.updatedAt)),
    } : payload as unknown as DashboardSnapshot;
    revision=typeof payload.revision==="string" ? payload.revision : undefined;
    if(surface==="inline"){modeCard(data.workflows);return;}
    const detail = data.selectedTicketDetail;
    const previous = snapshot?.selectedTicketDetail;
    if (detail && board.needsChanges) {
      if (sample) evidenceSampleAt = Date.now();
      else if (previous?.ticket.id === detail.ticket.id && previous.ticket.updatedAt === detail.ticket.updatedAt) {
        detail.changes = previous.changes;
        detail.changesError = previous.changesError;
      } else {
        refreshPending = foregroundPending = true;
      }
    }
    snapshot=data;
    const currentFlow=data.workflows.find(f=>f.status!=="completed") ?? data.workflows[0];
    scopeLabel.textContent=surface==="global" ? "全部仓库" : "本次会话 · "+(currentFlow?.mode==="enhanced" ? "增强流程" : "初始模式");
    if(view==="workflow") board.render(data,background);
    else {
      registry.render(data,background);
      if(settings==="environment" && !(background && operations.contains(document.activeElement)))maintenance(data);
    }
  } catch(error) {
    if(!background || !snapshot) message((error as Error).message,true);
  } finally {
    refreshRunning=false;
    window.clearTimeout(timer);
    if(refreshPending){const bg=!foregroundPending;refreshPending=foregroundPending=false;void refresh(bg);}
    else if(!document.hidden)timer=window.setTimeout(()=>void refresh(true),
      surface==="inline" || snapshot?.tickets.some(t=>t.status==="running") ? 5000 : 20000);
  }
}

document.querySelectorAll<HTMLButtonElement>("[data-tab]").forEach(b=>b.onclick=()=>navigate(b.dataset.tab as typeof view));
document.querySelectorAll<HTMLButtonElement>("[data-settings]").forEach(b=>b.onclick=()=>{
  settings=b.dataset.settings as SettingsGroup;
  document.querySelectorAll<HTMLElement>("[data-settings]").forEach(n=>n.setAttribute("aria-pressed",String(n===b)));
  operations.hidden=settings!=="environment";registry.selectGroup(settings);void refresh();
});
app.ontoolresult=result=>{
  const data=result.structuredContent;
  if(!data?.surface)return;
  epoch++;
  surface=data.surface as PanelSurface; document.documentElement.dataset.surface=surface;
  const nextToken = String(data.scopeToken ?? "");
  if (nextToken !== scopeToken || !nextToken) {
    board.reset();
    registry.reset();
    operations.replaceChildren();
    flowView.replaceChildren(el("p","empty","正在读取本次会话…"));
    requestedEnhanced=false;
    evidenceSampleAt=0;
    revision=undefined;
  }
  scopeToken=nextToken; snapshot=null; revision=undefined;
  topbar.hidden=surface==="inline" || !scopeToken;
  if(!scopeToken) {
    flowView.hidden=false;settingsView.hidden=true;
    flowView.replaceChildren(el("p","empty","在原对话打开 SuperAgent，可查看此会话的进度。"));
    if(app.getHostCapabilities()?.message) {
      const bind=button("在原对话打开","btn btn-quiet");bind.onclick=()=>void requestMain("请打开本次会话的 SuperAgent 侧栏。");flowView.append(bind);
    }
    return;
  }
  if(surface==="inline")modeCard((data.workflows??[]) as DashboardSnapshot["workflows"]);
  if(typeof data.initialTicketId==="string")board.selectTicket(data.initialTicketId);
  navigate("workflow");
};
app.onhostcontextchanged=ctx=>{
  if(ctx.theme)applyDocumentTheme(ctx.theme);
  if(ctx.styles?.variables)applyHostStyleVariables(ctx.styles.variables);
};
await app.connect();
const host=app.getHostContext();
if(host?.theme)applyDocumentTheme(host.theme);
if(host?.styles?.variables)applyHostStyleVariables(host.styles.variables);
document.addEventListener("visibilitychange",()=>{if(document.hidden)window.clearTimeout(timer);else void refresh();});
