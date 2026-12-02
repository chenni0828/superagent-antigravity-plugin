import { reportText } from "./report-text.js";
import { hasCurrentDelivery, ticketStage, ticketStatusLabel, type TicketFilter } from "./ticket-stage.js";
import type { DashboardSnapshot } from "../mcp-server/context.js";
import { HISTORY_PAGE_SIZE, type FileChangeEntry, type FileDiffPage, type FollowupRecord, type TicketRecord } from "../shared/types.js";
import { button, callout, el, panelTitle, sectionHead } from "./dom.js";

export type FollowupPreview = Pick<FollowupRecord, "id" | "source" | "createdAt" | "status"> & { promptPreview: string };

export interface TicketBoardCallbacks {
  onBack: () => void;
  onAttachTicket: (ticketId: string) => void;
  onSelectTicket: (ticketId: string) => void;
  onRefresh: () => void;
  onListChange: () => void;
  onLifecycle: (id: string, action: "archive" | "delete") => void;
  onStopTicket: (ticket: TicketRecord) => Promise<void>;
  onReplayFollowup: (ticket: TicketRecord, followupId: number) => Promise<void>;
  onDirectFollowup: (ticket: TicketRecord, prompt: string) => Promise<boolean>;
  onAskOrchestratorReview: (ticket: TicketRecord, runId?: string) => Promise<void>;
  onDraftOutOfScopeTicket: (ticket: TicketRecord, runId?: string) => Promise<void>;
  onAskOrchestratorFinalize: (ticket: TicketRecord, reportRunId?: string) => Promise<void>;
  onOpenFileInAuxPane: (fileUri: string) => Promise<void>;
  onListTicketFollowups: (ticketId: string) => Promise<FollowupPreview[] | null>;
  onLoadFileDiff: (
    ticketId: string,
    filePath: string,
    offsetLines: number,
    offsetChars: number
  ) => Promise<FileDiffPage | null>;
}

interface DiffViewerState {
  ticketId: string;
  filePath: string;
  snapshotHash: string;
  lines: string[];
  nextOffsetLines: number;
  nextOffsetChars: number;
  totalLines: number;
  hasMore: boolean;
  loading: boolean;
  stale: boolean;
}

type TicketDetail = NonNullable<DashboardSnapshot["selectedTicketDetail"]>;

const GEMINI_STATE_LABELS: Record<TicketRecord["geminiSubagentState"], string> = {
  none: "未启动",
  running: "运行中",
  idle: "待命（可唤醒）",
  killed: "已销毁（需新建）",
};

function statusBadge(ticket: DashboardSnapshot["tickets"][number], reviewStale = false): HTMLElement {
  const badge = el("span", `badge badge-${ticket.status}`, ticketStatusLabel(ticket, reviewStale));
  badge.dataset.stage = ticketStage(ticket);
  return badge;
}

function fileStatus(file: FileChangeEntry): string {
  if (file.snapshotError) return file.snapshotError;
  const states = [file.committedSinceBase && "已提交", file.staged && "已暂存",
    file.unstaged && "未暂存", file.untracked && "未跟踪"].filter(Boolean);
  if (states.length > 1) return states.join(" + ");
  const labels = { added: "新增", deleted: "删除", renamed: "重命名", modified: "修改", untracked: "未跟踪", committed: "已提交" };
  return labels[file.status];
}

function logLine(level: string, parts: string[], message: string): HTMLElement {
  const line = el("div", `log-line ${level}`);
  const [ts, kind] = parts.length > 1 ? parts : [undefined, parts[0]];
  if (ts) line.append(el("span", "log-ts", ts));
  if (kind) line.append(el("span", "log-kind", kind));
  line.append(el("span", "log-msg", message));
  return line;
}

export class TicketBoardController {
  private query = "";
  private listRequest: { history?: "ended" | "archived"; offset?: number; historyQuery?: string } = {};
  public get historyRequest() { return this.listRequest; }
  private get filter(): TicketFilter { return this.listRequest.history ?? "active"; }

  private selectPage(filter: TicketFilter, offset = 0): void {
    this.listRequest = filter === "active" ? {} : { history: filter, offset, historyQuery: this.query.trim() };
    this.callbacks.onListChange();
  }
  private listPanel?: HTMLElement;
  private summaryCache?: { ticketId: string; source: string; element: HTMLElement };
  private expanded = new Set<string>();
  private disclosure(key: string, label: string, child: HTMLElement, toggle?: (open: boolean) => void): HTMLDetailsElement {
    const details = el("details", "inset disclosure");
    details.open = this.expanded.has(key);
    const summary = el("summary", "disclosure-summary");
    summary.append(el("span", "disclosure-chevron"), document.createTextNode(label));
    details.append(summary, child);
    details.ontoggle = () => {
      if (!details.isConnected) return;
      if (details.open) this.expanded.add(key);
      else this.expanded.delete(key);
      toggle?.(details.open);
    };
    return details;
  }

