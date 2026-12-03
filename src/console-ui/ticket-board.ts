import type { DashboardSnapshot } from "../mcp-server/context.js";
import type { FileDiffPage, TicketRecord } from "../shared/types.js";
import { button, callout, el, field } from "./dom.js";
import { reportText } from "./report-text.js";
import { timeElement } from "./local-time.js";
import { Timeline } from "./timeline.js";
import type { EventPage, EventQuery } from "../mcp-server/panel-events.js";

type Flow = DashboardSnapshot["workflows"][number];
type Item = Flow["items"][number];
type Detail = NonNullable<DashboardSnapshot["selectedTicketDetail"]>;
type Section = "概览" | "证据" | "时间线";

const flowLabels: Record<Flow["status"], string> = {
  planning: "规划中", active: "进行中", waiting_user: "待你决定", awaiting_acceptance: "待你终验", completed: "已结案",
};
function flowLabel(f:Flow) {
  if (f.integration?.state === "discarded") return "已放弃隔离成果";
  if (f.integration?.state === "merged") return "已合入 main";
  return flowLabels[f.status];
}
function guidanceLabel(status:string) {
  if (status === "recorded") return "已留存结论";
  return ticketLabels[status as TicketRecord["status"]] ?? status;
}
const itemLabels: Record<Item["status"], string> = {
  planned: "拟派发", created: "已建单", running: "执行中", verifying: "独立验证中", review: "待审查", blocked: "受阻", delivered: "已交付",
};
const roleLabels: Record<Item["role"], string> = { explore: "探索", plan: "技术计划", implement: "实施" };
export const ticketLabels: Record<TicketRecord["status"], string> = {
  queued: "排队中", running: "执行中", needs_input: "待主对话处理", blocked: "环境受阻", out_of_scope: "待主对话重新分派",
  review_required: "待审查", ready: "成果就绪", archived: "已归档", stopped: "已停止", failed: "执行失败",
};
function ticketLabel(t: {status: TicketRecord["status"]; executionConfirmed: boolean | number}) {
  return t.status === "running" && !t.executionConfirmed ? "已建单，等待启动回执" : ticketLabels[t.status];
}

type Handlers = {
  events: (query: EventQuery) => Promise<EventPage>;
  selectTicket: (id: string | null) => void;
  stop: (ticket: TicketRecord) => void;
  cleanup: (id: string) => void;
  cleanupIntegration: (id: string) => void;
  openArtifact: (uri: string) => void;
  diff: (id: string, path: string, lines: number, chars: number) => Promise<FileDiffPage>;
  command: (flowId: string, itemId: string, checkId: string) => Promise<{command:string;exitCode:number;output:string|null}>;
  error: (message: string) => void;
};

function action(label: string, key: string, run: () => void, cls = "btn btn-quiet") {
  const b = button(label, cls);
  b.dataset.focus = key;
  b.onclick = run;
  return b;
}
function note(label: string, value: string) {
  const row = el("div", "fact");
  row.append(el("dt", undefined, label), el("dd", undefined, value));
  return row;
}
function rowButton(title: string, meta: string, key: string, selected: boolean, run: () => void) {
  const b = action("", key, run, "flow-row");
  b.setAttribute("aria-current", selected ? "true" : "false");
  b.append(el("strong", undefined, title), el("small", undefined, meta));
  return b;
}

export class TicketBoardController {
  private flowId: string | null = null;
  private currentId: string | null = null;
  private section: Section = "概览";
  private showDetail = false;
  private history = false;
  private repository = "";
  private query = "";
  private signature = "";
  private snapshot: DashboardSnapshot | null = null;
  private diff: { id: string; path: string; hash: string; text: string; lines: number; chars: number; more: boolean; loading: boolean } | null = null;
  private listScroll = 0;
  private commandDetails = new Map<string, Promise<string>>();

  private readonly timeline: Timeline;
  constructor(private readonly root: HTMLElement, private readonly handlers: Handlers) {
    this.timeline = new Timeline(handlers.events);
  }
  get selectedTicketId() { return this.currentId; }
  get needsChanges() { return this.section === "证据"; }

  reset() {
    this.flowId = this.currentId = null;
    this.diff = this.snapshot = null;
    this.showDetail = this.history = false;
    this.query = this.repository = this.signature = "";
    this.listScroll = 0;
    this.commandDetails.clear();
    this.timeline.reset();
    this.section = "概览";
  }

