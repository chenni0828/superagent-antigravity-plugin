import type { DashboardSnapshot, DispatchUpdate } from "../mcp-server/context.js";
import type { BaselineMode, ReasoningEffort } from "../shared/types.js";
import { effortLabel, modelEffortOptions, setEffortOptions, workerSubagentsLabel } from "./model-options.js";
import {
  button,
  containsActiveControl,
  el,
  field,
} from "./dom.js";

export interface ComposerSubmitPayload {
  targetTicketId: string | null;
  preferredProfileId: string | null;
  reasoningEffort: ReasoningEffort | null;
  allowSubagents: boolean | null;
  baselineMode: Exclude<BaselineMode, "ref"> | null;
  workspaceRoot: string | null;
}

export function formatRoutingParameters(dispatchId: string, payload: ComposerSubmitPayload): string {
  const metaLines = [`[SuperAgent 路由参数 #${dispatchId}]`];
  if (payload.targetTicketId) {
    metaLines.push(`- 关联工单: ${payload.targetTicketId}`);
  }
  if (payload.preferredProfileId) {
    metaLines.push(`- 指定执行者: ${payload.preferredProfileId}`);
  }
  if (payload.reasoningEffort !== null) metaLines.push(`- reasoningEffort: ${payload.reasoningEffort}`);
  if (payload.allowSubagents !== null) metaLines.push(`- allowSubagents: ${payload.allowSubagents}`);
  if (payload.baselineMode) {
    metaLines.push(`- 新建 Codex 工单时使用 baselineMode="${payload.baselineMode}"`);
  }
  if (payload.workspaceRoot) {
    metaLines.push(`- 目标仓库路径: ${payload.workspaceRoot}`);
  }
  metaLines.push("仅在用户明确派单时使用这些参数。");
  return metaLines.join("\n");
}

export interface ComposerCallbacks {
  onAttach: (payload: ComposerSubmitPayload) => Promise<string | null>;
  onClear: () => Promise<void>;
}

function setRouteOptions(
  select: HTMLSelectElement,
  options: HTMLOptionElement[],
  selected: string,
  defaultLabel: string
): void {
  select.replaceChildren(new Option(defaultLabel, ""), ...options);
  if (selected && !options.some((option) => option.value === selected)) {
    const unavailable = new Option(`${selected}（当前不可用）`, selected);
    unavailable.disabled = true;
    select.add(unavailable);
  }
  select.value = selected;
}

export class ComposerController {
  private fallbackText = "";
  private attached = false;
  private targetTicketId = "";
  private preferredProfileId = "";
  private reasoningEffort: ReasoningEffort | null = null;
  private allowSubagents: boolean | null = null;
  private baselineMode: ComposerSubmitPayload["baselineMode"] = null;
  private workspaceDraft: string | null = null;
  private optionsOpen = false;
  private noticeDismissed = false;
  private busy = false;
  private latestSnapshot: DashboardSnapshot | null = null;
  private syncForm: (() => void) | null = null;

  constructor(
    private readonly mount: HTMLElement,
    private readonly callbacks: ComposerCallbacks
  ) {}

  public async clearAcceptedAttachment(id: string | null, updates: Pick<DispatchUpdate, "dispatchId">[]): Promise<void> {
    if (!id || !updates.some(update => update.dispatchId === id)) return;
    if (!this.attached || this.busy || this.fallbackText) return;
    this.busy = true;
    this.syncForm?.();
    try {
      await this.callbacks.onClear();
      this.attached = false;
    } finally {
      this.busy = false;
      this.syncForm?.();
    }
  }

  public selectTicket(ticketId: string): void {
    this.targetTicketId = ticketId;
    this.preferredProfileId = "";
    this.reasoningEffort = null;
    this.allowSubagents = null;
    this.optionsOpen = true;
    this.render(this.latestSnapshot, true);
    this.mount.querySelector("button.btn-primary")?.scrollIntoView({ block: "nearest" });
    this.mount.querySelector<HTMLButtonElement>("button.btn-primary")?.focus();
  }