  private followupDrafts = new Map<string, string>();
  private sendingFollowups = new Set<string>();
  private composingFollowup = false;
  private diffState: DiffViewerState | null = null;
  private diffRequest = 0;
  private listScrollY = 0;
  private lastViewedId: string | null = null;
  private preview: { key: string; rows?: FollowupPreview[] | null } | null = null;
  private lastRenderArgs: {
    snapshot: DashboardSnapshot | null;
    selectedTicketId: string | null;
    canSendMessage: boolean;
    backLabel: string;
  } | null = null;

  constructor(
    private readonly mount: HTMLElement,
    private readonly callbacks: TicketBoardCallbacks
  ) {}

  private rerenderNow(): void {
    if (this.lastRenderArgs) {
      this.render(
        this.lastRenderArgs.snapshot,
        this.lastRenderArgs.selectedTicketId,
        this.lastRenderArgs.canSendMessage,
        false,
        this.lastRenderArgs.backLabel
      );
    }
  }

  private async loadDiff(ticketId: string, filePath: string, snapshotHash: string, append = false, stale = false): Promise<void> {
    const previous = append ? this.diffState : null;
    const request = ++this.diffRequest;
    const state: DiffViewerState = {
      ticketId, filePath, snapshotHash, lines: previous?.lines ?? [], totalLines: previous?.totalLines ?? 0,
      nextOffsetLines: previous?.nextOffsetLines ?? 0, nextOffsetChars: previous?.nextOffsetChars ?? 0,
      hasMore: false, loading: true, stale,
    };
    this.diffState = state;
    const page = await this.callbacks.onLoadFileDiff(ticketId, filePath, state.nextOffsetLines, state.nextOffsetChars);
    if (request !== this.diffRequest || this.diffState !== state) return;
    if (!page || page.ticketId !== ticketId || page.filePath !== filePath) {
      this.diffState = null;
    } else if (page.snapshotHash !== snapshotHash) {
      // The file changed between the dashboard sample and the Git read.
      state.lines = [];
      state.loading = false;
      state.stale = true;
      this.callbacks.onRefresh();
    } else {
      const lines = page.offsetLines < page.totalLines ? page.content.split("\n") : [];
      if (state.nextOffsetChars) {
        state.lines[state.lines.length - 1] += lines.shift()!;
      }
      state.lines.push(...lines);
      state.nextOffsetLines = page.nextOffsetLines;
      state.nextOffsetChars = page.nextOffsetChars;
      state.totalLines = page.totalLines;
      state.hasMore = page.hasMore;
      state.loading = false;
      state.stale = false;
    }
    this.rerenderNow();
  }