  selectTicket(id: string | null, section: Section = "概览") {
    this.currentId = id;
    this.diff = null;
    this.showDetail = true;
    this.section = section;
    this.signature = "";
    this.handlers.selectTicket(id);
  }

  private selectFlow(id: string) {
    this.flowId = id;
    this.currentId = null;
    this.showDetail = true;
    this.section = "概览";
    this.handlers.selectTicket(null);
    this.draw();
  }

  render(snapshot: DashboardSnapshot, background = false) {
    this.snapshot = snapshot;
    const signature = JSON.stringify([snapshot.workflows, snapshot.tickets, snapshot.selectedTicketDetail]);
    if (background && signature === this.signature) return;
    this.signature = signature;
    this.draw();
  }

  private draw() {
    const shot = this.snapshot;
    if (!shot) return;
    const active = document.activeElement as HTMLInputElement | null;
    const focusKey = this.root.contains(active) ? active?.dataset.focus : null;
    const range = active?.type === "search" ? [active.selectionStart, active.selectionEnd] as const : null;
    const open = new Set(Array.from(this.root.querySelectorAll<HTMLDetailsElement>("details[open]"), n => n.dataset.detail));
    const scroll = new Map([...this.root.querySelectorAll<HTMLElement>("[data-scroll]")].map(node =>
      [node.dataset.scroll!, [node.scrollLeft,node.scrollTop] as const]));
    const oldList = this.root.querySelector<HTMLElement>(".flow-list");
    if (oldList && oldList.offsetWidth) this.listScroll = oldList.scrollTop;
    const pageY = window.scrollY;
    const global = shot.surface === "global";
    const matches = shot.workflows.filter(f => !global || ((this.history === (f.status === "completed")) &&
      (!this.repository || this.repository === f.workspaceRoot) && (f.goal + " " + f.id).toLocaleLowerCase().includes(this.query.toLocaleLowerCase())));
    const ownerFlow = this.currentId && shot.workflows.find(f => f.items.some(i => [i.ticketId,i.reviewTicketId,i.verifierTicketId].includes(this.currentId)));
    const flow = ownerFlow || matches.find(f => f.id === this.flowId) || matches[0];
    if (flow) this.flowId = flow.id;
    const wrap = el("div", "flow-layout" + (global ? " global-flow" : "") + (this.showDetail ? " narrow-detail" : ""));
    if (global) wrap.append(this.flowList(shot, matches, flow));
    const panel = el("article", "flow-detail");
    if (global) panel.append(action("← 返回流程列表", "back-list", () => {
      this.showDetail = false; this.draw(); this.root.querySelector<HTMLElement>(".flow-row")?.focus();
    }, "btn btn-quiet narrow-back"));
    if (this.currentId) {
      panel.append(action("← 流程概览", "back-flow", () => this.selectTicket(null)));
      if (shot.selectedTicketDetail?.ticket.id === this.currentId) this.ticket(panel, shot.selectedTicketDetail, flow);
      else panel.append(el("p", "empty", "正在读取工单…"));
    } else if (flow) {
      this.flow(panel, flow, shot);
    } else {
      panel.append(el("h2", "canvas-heading", global ? "暂无匹配流程" : "本次会话"), el("p", "empty",
        global ? "可调整搜索条件或查看历史。" : "在原对话输入 /superagent 开始。"));
    }
    if (!global && this.currentId === null && matches.length > 1) {
      const other = el("details", "profile-disclosure");
      other.dataset.detail = "other-flows";
      other.append(el("summary", undefined, "本会话其他流程"));
      for (const f of matches.filter(f => f.id !== flow?.id))
        other.append(rowButton(f.goal, flowLabel(f), f.id, false, () => this.selectFlow(f.id)));
      panel.append(other);
    }
    const linked = new Set(shot.workflows.flatMap(f => f.items.flatMap(i => [i.ticketId, i.reviewTicketId, i.verifierTicketId])));
    const extra = shot.tickets.filter(t => !linked.has(t.id) && (!global || ((!this.repository || t.workspaceRoot === this.repository) &&
      (t.title + " " + t.id).toLocaleLowerCase().includes(this.query.toLocaleLowerCase()) &&
      this.history === ["archived","stopped"].includes(t.status))));
    if (extra.length && !this.currentId) {
      const unbound = el("details", "profile-disclosure");
      unbound.dataset.detail = "separate-tickets";
      unbound.append(el("summary", undefined, "独立工单 · " + extra.length));
      for (const t of extra) unbound.append(rowButton(t.title, t.id + " · " + ticketLabel(t), t.id, false, () => this.selectTicket(t.id)));
      if (global) wrap.firstElementChild!.append(unbound); else panel.append(unbound);
    }
    wrap.append(panel);
    this.root.replaceChildren(wrap);
    this.root.querySelectorAll<HTMLDetailsElement>("details").forEach(n => { if (n.dataset.detail && open.has(n.dataset.detail)) n.open = true; });
    const list = this.root.querySelector<HTMLElement>(".flow-list");
    if (list) list.scrollTop = this.listScroll;
    const next = focusKey && this.root.querySelector<HTMLInputElement>('[data-focus="' + CSS.escape(focusKey) + '"]');
    if (next) {
      next.focus({ preventScroll: true });
      if (range && next.type === "search") next.setSelectionRange(...range);
    }
    for (const node of this.root.querySelectorAll<HTMLElement>("[data-scroll]")) {
      const saved = scroll.get(node.dataset.scroll!);
      if (saved) node.scrollTo(...saved);
    }
    if (pageY) window.scrollTo(0, pageY);
  }

