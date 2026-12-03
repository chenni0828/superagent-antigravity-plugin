import type { EventPage, EventQuery, PanelEvent } from "../mcp-server/panel-events.js";
import { button, el } from "./dom.js";
import { timeElement } from "./local-time.js";

export class Timeline {
  private readonly host = el("section","timeline-view");
  private query: EventQuery | null = null;
  private entries: PanelEvent[] = [];
  private generation = 0;
  private observed = 0;
  private fetched = -1;
  private earlier = false;
  private later = false;
  private loading = false;
  private failure = "";
  private retryDirection: "old" | "new" = "new";
  private runs: string[] = [];

  constructor(private readonly load: (query: EventQuery) => Promise<EventPage>) {}

  reset() {
    this.generation++;
    this.query = null;
    this.entries = [];
    this.fetched = -1;
    this.observed = 0;
    this.earlier = this.later = this.loading = false;
    this.failure = "";
    this.host.replaceChildren();
  }

  render(kind: EventQuery["kind"], id: string, latestId: number, runs: string[] = []): HTMLElement {
    if (this.query?.id !== id || this.query.kind !== kind) {
      this.reset();
      this.query = {kind,id,...(kind === "ticket" ? {milestones:true} : {})};
    }
    this.runs = runs;
    this.observed = Math.max(this.observed, latestId);
    if (!this.loading && !this.failure && this.observed > this.fetched) void this.fetch("new");
    return this.host;
  }

  private async fetch(direction: "old" | "new") {
    if (!this.query || this.loading) return;
    const generation = this.generation, watermark = this.observed;
    const before = direction === "old" ? this.entries[0]?.id : undefined;
    const after = direction === "new" && this.fetched >= 0 ? this.entries.at(-1)?.id ?? this.fetched : undefined;
    this.loading = true;
    this.retryDirection = direction;
    this.failure = "";
    this.draw();
    try {
      const page = await this.load({...this.query,before,after});
      if (generation !== this.generation) return;
      if (direction === "old") {
        this.entries.unshift(...page.events);
        this.earlier = page.hasMore;
      } else {
        this.entries.push(...page.events);
        if (after === undefined) this.earlier = page.hasMore;
        this.later = after !== undefined && page.hasMore;
        this.fetched = watermark;
      }
    } catch (error) {
      if (generation === this.generation) this.failure = (error as Error).message;
    } finally {
      if (generation === this.generation) {
        this.loading = false;
        this.draw();
        if (!this.failure && this.fetched < this.observed) void this.fetch("new");
      }
    }
  }

  private draw() {
    const firstVisible = [...this.host.querySelectorAll<HTMLElement>("[data-event]")].find(row=>row.getBoundingClientRect().top >= 60);
    const anchor = firstVisible?.dataset.event;
    const y = firstVisible?.getBoundingClientRect().top;
    const focused = this.host.contains(document.activeElement) ? (document.activeElement as HTMLElement).dataset.focus : undefined;
    const elements: HTMLElement[] = [];
    if (this.query?.kind === "ticket") {
      const filter = el("select"); filter.dataset.focus = "event-filter";
      filter.setAttribute("aria-label","时间线显示范围");
      filter.add(new Option("里程碑与异常","milestones"));
      filter.add(new Option("全部事件","all"));
      for (const runId of this.runs) filter.add(new Option("执行轮次 · " + runId,runId));
      filter.value = this.query.runId ?? (this.query.milestones ? "milestones" : "all");
      filter.onchange = () => {
        const value=filter.value, previous = this.query!, latest=this.observed;
        this.reset(); this.observed=latest;
        this.query={kind:previous.kind,id:previous.id,milestones:value==="milestones",
          ...(value!=="all" && value!=="milestones" ? {runId:value} : {})};
        void this.fetch("new");
      };
      elements.push(filter);
    }
    const control = (label:string,key:string,dir:"new"|"old") => {
      const b=button(label,"btn btn-quiet"); b.dataset.focus=key; b.disabled=this.loading;
      b.onclick=()=>void this.fetch(dir); elements.push(b);
    };
    if (this.later) control("读取后续记录","events-new","new");
    const list=el("ol","timeline");
    for(const event of [...this.entries].reverse()){
      const row=el("li");row.dataset.event=String(event.id);
      row.append(timeElement(event.createdAt),el("strong",undefined,event.message),
        el("small","muted",[event.kind,event.model,event.runId].filter(Boolean).join(" · ")));
      list.append(row);
    }
    elements.push(list);
    if(this.earlier)control("加载更早记录","events-old","old");
    if(this.failure){
      elements.push(el("p","muted",this.failure));
      control("重试","events-retry",this.retryDirection);
    } else if(this.loading || !this.entries.length) elements.push(el("p","muted",this.loading?"正在读取记录…":"暂无记录"));
    this.host.replaceChildren(...elements);
    if(focused)this.host.querySelector<HTMLElement>('[data-focus="'+CSS.escape(focused)+'"]')?.focus({preventScroll:true});
    if(anchor && y !== undefined && window.scrollY > 0){
      const next=this.host.querySelector<HTMLElement>('[data-event="'+anchor+'"]');
      if(next)window.scrollBy(0,next.getBoundingClientRect().top-y);
    }
  }
}