  public render(
    snapshot: DashboardSnapshot | null,
    selectedTicketId: string | null,
    canSendMessage: boolean,
    background = false,
    backLabel = "返回工单列表"
  ): void {
    const previous = this.lastRenderArgs;
    const previousId = previous?.selectedTicketId;
    const sameDetail = Boolean(selectedTicketId && selectedTicketId === previousId);
    this.lastRenderArgs = { snapshot, selectedTicketId, canSendMessage, backLabel };

    const active = document.activeElement instanceof HTMLElement && this.mount.contains(document.activeElement)
      ? document.activeElement : null;
    const detail = snapshot?.selectedTicketDetail?.ticket.id === selectedTicketId
      ? snapshot.selectedTicketDetail : null;
    const diff = this.diffState;
    let resetDiff = false;
    let removedFile: string | undefined;
    if (diff) {
      const sample = detail?.changes;
      if (selectedTicketId !== diff.ticketId || (!sample && detail?.workspaceState !== "unsampled")) {
        this.diffState = null;
      } else if (sample && !sample.files.some(file => file.path === diff.filePath)) {
        removedFile = diff.filePath;
        this.diffState = null;
      } else if (sample && (diff.snapshotHash !== sample.snapshotHash ||
          (diff.stale && !diff.loading && snapshot !== previous?.snapshot))) {
        resetDiff = true;
        void this.loadDiff(diff.ticketId, diff.filePath, sample.snapshotHash, false, true);
      }
    }
    if (background && sameDetail && this.composingFollowup && !resetDiff && !removedFile) return;
    if (!sameDetail) {
      this.composingFollowup = false;
      this.preview = null;
    }

    if (!previousId && selectedTicketId) this.listScrollY = window.scrollY;
    if (selectedTicketId) this.lastViewedId = selectedTicketId;
    this.mount.classList.toggle("has-selection", Boolean(selectedTicketId));
    if (!this.listPanel) {
      this.listPanel = this.buildListPanel();
      this.mount.append(this.listPanel);
    }
    if (snapshot) this.updateList(snapshot);
    const oldPanel = this.listPanel.nextElementSibling;
    const followup = sameDetail && active instanceof HTMLInputElement && active.dataset.followupTicket
      ? { start: active.selectionStart, end: active.selectionEnd } : null;
    const scrollLog = sameDetail ? oldPanel?.querySelector('[data-log="events"]')?.scrollTop : 0;
    const oldDiff = sameDetail && !resetDiff ? oldPanel?.querySelector(".diff-code") : null;
    const scrollDiff = [oldDiff?.scrollLeft ?? 0, oldDiff?.scrollTop ?? 0] as const;
    const panel = detail
      ? this.renderDetailPanel(detail, snapshot!.queuedFollowups, canSendMessage)
      : el("section", selectedTicketId ? "panel ticket-loading" : "ticket-placeholder");
    if (removedFile) panel.querySelector(".files-section")?.append(el("p", "muted",
      `${removedFile} 的旧 Diff 已过期，该文件已不在变更列表中。`));
    if (!detail) {
      const missing = selectedTicketId && snapshot && !snapshot.tickets.some(t => t.id === selectedTicketId);
      const message = !selectedTicketId ? (snapshot?.tickets.length ? "选择工单查看详情" : "")
        : missing ? `找不到工单 ${selectedTicketId}。` : `正在读取工单 ${selectedTicketId}…`;
      if (message) panel.append(el("p", "empty compact", message));
    }
    const back = button(`← ${backLabel}`, "btn btn-quiet ticket-back");
    if (selectedTicketId) {
      back.onclick = this.callbacks.onBack;
      panel.prepend(back);
    }
    if (oldPanel) oldPanel.replaceWith(panel);
    else this.mount.append(panel);

    const log = panel.querySelector('[data-log="events"]');
    if (log && scrollLog) log.scrollTop = scrollLog;
    panel.querySelector(".diff-code")?.scrollTo(...scrollDiff);
    if (followup) {
      const input = panel.querySelector<HTMLInputElement>("input[data-followup-ticket]");
      input?.focus({ preventScroll: true });
      if (input && followup.start !== null && followup.end !== null) input.setSelectionRange(followup.start, followup.end);
    } else if (sameDetail && active?.matches("button, summary") && oldPanel?.contains(active)) {
      const controls = Array.from(panel.querySelectorAll<HTMLElement>("button, summary"));
      const equivalent = controls.find(control => control.tagName === active.tagName &&
        control.className === active.className && control.textContent === active.textContent &&
        control.closest(".file-row")?.textContent === active.closest(".file-row")?.textContent);
      equivalent?.focus({ preventScroll: true });
    } else if (selectedTicketId && !sameDetail && back.getClientRects().length) {
      window.scrollTo(0, 0);
      back.focus({ preventScroll: true });
    } else if (!selectedTicketId && previousId) {
      window.scrollTo(0, this.listScrollY);
      this.listPanel.querySelector<HTMLButtonElement>(`[data-ticket-id="${CSS.escape(previousId)}"]`)?.focus({ preventScroll: true });
    }
  }

  private buildListPanel(): HTMLElement {
    const panel = el("section", "panel ticket-panel");
    const head = el("div", "panel-head");
    const refresh = button("刷新", "btn btn-quiet");
    refresh.onclick = () => this.callbacks.onRefresh();
    head.append(panelTitle("工单"), refresh);

    const toolbar = el("div", "execution-toolbar");
    const search = el("input", "execution-search");
    search.type = "search";
    search.placeholder = "搜索工单标题或编号";
    search.setAttribute("aria-label", search.placeholder);
    search.value = this.query;
    search.oninput = () => {
      this.query = search.value;
      if (this.filter !== "active") this.selectPage(this.filter);
      else if (this.lastRenderArgs?.snapshot) this.updateList(this.lastRenderArgs.snapshot);
    };

    const filters = el("div", "execution-filters");
    filters.setAttribute("role", "group");
    filters.setAttribute("aria-label", "执行状态");
    const choices: [TicketFilter, string][] = [
      ["active", "活跃"], ["ended", "已结束"], ["archived", "已归档"],
    ];
    for (const [value, label] of choices) {
      const option = button(label, "stage-filter");
      option.dataset.filter = value;
      option.onclick = () => this.selectPage(value);
      filters.append(option);
    }
    search.onkeydown = event => {
      if (event.key === "Enter" && /^T-\d+$/i.test(search.value.trim())) this.callbacks.onSelectTicket(search.value.trim().toUpperCase());
    };
    toolbar.append(search, filters);
    const list = el("div", "ticket-list");
    panel.append(head, toolbar, list);
    return panel;
  }