  private flowList(shot: DashboardSnapshot, matches: Flow[], selected?: Flow) {
    const list = el("aside", "flow-list");
    list.setAttribute("aria-label", "仓库与流程");
    list.append(el("h2", "canvas-heading", "工作流程"));
    const tools = el("div", "list-tools");
    const repository = el("select");
    repository.dataset.focus = "repo";
    repository.add(new Option("全部仓库", ""));
    for (const p of Array.from(new Set([...shot.workflows, ...shot.tickets].map(f => f.workspaceRoot))).sort()) repository.add(new Option(p, p));
    repository.value = this.repository;
    repository.onchange = () => { this.repository = repository.value; this.changeFilter(); };
    const query = el("input");
    query.type = "search"; query.placeholder = "搜索流程或工单"; query.dataset.focus = "search"; query.value = this.query;
    query.setAttribute("aria-label", "搜索流程或工单");
    query.oninput = e => { this.query = query.value; if (!(e as InputEvent).isComposing) this.changeFilter(); };
    query.addEventListener("compositionend", () => { this.query = query.value; this.changeFilter(); });
    tools.append(field("仓库", repository), query);
    const filters = el("div", "settings-groups");
    for (const history of [false, true]) {
      const b = action(history ? "历史" : "进行中", "filter-" + history, () => { this.history = history; this.changeFilter(); }, "stage-filter");
      b.setAttribute("aria-pressed", String(history === this.history));
      filters.append(b);
    }
    list.append(tools,filters);
    for (const f of matches) list.append(rowButton(f.goal || "会话规划", flowLabel(f) + " · " + f.items.length + " 项", f.id, f.id === selected?.id, () => this.selectFlow(f.id)));
    if (!matches.length) list.append(el("p", "empty", "暂无匹配流程"));
    return list;
  }

  private changeFilter() {
    this.flowId = null; this.currentId = null; this.showDetail = false;
    this.handlers.selectTicket(null); this.draw();
  }

  private tabs(host: HTMLElement) {
    const tabs = el("nav", "section-tabs");
    tabs.setAttribute("aria-label", "详情内容");
    for (const name of ["概览","证据","时间线"] as const) {
      const b = action(name, name, () => {
        this.section = name; this.draw(); this.handlers.selectTicket(this.currentId);
      }, "stage-filter");
      b.setAttribute("aria-pressed", String(this.section === name));
      tabs.append(b);
    }
    host.append(tabs);
  }