  private routeTickets(snapshot: DashboardSnapshot | null) {
    const active = snapshot?.tickets ?? [];
    const selected = snapshot?.selectedTicketDetail?.ticket;
    return selected && selected.status !== "archived" && !active.some(ticket => ticket.id === selected.id)
      ? [...active, selected] : active;
  }

  private routeEfforts(snapshot: DashboardSnapshot | null) {
    if (!snapshot) return [];
    if (this.targetTicketId) {
      const ticket = this.routeTickets(snapshot).find(t => t.id === this.targetTicketId);
      return ticket?.engine === "codex_cli"
        ? modelEffortOptions(snapshot.modelCatalog, [ticket.modelUsed ?? ""]) : [];
    }
    if (this.preferredProfileId) {
      const selected = snapshot.profiles.find(
        (profile) => profile.id === this.preferredProfileId && profile.enabled
      );
      return selected?.engine === "codex_cli"
        ? modelEffortOptions(snapshot.modelCatalog, [selected.model])
        : [];
    }
    const profiles = snapshot.profiles.filter(
      (profile) => profile.enabled && profile.engine === "codex_cli"
    );
    return modelEffortOptions(snapshot.modelCatalog, profiles.map(profile => profile.model));
  }

  private isGeminiRoute(snapshot: DashboardSnapshot | null): boolean {
    if (!snapshot) return false;
    if (this.targetTicketId) {
      return this.routeTickets(snapshot).find(t => t.id === this.targetTicketId)?.engine === "gemini_subagent";
    }
    if (this.preferredProfileId) {
      return snapshot.profiles.find((p) => p.id === this.preferredProfileId)?.engine === "gemini_subagent";
    }
    return false;
  }

  private invalidRoute(current: DashboardSnapshot | null): boolean {
    return Boolean(
      (this.targetTicketId && !this.routeTickets(current).some((t) => t.id === this.targetTicketId)) ||
      (this.preferredProfileId && !current?.profiles.some((p) =>
        p.id === this.preferredProfileId && p.enabled)) ||
      (this.reasoningEffort && !this.routeEfforts(current).some(option => option.effort === this.reasoningEffort))
    );
  }