  private updateList(snapshot: DashboardSnapshot): void {
    if (!this.listPanel) return;
    const search = this.query.trim().toLowerCase();
    const matches = this.filter === "active" ? snapshot.tickets.filter(t =>
      t.title.toLowerCase().includes(search) || t.id.toLowerCase().includes(search)) : snapshot.history;
    const counts = snapshot.counts;
    for (const option of this.listPanel.querySelectorAll<HTMLButtonElement>("[data-filter]")) {
      const stage = option.dataset.filter as TicketFilter;
      option.setAttribute("aria-pressed", String(stage === this.filter));
      let count = option.querySelector(".count");
      if (!count) {
        count = el("span", "count");
        option.append(count);
      }
      count.textContent = String(counts[stage]);
    }

    const list = this.listPanel.querySelector<HTMLElement>(".ticket-list")!;
    const previousScroll = list.scrollTop;
    const active = document.activeElement instanceof HTMLElement ? document.activeElement.dataset.ticketId : null;
    const profiles = new Map(snapshot.profiles.map(p => [p.id, p.name]));
    const rows = matches.map(t => {
      const row = button("", "ticket-item");
      row.dataset.ticketId = t.id;
      if (t.id === this.lastViewedId) row.setAttribute("aria-current", "true");
      row.onclick = () => this.callbacks.onSelectTicket(t.id);
      const top = el("span", "ticket-top");
      const stale = snapshot.selectedTicketDetail?.ticket.id === t.id && snapshot.selectedTicketDetail.reviewStale;
      top.append(el("span", "ticket-title", t.title), statusBadge(t, stale));
      const meta = el("span", "ticket-meta");
      meta.append(el("span", "mono", t.id), el("span", undefined, profiles.get(t.profileId) ?? t.profileId));
      row.append(top, meta);
      return row;
    });
    if (rows.length) {
      list.replaceChildren(...rows);
      list.scrollTop = previousScroll;
      if (active) list.querySelector<HTMLButtonElement>(`[data-ticket-id="${CSS.escape(active)}"]`)?.focus({ preventScroll: true });
    } else {
      const message = search || counts.active || counts.ended || counts.archived
        ? "没有符合条件的工单。" : "在 Antigravity 原生对话中描述任务即可派单。";
      list.replaceChildren(el("p", "empty compact", message));
    }
    if (this.filter === "archived") for (const id of snapshot.pendingCleanup) {
      const retry = button(id + " · 续办删除清理", "btn btn-quiet");
      retry.onclick = () => this.callbacks.onLifecycle(id, "delete");
      list.append(retry);
    }
    const offset = this.listRequest.offset ?? 0;
    if (this.filter !== "active" && (offset > 0 || snapshot.historyHasMore)) {
      for (const [label, step] of [["上一页", -HISTORY_PAGE_SIZE], ["下一页", HISTORY_PAGE_SIZE]] as const) {
        const btn = button(label, "btn btn-quiet");
        btn.disabled = step < 0 ? offset === 0 : !snapshot.historyHasMore;
        btn.onclick = () => this.selectPage(this.filter, offset + step);
        list.append(btn);
      }
    }
  }