  private flow(panel: HTMLElement, f: Flow, shot: DashboardSnapshot) {
    const head = el("header", "flow-head");
    const meta = el("div", "flow-meta");
    meta.append(el("span", "badge", f.mode === "enhanced" ? "增强流程" : "初始模式"), el("span", "muted", flowLabel(f)));
    if (f.version > 0) meta.append(el("span", "muted", "计划 v" + f.version));
    head.append(meta, el("h1", "flow-title", f.goal || "会话规划"));
    const progress = el("progress"); progress.max = Math.max(1,f.items.length); progress.value = f.items.filter(i => i.status === "delivered").length;
    progress.setAttribute("aria-label", "计划项交付进度");
    if (f.items.length) head.append(el("span", "muted", progress.value + " / " + f.items.length + " 项已交付"), progress);
    panel.append(head);
    if (f.status === "waiting_user") panel.append(callout("warn", "回原对话决定", f.question || "原对话中有待确认的问题。"));
    if (f.status === "awaiting_acceptance") panel.append(callout("warn", "待你终验",
      f.integration ? "请检查集成工作副本，并在原对话决定合并或放弃。" : "请在原对话确认本次交付。"));
    this.tabs(panel);
    if (this.section === "时间线") {
      panel.append(this.timeline.render("flow",f.id,f.events.at(-1)?.id ?? 0)); return;
    }
    if (f.integration) {
      const integration = el("details","profile-disclosure");
      integration.dataset.detail=f.id+"-integration";
      const label = {active:"隔离成果",merged:"已合入 main",discarded:"已放弃"}[f.integration.state];
      integration.append(el("summary",undefined,"集成交付 · "+label));
      const facts=el("dl","facts");
      facts.append(note("工作副本",f.integration.worktreePath),note("基线",f.integration.baseSha),note("集成提交",f.integration.tipSha));
      if(f.integration.mainSha)facts.append(note("交付 main",f.integration.mainSha));
      if(f.integration.cleanupError)facts.append(note("回收待重试",f.integration.cleanupError));
      integration.append(facts);
      if(f.integration.cleanupError && f.integration.state !== "active")
        integration.append(action("安全重试回收","retry-integration-"+f.id,()=>this.handlers.cleanupIntegration(f.id)));
      panel.append(integration);
    }
    if (this.section === "证据") {
      panel.append(el("h2","section-title","交付与验收条件"));
      for (const i of f.items) {
        const card = el("section","evidence-card");
        card.append(el("h3",undefined,i.title),el("p","muted",i.acceptance), this.checks(i,f.id));
        if (i.guidance) {
          const report=el("details","profile-disclosure");
          report.dataset.detail=f.id+"-"+i.id+"-guidance";
          report.append(el("summary",undefined,"阶段指导 · "+(i.guidance.handler || "主对话")));
          report.append(el("p","muted",guidanceLabel(i.guidance.status)));
          if(i.guidance.report)report.append(reportText(i.guidance.report));
          if(i.guidance.reportUri)report.append(action("打开指导报告","guide-"+i.id,()=>this.handlers.openArtifact(i.guidance!.reportUri!)));
          card.append(report);
        }
        if (i.candidateSha) {
          const refs = el("details", "profile-disclosure");
          refs.dataset.detail = f.id + "-" + i.id;
          refs.append(el("summary", undefined, "提交与执行记录"));
          const facts = el("dl", "facts");
          if (i.baseSha) facts.append(note("基线", i.baseSha));
          facts.append(note("候选提交", i.candidateSha));
          if (i.runId) facts.append(note("执行轮次", i.runId));
          if (i.verifierProfile) facts.append(note("验证执行者", i.verifierProfile));
          if (i.verifierRunId) facts.append(note("验证轮次", i.verifierRunId));
          if (i.reviewRunId) facts.append(note("审查轮次", i.reviewRunId));
          refs.append(facts);
          card.append(refs);
        }
        if (i.ticketId) card.append(action("查看工单证据", "evidence-"+i.id, () => this.selectTicket(i.ticketId, "证据")));
        if (i.reviewTicketId) card.append(action("独立审查记录", "review-"+i.id, () => this.selectTicket(i.reviewTicketId)));
        if (i.verifierTicketId) card.append(action("独立验证记录", "verify-"+i.id, () => this.selectTicket(i.verifierTicketId, "证据")));
        if (i.verifierReportUri) card.append(action("验证报告","verify-report-"+i.id,()=>this.handlers.openArtifact(i.verifierReportUri!)));
        if (i.reportUri) card.append(action("打开交付报告", "report-"+i.id, () => this.handlers.openArtifact(i.reportUri!)));
        panel.append(card);
      }
      return;
    }
    const activeItems = f.items.filter(i=>i.status !== "planned" && i.status !== "delivered");
    const firstPlanned = f.items.find(i=>i.status === "planned");
    const currentItems = activeItems.length ? activeItems : firstPlanned ? [firstPlanned] : [];
    for (const active of currentItems) {
      const owner = active.owner ?? active.preferredProfileId ?? shot.tickets.find(t => t.id === active.ticketId)?.profileId;
      const current=el("section","stage-brief");
      current.append(el("small","muted",(active.status==="planned" ? "下一阶段 · " : "当前阶段 · ")+active.stageId),el("h2","section-title",active.title));
      const facts=el("dl","facts");
      facts.append(note("状态",itemLabels[active.status]),note("执行者",shot.profiles.find(p=>p.id===owner)?.name || owner || "待主对话指派"));
      if(active.guidance)facts.append(note("阶段指导",[active.guidance.handler,guidanceLabel(active.guidance.status)].filter(Boolean).join(" · ")));
      current.append(facts);panel.append(current);
    }
    const groups = new Map<string,Item[]>();
    for (const i of f.items) { const group = groups.get(i.stageId) ?? []; group.push(i); groups.set(i.stageId,group); }
    for (const [id, items] of groups) {
      const group = el("section","stage-group");
      group.append(el("h2","section-title", id));
      for (const i of items) {
        const label = [roleLabels[i.role],itemLabels[i.status],i.ticketId].filter(Boolean).join(" · ");
        if (i.ticketId) group.append(rowButton(i.title,label,i.id,false,()=>this.selectTicket(i.ticketId)));
        else { const item = el("div","flow-row passive"); item.append(el("strong",undefined,i.title),el("small",undefined,label)); group.append(item); }
      }
      panel.append(group);
    }
    const latest = f.events.at(-1);
    if (latest) {const line=el("p","last-event");line.append(timeElement(latest.createdAt),document.createTextNode(latest.message));panel.append(line);}
  }