  public render(
    snapshot: DashboardSnapshot | null,
    isConversationView: boolean,
    background = false
  ): void {
    this.latestSnapshot = snapshot;
    if (background && containsActiveControl(this.mount)) {
      return;
    }
    this.syncForm = null;

    // 全局视图无对话发送能力：隐藏主调度输入父容器，仅按需展示单层轻量提示条
    if (!isConversationView) {
      this.mount.innerHTML = "";
      if (this.noticeDismissed) {
        this.mount.classList.add("hidden");
        return;
      }
      this.mount.classList.remove("hidden");
      const notice = el("aside", "canvas-notice");
      notice.setAttribute("role", "note");
      notice.setAttribute("aria-label", "全局视图说明");

      const text = el("p", "canvas-notice-text", "请在原对话中派单。");

      const closeBtn = button("收起", "btn btn-quiet canvas-notice-close");
      closeBtn.setAttribute("aria-label", "收起全局视图提示");
      closeBtn.addEventListener("click", () => {
        this.noticeDismissed = true;
        this.mount.innerHTML = "";
        this.mount.classList.add("hidden");
      });

      notice.append(text, closeBtn);
      this.mount.append(notice);
      return;
    }

    this.mount.classList.remove("hidden");

    const defaultWs = snapshot?.config.defaultWorkspaceRoot ?? "";

    this.mount.innerHTML = "";
    const wsInput = el("input");
    wsInput.type = "text";
    wsInput.placeholder = "留空则由主调度使用当前工作区";
    wsInput.value = this.workspaceDraft ?? defaultWs;

    const baselineSelect = el("select");
    baselineSelect.add(new Option("自动", ""));
    baselineSelect.add(new Option("仅 HEAD", "head"));
    baselineSelect.add(new Option("含未提交改动", "working_tree"));
    const summaryMeta = el("span", "disclosure-meta");
    const syncOptionsSummary = () => {
      const overrides: string[] = [];
      if (this.preferredProfileId) overrides.push(this.preferredProfileId);
      if (this.reasoningEffort) overrides.push(effortLabel(this.reasoningEffort));
      if (this.allowSubagents !== null) overrides.push(this.allowSubagents ? "允许委派" : "禁止委派");
      if (this.baselineMode) overrides.push(baselineSelect.selectedOptions[0]!.text);
      if (this.targetTicketId) overrides.push(`工单 ${this.targetTicketId}`);
      if (wsInput.value.trim() !== defaultWs) {
        overrides.push(wsInput.value.trim() ? "自定义仓库" : "当前工作区");
      }
      summaryMeta.textContent =
        overrides.length > 0 ? overrides.join(" · ") : "自动路由 · 沿用默认";
      summaryMeta.classList.toggle("has-custom", overrides.length > 0);
    };
    const profileSelect = el("select");
    const effortSelect = el("select");
    const delegationSelect = el("select");
    const delegationDefault = new Option("", "");
    delegationSelect.add(delegationDefault);
    delegationSelect.add(new Option("允许", "true"));
    delegationSelect.add(new Option("禁止", "false"));
    delegationSelect.value = this.allowSubagents === null ? "" : String(this.allowSubagents);
    const ticketSelect = el("select");
    let inheritedSubagents: boolean | undefined;

    const syncRouteOptions = (routeChanged: boolean) => {
      const current = this.latestSnapshot;
      const tickets = this.routeTickets(current);
      const selectedTicket = tickets.find((ticket) => ticket.id === this.targetTicketId);
      const profiles = (current?.profiles ?? []).filter((profile) => profile.enabled);
      setRouteOptions(
        profileSelect,
        profiles.map((p) =>
          new Option(`${p.name} [${p.engine === "codex_cli" ? "Codex" : "Gemini"}]`, p.id)
        ),
        this.preferredProfileId,
        selectedTicket ? `沿用工单执行者（${selectedTicket.profileId}）` : "自动路由（主调度决定）"
      );
      profileSelect.disabled = Boolean(this.targetTicketId);
      setRouteOptions(
        ticketSelect,
        tickets.map((t) => new Option(`${t.id} [${t.status}] ${t.title}`, t.id)),
        this.targetTicketId,
        "由主调度判断新开或追问"
      );
      const isGemini = this.isGeminiRoute(current);
      baselineSelect.disabled = Boolean(this.targetTicketId) || isGemini;
      if (baselineSelect.disabled) this.baselineMode = null;
      baselineSelect.value = this.baselineMode ?? "";
      const supported = isGemini ? [] : this.routeEfforts(current);
      if ((routeChanged || isGemini) && !supported.some(option => option.effort === this.reasoningEffort)) {
        this.reasoningEffort = null;
      }
      if (isGemini && this.allowSubagents !== null) {
        this.allowSubagents = null;
      }
      const selectedProfile = profiles.find(profile => profile.id === this.preferredProfileId);
      const source = selectedTicket ? "沿用工单配置" : "沿用执行者配置";
      const inheritedEffort = selectedTicket ? selectedTicket.reasoningEffortUsed : selectedProfile?.reasoningEffort;
      inheritedSubagents = selectedTicket?.allowSubagents ?? selectedProfile?.allowSubagents;
      const effortSource = inheritedEffort === undefined ? source
        : `${source}（${inheritedEffort ? effortLabel(inheritedEffort) : "跟随 CLI"}）`;
      setEffortOptions(
        effortSelect,
        supported,
        this.reasoningEffort,
        isGemini ? "不适用（Gemini）" : effortSource
      );
      effortSelect.disabled = isGemini;
      delegationDefault.textContent = isGemini ? "不适用（Gemini 禁止二次委派）"
        : inheritedSubagents === undefined ? source : `${source}（${inheritedSubagents ? "允许" : "禁止"}）`;
      delegationSelect.value = this.allowSubagents === null ? "" : String(this.allowSubagents);
      delegationSelect.disabled = isGemini;
    };
    syncRouteOptions(false);
    profileSelect.addEventListener("change", () => {
      this.preferredProfileId = profileSelect.value;
      syncRouteOptions(true);
      this.syncForm?.();
    });
    ticketSelect.addEventListener("change", () => {
      this.targetTicketId = ticketSelect.value;
      if (this.targetTicketId) this.preferredProfileId = "";
      syncRouteOptions(true);
      this.syncForm?.();
    });
    effortSelect.addEventListener("change", () => {
      this.reasoningEffort = (effortSelect.value || null) as ReasoningEffort | null;
      this.syncForm?.();
    });
    delegationSelect.addEventListener("change", () => {
      this.allowSubagents = delegationSelect.value === "" ? null : delegationSelect.value === "true";
      this.syncForm?.();
    });
    baselineSelect.addEventListener("change", () => {
      this.baselineMode = (baselineSelect.value || null) as ComposerSubmitPayload["baselineMode"];
      this.syncForm?.();
    });

    wsInput.addEventListener("input", () => {
      this.workspaceDraft = wsInput.value;
      syncOptionsSummary();
    });

    const details = el("details", "inset disclosure");
    details.open = this.optionsOpen;
    details.addEventListener("toggle", () => {
      if (details.isConnected) this.optionsOpen = details.open;
    });

    const summary = el("summary", "disclosure-summary");
    const summaryTitle = el("span", "disclosure-title");
    summaryTitle.append(
      el("span", "disclosure-chevron"),
      document.createTextNode("派单选项")
    );
    summary.append(summaryTitle, summaryMeta);

    const optionsBody = el("div", "disclosure-body");
    const grid = el("div", "field-grid");
    grid.append(
      field("关联工单", ticketSelect),
      field("执行者路由", profileSelect),
      field("推理档位", effortSelect),
      field(workerSubagentsLabel, delegationSelect),
      field("基线策略", baselineSelect),
      field("目标仓库路径（可选）", wsInput)
    );
    optionsBody.append(grid);
    details.append(summary, optionsBody);

    const attach = button("附到当前对话", "btn btn-primary");
    const clear = button("撤掉参数", "btn btn-quiet");
    const fallback = el("textarea");
    fallback.readOnly = true;
    fallback.setAttribute("aria-label", "复制到原生对话的派单参数");
    const status = el("p", "muted");
    status.setAttribute("role", "status");
    this.syncForm = () => {
      const invalid = this.invalidRoute(this.latestSnapshot);
      attach.disabled = this.busy || invalid;
      clear.hidden = !this.attached;
      clear.disabled = this.busy;
      fallback.hidden = !this.fallbackText;
      fallback.value = this.fallbackText;
      status.textContent = invalid ? "所选路由已不可用，请重新选择。"
        : this.fallbackText ? "复制以下参数，随需求在原对话发送。"
        : this.attached ? "参数已附加，请在原对话输入需求并发送。" : "";
      status.hidden = !status.textContent;
      syncOptionsSummary();
    };
    const update = async (remove: boolean) => {
      if (this.busy) return;
      this.busy = true;
      this.syncForm?.();
      try {
        if (remove) {
          await this.callbacks.onClear();
          this.attached = false;
          this.fallbackText = "";
        } else {
          this.fallbackText = await this.callbacks.onAttach({
            targetTicketId: this.targetTicketId || null,
            preferredProfileId: this.preferredProfileId || null,
            reasoningEffort: this.reasoningEffort,
            allowSubagents: this.allowSubagents,
            baselineMode: this.baselineMode,
            workspaceRoot: wsInput.value.trim() || null,
          }) ?? "";
          this.attached = true;
        }
      } catch (error) {
        status.textContent = String(error);
        status.hidden = false;
        return;
      } finally {
        this.busy = false;
        attach.disabled = this.invalidRoute(this.latestSnapshot);
        clear.disabled = false;
      }
      this.syncForm?.();
    };
    attach.onclick = () => void update(false);
    clear.onclick = () => void update(true);
    const actions = el("div", "row");
    actions.append(attach, clear);
    optionsBody.append(actions, status, fallback);
    this.syncForm();
    this.mount.append(details);
  }
}