  private renderDetailPanel(
    detail: TicketDetail,
    allFollowups: DashboardSnapshot["queuedFollowups"],
    canSendMessage: boolean
  ): HTMLElement {
    const { ticket, runs, events, changes, changesError } = detail;
    const queued = allFollowups.find((f) => f.ticketId === ticket.id);

    const panel = el("section", "panel detail-panel");

    // 头部：编号 + 标题 + 状态
    const head = el("div", "panel-head");
    const titleStack = el("div", "title-stack");
    titleStack.append(el("span", "mono", ticket.id), panelTitle(ticket.title));
    const refresh = button("刷新", "btn btn-quiet");
    refresh.onclick = () => this.callbacks.onRefresh();
    head.append(titleStack, statusBadge(ticket, detail.reviewStale), refresh);
    panel.append(head);

    const scope = el("div", "disclosure-body stack");
    if (ticket.mandate) {
      const mandate = el("p", "mandate");
      mandate.textContent = ticket.mandate;
      scope.append(mandate);
    }
    const profile = this.lastRenderArgs?.snapshot?.profiles.find(p => p.id === ticket.profileId);
    scope.append(el("p", "muted", `执行者 · ${profile?.name ?? ticket.profileId}`));
    const writePermission = ticket.engine === "codex_cli"
      ? ticket.sandboxMode === "workspace-write" ? "工作区可写" : ticket.sandboxMode === "read-only" ? "只读" : "尚未记录"
      : ticket.deliverableKind === "report" ? "只读审查" : "可修改授权范围内的工作副本";
    scope.append(el("p", "muted", `写权限 · ${writePermission}`));
    scope.append(el("p", "muted", `本轮委派策略 · ${ticket.allowSubagents ? "允许" : "禁止"}`));
    const reviewPolicy = ticket.deliverableKind === "report"
      ? "只读审查，交付原生报告" : ticket.requireReview ? "保存前审核改动" : "允许直接保存改动";
    scope.append(el("p", "muted", `交付约定 · ${reviewPolicy}`));
    if (ticket.deliverableKind === "changes" && ticket.codingGuidelines) {
      scope.append(this.disclosure(ticket.id + "-guidelines", "编码与审核规范", el("pre", undefined, ticket.codingGuidelines)));
    }
    if (ticket.dispatchId) scope.append(el("p", "muted mono", `派单编号 · ${ticket.dispatchId}`));
    if (ticket.sourceTicketId) {
      const source = button(`查看来源工单 ${ticket.sourceTicketId}`, "btn btn-quiet");
      source.onclick = () => this.callbacks.onSelectTicket(ticket.sourceTicketId!);
      scope.append(source);
    }

    // 技术元信息：单一 L2 内嵌块承载全部键值
    const meta = el("dl", "inset meta-grid");
    const addMeta = (label: string, value: string) => {
      const item = el("div");
      item.append(el("dt", undefined, label), el("dd", undefined, value));
      meta.append(item);
    };
    addMeta("引擎", ticket.engine === "codex_cli" ? "Codex CLI" : "Gemini 原生子代理");
    addMeta("工作区根目录", ticket.workspaceRoot);
    addMeta("工作副本路径", ticket.worktreePath ?? "（未登记）");
    addMeta("分支", ticket.branchName ?? "（未绑定）");
    if (ticket.modelUsed) addMeta("执行模型", ticket.modelUsed);
    if (ticket.reasoningEffortUsed) addMeta("推理档位", ticket.reasoningEffortUsed);
    addMeta("基准提交", ticket.baseCommitSha.slice(0, 8));
    if (ticket.baselineMode === "working_tree") {
      const source = ["工作区快照"];
      if (ticket.originHeadSha) source.push(`建单时 HEAD ${ticket.originHeadSha.slice(0, 8)}`);
      else source.push("无首次提交");
      if (ticket.dirtyFileCountAtCreation !== null) source.push(`${ticket.dirtyFileCountAtCreation} 个未提交文件`);
      addMeta("基线来源", source.join(" · "));
    } else if (ticket.baselineMode === "ref") {
      addMeta("基线来源", `指定引用 · ${ticket.baselineRef ?? ticket.baseCommitSha.slice(0, 8)}`);
    }
    if (ticket.codexThreadId) {
      addMeta("Codex 线程", `${ticket.codexThreadId.slice(0, 12)}…`);
    }
    if (ticket.engine === "gemini_subagent") {
      addMeta(
        "子代理配置",
        `当前对话模型 · ${ticket.geminiWorkspaceMode ?? "share"}`
      );
      addMeta(
        "子代理状态",
        ticket.geminiSubagentId
          ? `${GEMINI_STATE_LABELS[ticket.geminiSubagentState]} (${ticket.geminiSubagentId.slice(0, 10)}…)`
          : GEMINI_STATE_LABELS[ticket.geminiSubagentState]
      );
    }
    if (ticket.deliveredCommitSha) {
      addMeta(
        hasCurrentDelivery(ticket) ? "已交付提交" : "上次交付提交",
        `${ticket.deliveredCommitSha.slice(0, 10)}${ticket.worktreeCleaned ? "（工作区已清理）" : ""}`
      );
    }
    if (ticket.engine === "codex_cli") {
      addMeta(
        "Tokens",
        `in ${ticket.tokenUsage.inputTokens.toLocaleString()} / out ${ticket.tokenUsage.outputTokens.toLocaleString()}`
      );
    }
    if (ticket.activeDispatchId) addMeta("本轮请求", ticket.activeDispatchId);
    if (ticket.activeRunId) addMeta("当前轮次", ticket.activeRunId);
    const waiting = ticket.status === "needs_input";
    let reply: HTMLElement | undefined;
    if (!ticket.worktreeCleaned && ticket.status !== "archived") {
      if (ticket.engine === "codex_cli") {
        const form = this.renderFollowup(ticket);
        reply = waiting ? form : this.disclosure(ticket.id + "-reply", `追问 Codex · ${ticket.id}`, form);
      } else if (canSendMessage) {
        const attach = button(waiting ? "在原对话回复" : "在原对话追问", "btn btn-quiet");
        attach.onclick = () => this.callbacks.onAttachTicket(ticket.id);
        reply = attach;
      }
    }

    const callouts = el("div", "stack");
    if (waiting) {
      const question = el("div", "stack ticket-question");
      question.append(callout("warn", "等待你的回复",
        ticket.pendingQuestion ? reportText(ticket.pendingQuestion) : "执行者正在等待补充信息。"));
      if (reply) question.append(reply);
      else question.append(el("p", "muted", "请在原任务的对话侧栏中回复。"));
      callouts.append(question);
    }
    if (ticket.lastError) {
      callouts.append(callout("danger", "错误信息", ticket.lastError));
    }
    if (ticket.latestSummary) {
      if (this.summaryCache?.ticketId !== ticket.id || this.summaryCache.source !== ticket.latestSummary) {
        this.summaryCache = {
          ticketId: ticket.id, source: ticket.latestSummary,
          element: callout("info", "最新摘要", reportText(ticket.latestSummary, true)),
        };
      }
      callouts.append(this.summaryCache.element);
    }
    if (callouts.childElementCount > 0) panel.append(callouts);

    // 操作区：直接落在 L1 容器上
    const actionArea = el("div", "stack");
    for (const followup of detail.failedFollowups) {
      const item = el("div", "stack");
      item.append(logLine("", [`追问 #${followup.id} 送达失败`, followup.deliveryError ?? ""], followup.prompt));
      const replay = button("重放追问", "btn btn-quiet");
      replay.onclick = async () => {
        replay.disabled = true;
        await this.callbacks.onReplayFollowup(ticket, followup.id);
      };
      item.append(replay);
      actionArea.append(item);
    }
    if (queued) actionArea.append(this.renderQueuedFollowups(queued));
    else this.preview = null;

    const actions = el("div", "row");
    if (waiting && canSendMessage &&
        (runs[0]?.outcome === "out_of_scope" || ticket.pendingQuestion?.startsWith("[超出原授权范围]"))) {
      const draft = button("按超范围内容起草新工单", "btn btn-quiet");
      draft.onclick = () => void this.callbacks.onDraftOutOfScopeTicket(ticket, detail.runs[0]?.runId);
      actions.append(draft);
    }
    if (hasCurrentDelivery(ticket) && detail.reviewStale) actionArea.append(callout("warn", "保存后已变化", "请重新派发并审核当前工作副本。"));
    else if (detail.reviewStale) actionArea.append(callout("warn", "审核已失效", "当前改动与已审核的快照不同。"));
    if ((ticket.status === "review_required" || (detail.reviewStale && !hasCurrentDelivery(ticket))) && canSendMessage) {
      const reviewBtn = button(detail.reviewStale ? "改动已变化，请主调度重新审核" : "请主调度审核改动", "btn btn-warn");
      reviewBtn.addEventListener("click", () =>
        this.callbacks.onAskOrchestratorReview(ticket, detail.runs[0]?.runId)
      );
      actions.append(reviewBtn);
    }
    if (ticket.reportUri) {
      const open = button("查看报告", "btn btn-primary");
      open.onclick = () => void this.callbacks.onOpenFileInAuxPane(ticket.reportUri!);
      actions.append(open);
    }
    if (ticket.status === "ready" && !ticket.worktreeCleaned && !detail.reviewStale && canSendMessage) {
      const label = ticket.deliverableKind === "report" ? "生成原生报告"
        : hasCurrentDelivery(ticket) ? "核验并收尾" : "保存到工单分支";
      const finalizeBtn = button(label, "btn btn-ok");
      const sampled = detail.workspaceState === "dirty" || detail.workspaceState === "clean";
      const reportRun = ticket.deliverableKind === "report" ? runs[0] : undefined;
      if ((!hasCurrentDelivery(ticket) && !sampled) || detail.reportBlockedReason) {
        finalizeBtn.disabled = true;
        finalizeBtn.title = detail.reportBlockedReason ?? changesError ?? "请先核验工作副本";
      } else if (ticket.deliverableKind === "report" && reportRun?.outcome !== "ready") {
        finalizeBtn.disabled = true;
        finalizeBtn.title = "请刷新当前报告轮次";
      }
      finalizeBtn.addEventListener("click", () =>
        this.callbacks.onAskOrchestratorFinalize(ticket, reportRun?.runId)
      );
      actions.append(finalizeBtn);
    }
    if (detail.reportCleanupPending) {
      const cleanup = button("重试清理工作副本", "btn btn-quiet");
      cleanup.disabled = !canSendMessage;
      if (cleanup.disabled) cleanup.title = "请在原对话侧栏重试清理";
      cleanup.onclick = () => void this.callbacks.onAskOrchestratorFinalize(ticket);
      actions.append(cleanup);
    }
    if (ticket.status === "running" || ticket.status === "queued") {
      const stopBtn = button(ticket.status === "queued" ? "取消等待" : "停止当前轮次", "btn btn-danger");
      if (ticket.status === "running" && ticket.engine === "gemini_subagent" && !canSendMessage) {
        stopBtn.disabled = true;
        stopBtn.title = "请在对话侧栏中由主调度终止运行中的 Gemini 子代理";
      } else {
        stopBtn.addEventListener("click", () => this.callbacks.onStopTicket(ticket));
      }
      actions.append(stopBtn);
    }
    if (ticket.reportUri) {
      actions.append(el("span", "muted", "在原对话 Overview → Artifacts 批注"));
    }
    if (detail.reportBlockedReason && ticket.status === "ready" && detail.reportBlockedReason !== changesError) {
      actionArea.prepend(callout("warn", "报告交付受阻", detail.reportBlockedReason));
    }
    if (actions.childElementCount > 0) actionArea.append(actions);
    if (!canSendMessage && (ticket.status === "review_required" || ticket.status === "ready" && ticketStage(ticket) === "attention")) {
      actionArea.append(el("p", "muted", "请在原任务的对话侧栏中审核或交付。"));
    }
    if (reply && !waiting) actionArea.append(reply);
    if (actionArea.childElementCount > 0) panel.append(actionArea);
    panel.append(this.disclosure(ticket.id + "-scope", "派单与授权", scope));
    panel.append(this.disclosure(ticket.id + "-meta", "技术详情", meta));

    // 变更文件（含未跟踪新文件）
    const filesSection = el("div", "section files-section");
    filesSection.append(
      sectionHead(
        "变更文件",
        changes?.totalFiles,
        changes ? `快照 ${changes.snapshotHash.slice(0, 10)}` : undefined
      )
    );
    if (changesError) {
      const retry = button("重新检查", "btn btn-quiet");
      retry.onclick = this.callbacks.onRefresh;
      filesSection.append(callout("danger", detail.workspaceState === "missing" ? "工作副本目录缺失" : "无法读取变更", changesError), retry);
    } else if (changes && changes.files.length > 0) {
      const fileList = el("div", "inset flush file-list");
      for (const f of changes.files) {
        const row = el("div", "file-row");
        const isViewing =
          this.diffState?.ticketId === ticket.id && this.diffState.filePath === f.path;
        if (isViewing) row.classList.add("is-selected");
        const link = button(f.path, "file-link");
        link.title = "在侧栏打开文件";
        link.addEventListener("click", () => this.callbacks.onOpenFileInAuxPane(f.fileUri));

        const right = el("div", "file-actions");
        const diffBtn = button(isViewing ? "收起" : "Diff", "btn btn-quiet btn-xs");
        diffBtn.onclick = () => {
          if (isViewing) this.diffState = null;
          else void this.loadDiff(ticket.id, f.path, changes.snapshotHash);
          this.rerenderNow();
        };
        right.append(
          el(
            "span",
            `badge badge-file${f.untracked ? " is-untracked" : ""}`,
            fileStatus(f)
          ),
          diffBtn
        );
        row.append(link, right);
        fileList.append(row);
      }
      filesSection.append(fileList);

      if (this.diffState && this.diffState.ticketId === ticket.id) {
        filesSection.append(this.renderDiffViewer(this.diffState));
      }
    } else {
      filesSection.append(
        el(
          "p",
          "empty compact",
          ticket.worktreeCleaned
            ? ticket.deliveredBranch ? `工作副本已清理，已保存至 ${ticket.deliveredBranch}` : "工作副本已清理。"
            : !ticket.worktreePath ? "等待登记执行者的工作副本。"
              : !changes ? "尚未核验工作副本。" : "当前无未交付变更。"
        )
      );
    }
    if (ticket.deliverableKind !== "report" || changes?.totalFiles || changesError) panel.append(filesSection);

    // 实际发生的子代理委派
    if (ticket.delegations.length > 0) {
      const delSection = el("div", "section");
      const delLog = el("div", "inset log");
      for (const d of ticket.delegations) {
        delLog.append(logLine("", [d.toolOrType], d.summary));
      }
      delSection.append(delLog);
      panel.append(this.disclosure(ticket.id + "-delegations", `委派事件（${ticket.delegations.length} 条）`, delSection));
    }

    if (runs.length > 0) {
      const history = el("div", "inset log");
      const status = { running: "执行中", completed: "轮次已结束", failed: "失败", stopped: "已停止" };
      const outcome = { ready: "成果已就绪", needs_input: "待补充信息", blocked: "受阻", out_of_scope: "超出授权" };
      for (const run of runs) {
        const when = `${new Date(run.endedAt ?? run.startedAt).toLocaleString()} ${run.endedAt ? "结束" : "开始"}`;
        const label = run.status === "completed" && run.outcome ? outcome[run.outcome] : status[run.status];
        history.append(logLine(run.status === "failed" ? "error" : "", [when, label],
          `${run.engine === "codex_cli" ? "Codex" : "Gemini"} · ${run.runId}`));
        if (run.errorMessage) history.append(this.disclosure(`${ticket.id}-error-${run.runId}`, "错误信息",
          el("p", "disclosure-body", run.errorMessage)));
      }
      panel.append(this.disclosure(ticket.id + "-runs", `最近执行轮次 · ${runs.length}`, history));
    }
    if (events.length > 0) {
      const logBox = el("div", "inset log");
      logBox.dataset.log = "events";
      for (const ev of events) {
        logBox.append(logLine(ev.level, [ev.createdAt.slice(11, 19), ev.kind], ev.message));
      }
      panel.append(this.disclosure(ticket.id + "-events", `执行日志 · ${events.length}`, logBox));
    }

    if (ticket.status !== "running") {
      const archive = button(ticket.status === "archived" ? "查看归档清理" : "归档工单", "btn btn-quiet");
      archive.onclick = () => this.callbacks.onLifecycle(ticket.id, "archive");
      const remove = button("预览删除工单", "btn btn-warn");
      remove.onclick = () => this.callbacks.onLifecycle(ticket.id, "delete");
      panel.append(archive, this.disclosure(ticket.id + "-danger", "危险区", remove));
    }
    if (ticket.status === "archived" && ticket.worktreePath && !ticket.worktreeCleaned && detail.workspaceState !== "missing")
      titleStack.append(el("span", "badge", "保留工作副本"));
    return panel;
  }