  private checks(item: Item, flowId: string) {
    const checks = el("dl", "facts");
    const types = { build: "构建", test: "自动测试", device: "真机验证", inspection: "检查" };
    const outcomes = { passed: "通过", failed: "失败", blocked: "环境受阻", not_run: "未执行" };
    const criteria = (item.checks ?? []).map(c=>({id:c.id,name:types[c.kind]+" · "+c.label}));
    const planned = new Set(criteria.map(c=>c.id));
    for (const result of item.checkResults) {
      if (!planned.has(result.id)) criteria.push({id:result.id,name:(result.kind ? types[result.kind] : "集成验证")+" · "+(result.label || result.id)});
    }
    for (const check of criteria) {
      const result = item.checkResults.find(r => r.id === check.id);
      const details = result ? [outcomes[result.result],result.detail,result.runId,result.eventId && "事件 "+result.eventId].filter(Boolean).join(" · ") : "未执行";
      checks.append(note(check.name, details));
      if (result?.eventId && result.runId) {
        const key = [flowId,item.id,check.id,result.eventId].join("/");
        const disclosure = el("details","profile-disclosure");
        disclosure.dataset.detail = key;
        const body = el("pre","diff-code","正在读取…");
        body.dataset.scroll = key;
        disclosure.append(el("summary",undefined,"实际命令与输出"),body);
        disclosure.ontoggle = async () => {
          if (!disclosure.open) return;
          let stored = this.commandDetails.get(key);
          if (!stored) {
            if (this.commandDetails.size >= 24) this.commandDetails.delete(this.commandDetails.keys().next().value!);
            stored = this.handlers.command(flowId,item.id,check.id).then(r=>
              r.command + "\n退出码 " + r.exitCode + "\n" + (r.output || "没有输出记录"));
            this.commandDetails.set(key,stored);
          }
          try { body.textContent = await stored; }
          catch (e) { this.commandDetails.delete(key); body.textContent = (e as Error).message; }
        };
        checks.append(disclosure);
      }
    }
    return checks;
  }