  private renderQueuedFollowups(head: DashboardSnapshot["queuedFollowups"][number]): HTMLElement {
    const key = `${head.ticketId}:${head.id}:${head.count}`;
    const rows = this.preview?.key === key ? this.preview.rows : undefined;
    const body = el("div", "disclosure-body stack");
    if (rows?.length) {
      for (const row of rows) body.append(logLine("", [new Date(row.createdAt).toLocaleString(),
        row.source === "review_rework" ? "审核返工" : "追问"], row.promptPreview));
    } else {
      body.textContent = rows === null ? "未能读取队列，可收起后重试。" : rows ? "队列已清空。" : "正在读取追问…";
    }
    const disclosure = this.disclosure(head.ticketId + "-queue", `排队追问 · ${head.count}`, body, open => {
      if (!open) {
        this.preview = null;
        return;
      }
      if (this.preview?.key === key) return;
      const request = { key } as NonNullable<typeof this.preview>;
      this.preview = request;
      void this.callbacks.onListTicketFollowups(head.ticketId).then(result => {
        if (this.preview !== request) return;
        request.rows = result?.filter(row => row.status === "queued") ?? null;
        this.rerenderNow();
      });
    });
    return disclosure;
  }

  private renderDiffViewer(state: DiffViewerState): HTMLElement {
    const viewer = el("div", "inset diff-viewer");
    const head = el("div", "diff-head");
    const info = el("div", "diff-info");
    info.append(
      el("span", "mono", state.filePath),
      el(
        "span",
        "muted",
        state.stale ? "旧 Diff 已过期，正在核验最新快照…"
        : state.loading && state.lines.length === 0
          ? "加载中…"
          : `${state.lines.length} / ${state.totalLines} 行`
      )
    );
    const closeBtn = button("收起", "btn btn-quiet btn-xs");
    closeBtn.addEventListener("click", () => {
      this.diffState = null;
      this.rerenderNow();
    });
    head.append(info, closeBtn);
    viewer.append(head);

    const code = el("pre", "diff-code");
    if (state.lines.length === 0 && !state.loading && !state.stale) {
      code.append(el("span", "diff-meta", "（无文本差异内容）"));
    } else {
      for (const rawLine of state.lines) {
        const lineClass =
          rawLine.startsWith("+++") || rawLine.startsWith("---") || rawLine.startsWith("diff --git")
            ? "diff-meta"
            : rawLine.startsWith("@@")
              ? "diff-hunk"
              : rawLine.startsWith("+")
                ? "diff-add"
                : rawLine.startsWith("-")
                  ? "diff-del"
                  : "diff-ctx";
        code.append(el("span", `diff-line ${lineClass}`, rawLine));
      }
    }
    viewer.append(code);

    if (state.hasMore) {
      const foot = el("div", "diff-foot");
      const moreBtn = button(state.loading ? "加载中…" : "加载更多", "btn btn-quiet btn-xs");
      moreBtn.disabled = state.loading;
      moreBtn.addEventListener("click", () => {
        void this.loadDiff(state.ticketId, state.filePath, state.snapshotHash, true);
        this.rerenderNow();
      });
      foot.append(moreBtn);
      viewer.append(foot);
    }

    return viewer;
  }

  private renderFollowup(ticket: TicketRecord): HTMLElement {
    const row = el("div", "followup");
    const input = el("input");
    input.type = "text";
    input.dataset.followupTicket = ticket.id;
    input.setAttribute("aria-label", `回复工单 ${ticket.id}`);
    input.placeholder = ticket.status === "running" ? "本轮结束后交给 Codex…" : `回复 Codex · ${ticket.id}`;
    input.value = this.followupDrafts.get(ticket.id) ?? "";
    input.addEventListener("compositionstart", () => {
      this.composingFollowup = true;
    });
    input.addEventListener("compositionend", () => {
      this.composingFollowup = false;
    });
    input.addEventListener("input", () => {
      this.followupDrafts.set(ticket.id, input.value);
      goBtn.disabled = !input.value.trim() || this.sendingFollowups.has(ticket.id);
    });

    const goBtn = button(ticket.status === "running" ? "加入队列" : "发送给 Codex");
    goBtn.disabled = !input.value.trim() || this.sendingFollowups.has(ticket.id);
    const submit = async () => {
      const draft = this.followupDrafts.get(ticket.id) ?? "";
      const text = draft.trim();
      if (!text || this.sendingFollowups.has(ticket.id)) return;
      this.sendingFollowups.add(ticket.id);
      goBtn.disabled = true;
      try {
        const ok = await this.callbacks.onDirectFollowup(ticket, text);
        if (ok && this.followupDrafts.get(ticket.id) === draft) this.followupDrafts.delete(ticket.id);
      } finally {
        this.sendingFollowups.delete(ticket.id);
        if (this.lastRenderArgs?.selectedTicketId === ticket.id) this.rerenderNow();
      }
    };

    goBtn.addEventListener("click", () => {
      void submit();
    });
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.isComposing) {
        e.preventDefault();
        void submit();
      }
    });

    row.append(input, goBtn);
    return row;
  }
}