  private ticket(panel: HTMLElement, d: Detail, flow?: Flow) {
    const t = d.ticket;
    const item = flow?.items.find(i => [i.ticketId,i.reviewTicketId,i.verifierTicketId].includes(t.id));
    panel.append(el("span","muted", t.id + " · " + t.profileId),el("h1","flow-title",t.title),el("span","badge",ticketLabel(t)));
    this.tabs(panel);
    if (this.section === "概览") {
      const facts=el("dl","facts");
      facts.append(note("目标",t.mandate), note("审查", d.reviewStale ? "候选已变化，待重新审查" : t.approvedSnapshotHash ? "已放行" : item?.reviewTicketId ? "独立审查中" : "等待记录"),
        note("交付",t.reportUri ? "报告已交付" : t.appliedCommitSha && t.appliedCommitSha === t.deliveredCommitSha ?
          flow?.integration?.state==="merged" ? "已合入本地 main" : "已进入集成工作副本" : t.deliveredCommitSha ? "成果已保存，等待整合" : "等待交付"),
        note("回收", t.cleanupError ?? (t.worktreeCleaned ? "已回收" : t.worktreePath ? "保留工作副本" : "未分配工作副本")));
      panel.append(facts);
      if (t.pendingQuestion || t.lastError) panel.append(callout("warn","主对话处理中",t.lastError ?? t.pendingQuestion!));
      if (t.latestSummary) panel.append(reportText(t.latestSummary,true));
      if ((t.status === "running" || t.status === "queued") && (t.engine !== "gemini_subagent" || t.status === "queued"))
        panel.append(action("停止当前轮次","stop-"+t.id,()=>this.handlers.stop(t),"btn btn-warn"));
      if (t.status === "running" && t.engine === "gemini_subagent") panel.append(el("p","muted","需要停止时，请回原对话终止宿主子代理。"));
      return;
    }
    if (this.section === "时间线") {
      panel.append(this.timeline.render("ticket",t.id,d.events.at(-1)?.id ?? 0,d.runs.map(r=>r.runId)));
      return;
    }
    panel.append(el("h2","section-title","验证与独立审查"));
    if(item && flow)panel.append(el("p",undefined,item.acceptance), this.checks(item,flow.id));
    if (!d.runs.some(r=>r.verificationSummary))panel.append(el("p","muted","尚无已记录的验证结果"));
    for (const run of d.runs.filter(r=>r.verificationSummary)) {const entry=el("section","evidence-card");entry.append(el("small","muted",run.runId),reportText(run.verificationSummary!));panel.append(entry);}
    if(t.reviewNote)panel.append(callout("info","审核意见",t.reviewNote));
    if (t.reportUri)panel.append(action("打开 Artifact 报告","report",()=>this.handlers.openArtifact(t.reportUri!)));
    const refs = el("dl","facts");if(t.deliveredCommitSha)refs.append(note("交付提交",t.deliveredCommitSha));
    if(t.mergeBaseSha)refs.append(note("整合前提交",t.mergeBaseSha));if(t.mergeResultSha)refs.append(note("整合后提交",t.mergeResultSha));
    if(refs.childElementCount)panel.append(refs);
    if(d.changesError)panel.append(callout("warn","变更读取失败",d.changesError));
    const changes=d.changes;
    if (!changes) return;
    panel.append(el("h2","section-title","文件变更 · "+changes.totalFiles));
    for (const f of changes.files) {
      panel.append(action(f.path,"diff-"+f.path,()=>void this.loadDiff(t.id,f.path,changes.snapshotHash,false),"flow-file"));
      const state=this.diff;
      if(state?.path===f.path && state.id===t.id && state.hash===changes.snapshotHash){
        const pre=el("pre","diff-code file-diff",state.text || (state.loading ? "正在读取…" : "没有文本差异"));pre.tabIndex=0;
        pre.dataset.scroll = t.id + "/" + f.path;
        pre.dataset.focus = "file-code-" + f.path;
        panel.append(pre);
        if(state.more){const more=action("加载更多","more",()=>void this.loadDiff(t.id,f.path,state.hash,true));more.disabled=state.loading;panel.append(more);}
      }
    }
  }

  private async loadDiff(id: string, path: string, hash: string, append: boolean) {
    const state=append ? this.diff : {id,path,hash,text:"",lines:0,chars:0,more:false,loading:false};
    if(!state || state.loading)return;
    this.diff=state;state.loading=true;this.draw();
    try {
      const p=await this.handlers.diff(id,path,state.lines,state.chars);
      if(state!==this.diff)return;
      if(p.snapshotHash!==hash) { this.diff=null; this.handlers.selectTicket(id); throw new Error("候选版本已变化，请重新打开文件。"); }
      if (append && state.chars === 0 && state.lines > 0) state.text += "\n";
      state.text += p.content;
      state.lines = p.nextOffsetLines;
      state.chars = p.nextOffsetChars;
      state.more = p.hasMore;
    } catch(e) {this.handlers.error((e as Error).message);}
    finally{state.loading=false;this.draw();}
  }
}
