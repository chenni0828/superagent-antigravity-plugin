import { localTime } from "./local-time.js";
import { harnessNames, modelLabel, modelPicker, readiness } from "./executors.js";
import type { DashboardSnapshot } from "../mcp-server/context.js";
import type {
  GeminiWorkspaceMode,
  ReasoningEffort,
  SuperAgentConfig,
  WorkerEngine,
  WorkerProfile,
} from "../shared/types.js";
import { getFastServiceTier, getModelCapability } from "../registry/defaults.js";
import { modelEffortOptions, setEffortOptions, ultraSubagentsDisabled } from "./model-options.js";
import {
  button,
  callout,
  checkbox,
  containsActiveControl,
  el,
  field,
  panelTitle,
} from "./dom.js";

export interface RegistryPanelCallbacks {
  onReadProfile: () => void;
  onProbeCodex: () => Promise<boolean>;
  onProbeDsh: () => Promise<boolean>;
  onSaveRoutes: (routes: DashboardSnapshot["routingDefaults"]) => Promise<boolean>;
  onSelectCodexCandidate: (candidatePath: string) => Promise<boolean>;
  onCreateProfile: (profile: {
    id: string;
    name: string;
    engine: WorkerEngine;
    model?: string;
    reasoningEffort?: ReasoningEffort | null;
    allowSubagents?: boolean;
    requireReview?: boolean;
    codingGuidelines?: string;
    workspaceMode?: GeminiWorkspaceMode;
    writable?: boolean;
    routingHint?: string;
  }) => Promise<boolean>;
  onDeleteProfile: (profileId: string) => Promise<boolean>;
  onSaveProfile: (profile: {
    id: string;
    name: string;
    enabled: boolean;
    model: string;
    reasoningEffort: ReasoningEffort | null;
    codingGuidelines: string;
    routingHint: string;
    workspaceMode?: GeminiWorkspaceMode;
    writable?: boolean;
  }) => Promise<boolean>;
  onSaveSettings: (settings: GlobalDraft) => Promise<boolean>;
}

/** 点击期间禁用按钮，避免重复提交。 */
function bindAsync(
  btn: HTMLButtonElement,
  action: () => Promise<unknown>,
  canReenable?: () => boolean
): void {
  btn.addEventListener("click", async () => {
    btn.disabled = true;
    try {
      await action();
    } finally {
      btn.disabled = canReenable ? !canReenable() : false;
    }
  });
}

type GlobalDraft = Partial<Omit<SuperAgentConfig, "codexExecutable">>;

interface ProfileDraft {
  name: string;
  enabled: boolean;
  model: string;
  reasoningEffort: ReasoningEffort | null;
  allowSubagents: boolean;
  requireReview: boolean;
  codingGuidelines: string;
  routingHint: string;
  workspaceMode: GeminiWorkspaceMode;
  writable: boolean;
}

interface NewProfileDraft {
  id: string;
  name: string;
  engine: WorkerEngine;
  workspaceMode: GeminiWorkspaceMode;
  model: string;
  routingHint: string;
  codingGuidelines: string;
  writable: boolean;
}

export type SettingsGroup = "profiles" | "workspace" | "environment";

export class RegistryPanelController {
  private group: SettingsGroup = "profiles";
  private globalDraft: GlobalDraft | null = null;
  private profileDrafts = new Map<string, ProfileDraft>();
  private expandedDetails = new Set<string>();
  private latestSnapshot: DashboardSnapshot | null = null;
  private createFormOpen = false;
  private editing: string | null = null;
  private routesDraft: DashboardSnapshot["routingDefaults"] | null = null;
  private createDraft: NewProfileDraft = {
    id: "",
    name: "",
    engine: "codex_cli",
    workspaceMode: "share",
    model:"", writable:false, routingHint:"",codingGuidelines:"",
  };
  private confirmingDeleteId: string | null = null;

  constructor(
    private readonly mount: HTMLElement,
    private readonly callbacks: RegistryPanelCallbacks
  ) {}

  public isDirty(): boolean {
    return this.globalDraft !== null || this.routesDraft !== null || this.profileDrafts.size > 0 || this.createFormOpen;
  }
  get editingProfileId() { return this.editing ?? undefined; }

  public reset(): void {
    this.globalDraft = this.latestSnapshot = null;
    this.profileDrafts.clear();
    this.expandedDetails.clear();
    this.closeCreateForm();
    this.confirmingDeleteId = null;
    this.editing=null;this.routesDraft=null;
    this.mount.replaceChildren();
  }

  public selectGroup(group: SettingsGroup): void {
    this.group = group;
    this.render(this.latestSnapshot);
  }

  public clearDraft(cardKey: "global" | string): void {
    if (cardKey === "global") {
      this.globalDraft = null;
    } else if (cardKey === "routes") {
      this.routesDraft=null;
    } else {
      this.profileDrafts.delete(cardKey);
    }
  }

  public closeCreateForm(): void {
    this.createFormOpen = false;
    this.createDraft = {
      id: "",
      name: "",
      engine: "codex_cli",
      workspaceMode: "share",
      model:"", writable:false, routingHint:"",codingGuidelines:"",
    };
  }

  private disclosure(key: string, title: string): HTMLDetailsElement {
    const details = el("details", "profile-disclosure");
    details.append(el("summary", undefined, title));
    details.open = this.expandedDetails.has(key);
    details.addEventListener("toggle", () => {
      if (!details.isConnected) return;
      if (details.open) this.expandedDetails.add(key);
      else this.expandedDetails.delete(key);
    });
    return details;
  }

  public render(snapshot: DashboardSnapshot | null, background = false): void {
    this.latestSnapshot = snapshot;
    if (background && (this.isDirty() || containsActiveControl(this.mount))) {
      return;
    }

    const focusId=this.mount.contains(document.activeElement) ? (document.activeElement as HTMLElement).dataset.edit : undefined;
    this.mount.replaceChildren();
    if (!snapshot) {
      this.mount.append(el("p", "empty", "正在加载配置…"));
      return;
    }
    if (this.group !== "profiles") {
      this.mount.append(this.group === "environment" ? this.renderCodexProbePanel(snapshot) : this.renderGlobalSettingsPanel(snapshot));
      return;
    }

    const profileGroup = el("div", "canvas-group");
    const groupHead = el("div", "group-head");
    const addBtn = button(this.createFormOpen ? "收起新建" : "+ 新建执行者", "btn btn-quiet btn-xs");
    addBtn.addEventListener("click", () => {
      this.createFormOpen = !this.createFormOpen;
      this.render(this.latestSnapshot, false);
    });
    groupHead.append(el("h2", "canvas-heading", "执行者"), addBtn);
    profileGroup.append(groupHead);

    if (this.createFormOpen) {
      profileGroup.append(this.renderCreateProfilePanel(snapshot));
    }
    const profileGrid = el("div", "executor-table");
    profileGrid.setAttribute("role","table");
    profileGrid.setAttribute("aria-label","执行者配置");
    const headings = ["配置名称","Harness","所选模型","启用状态","运行状态","配置"];
    const header=el("div","executor-row executor-columns");
    header.setAttribute("role","row");
    for(const title of headings){const c=el("span",undefined,title);c.setAttribute("role","columnheader");header.append(c);}
    profileGrid.append(header);
    for (const profile of snapshot.profiles) {
      const row=el("div","executor-row");
      row.setAttribute("role","row");
      const modify=button(this.editing===profile.id ? "收起" : "配置","btn btn-quiet");
      modify.setAttribute("aria-label",modify.textContent+" "+profile.name);
      modify.setAttribute("aria-expanded",String(this.editing===profile.id));
      modify.onclick=()=>{
        this.editing=this.editing===profile.id ? null : profile.id;
        this.render(this.latestSnapshot);
        this.mount.querySelector<HTMLButtonElement>('[data-edit="'+CSS.escape(profile.id)+'"]')?.focus({preventScroll:true});
        if (this.editing && profile.codingGuidelines === undefined) this.callbacks.onReadProfile();
      };
      modify.dataset.edit=profile.id;
      const values = [profile.name,harnessNames[profile.engine],modelLabel(profile),profile.enabled?"已启用":"已停用",readiness(profile,snapshot)];
      for(const [idx,value] of values.entries()){
        const cell=el("span","executor-cell");cell.setAttribute("role","cell");cell.dataset.label=headings[idx]!;
        cell.append(el(idx===0?"strong":"span",idx===2?"model-choice":undefined,value));row.append(cell);
      }
      const action=el("div","executor-action");action.setAttribute("role","cell");action.append(modify);row.append(action);
      profileGrid.append(row);
      if(this.editing===profile.id){
        const editor=el("div","executor-editor");editor.setAttribute("role","row");
        const cell=el("div");cell.setAttribute("role","cell");cell.setAttribute("aria-colspan","6");
        cell.append(profile.codingGuidelines === undefined ? el("p","muted","正在读取配置…") :
          this.renderProfilePanel({...profile,codingGuidelines:profile.codingGuidelines},snapshot));
        editor.append(cell);profileGrid.append(editor);
      }
    }
    profileGroup.append(profileGrid,this.routing(snapshot));
    this.mount.append(profileGroup);
    if (focusId) this.mount.querySelector<HTMLElement>('[data-edit="'+CSS.escape(focusId)+'"]')?.focus({preventScroll:true});
  }

  private routing(snapshot: DashboardSnapshot) {
    const group=el("section","panel route-settings");
    group.append(panelTitle("默认派单"));
    const draft={...snapshot.routingDefaults,...this.routesDraft};
    const options=el("div","field-grid");
    const labels = {frontend:"前端实施",backend:"后端实施",search:"搜索与探索",reviewCodex:"审查 Codex 的改动",reviewGemini:"审查 Gemini 的改动"};
    const save=button("保存默认派单","btn btn-primary");save.hidden=!this.routesDraft;
    for(const key of Object.keys(labels) as (keyof typeof labels)[]){
      const select=el("select");
      const profiles=snapshot.profiles.filter(p=>p.enabled && (key==="frontend" || key==="backend" ?
        p.engine==="codex_cli" || (p.engine==="gemini_subagent" && p.writable) :
        key==="search" ? p.engine!=="gemini_subagent" : p.engine!=="dsh_cli"));
      for(const p of profiles)select.add(new Option(p.name+" · "+harnessNames[p.engine],p.id));
      if(draft[key] && !profiles.some(p=>p.id===draft[key])){
        const current=snapshot.profiles.find(p=>p.id===draft[key]);
        const saved=new Option((current?.name || draft[key])+"（待配置）",draft[key]); saved.disabled=true;select.add(saved);
      }
      select.value=draft[key];
      select.onchange=()=>{
        draft[key]=select.value;
        this.routesDraft={...draft};
        save.hidden=false;
      };
      options.append(field(labels[key],select));
    }
    bindAsync(save,async()=>{await this.callbacks.onSaveRoutes(draft);});
    group.append(options,save);return group;
  }

  private renderCodexProbePanel(snapshot: DashboardSnapshot): HTMLElement {
    const probe = snapshot.codexProbe;
    const panel = el("section", "panel");

    const head = el("div", "panel-head");
    const probeBtn = button("重新检测", "btn btn-quiet");
    bindAsync(probeBtn, async () => {
      await this.callbacks.onProbeCodex();
    });
    head.append(panelTitle("本机 Codex CLI"), probeBtn);
    panel.append(head);

    if (probe.ready) {
      const ready = el("p", "status-line", `已检测 CLI · ${probe.version ?? "Codex CLI"}`);
      ready.title = probe.selectedPath ?? "";
      panel.append(ready);
    } else {
      panel.append(callout("danger", "不可用", probe.error ?? "未检测到可用 Codex CLI"));
    }

    const select = el("select");
    select.innerHTML = `<option value="">自动选择最新版本（推荐）</option>`;
    const configured = snapshot.config.codexExecutable;
    let selectedPath = "";
    for (const c of probe.candidates) {
      const opt = el("option", undefined, `${c.version ?? "unknown"} [${c.kind}] ${c.path}`);
      opt.value = c.path;
      if (configured.toLowerCase() === c.path.toLowerCase()) selectedPath = c.path;
      select.append(opt);
    }
    if (configured && !selectedPath) {
      const unavailable = new Option(`${configured}（已配置，当前不可用）`, configured);
      unavailable.disabled = true;
      select.add(unavailable);
      selectedPath = configured;
    }
    select.value = selectedPath;
    select.disabled = snapshot.codexExecutableManagedByHost;
    select.addEventListener("change", async () => {
      select.disabled = true;
      try {
        if (await this.callbacks.onSelectCodexCandidate(select.value)) {
          selectedPath = select.value;
        } else {
          select.value = selectedPath;
        }
      } finally {
        select.disabled = this.latestSnapshot?.codexExecutableManagedByHost ?? snapshot.codexExecutableManagedByHost;
      }
    });
    panel.append(field("Codex 可执行文件", select));

    const hint = el("p", "muted", snapshot.codexExecutableManagedByHost
      ? "当前路径由本机配置文件指定，可在此修改："
      : "需要指定其他路径时，可编辑本机配置文件：");
    hint.append(el("span", "mono", snapshot.hostConfigFilePath));
    panel.append(hint);

    const catalogStatus = snapshot.modelCatalogStatus;
    panel.append(el("p", "muted", ["Codex 模型目录", catalogStatus.source, catalogStatus.updatedAt && localTime(catalogStatus.updatedAt),catalogStatus.error].filter(Boolean).join(" · ")));
    const dsh=el("section","panel");
    const dshProbe=button("检测 DSH","btn btn-quiet");bindAsync(dshProbe,this.callbacks.onProbeDsh);
    const dh=el("div","panel-head");dh.append(panelTitle("DeepSeek DSH"),dshProbe);
    const health=snapshot.dshHealth;
    const details=el("dl","facts");
    for(const [label,value] of [["状态",({ready:"可派发",detected:"已检测，待验证",unavailable:"不可用"} as const)[health.status]],["版本",health.version],
      ["路径",health.path],["检测时间",health.checkedAt && localTime(health.checkedAt)],["诊断",health.error]]){
      if(!label || !value) continue;
      const fact=el("div","fact");fact.append(el("dt",undefined,label),el("dd",undefined,value));details.append(fact);
    }
    dsh.append(dh,details);
    const environment=el("div","registry-groups");environment.append(panel,dsh);

    return environment;
  }

  private renderGlobalSettingsPanel(snapshot: DashboardSnapshot): HTMLElement {
    const panel = el("section", "panel");
    const head = el("div", "panel-head");
    const titleEl = panelTitle("工作区默认设置");
    const draftBadge = el("span", "badge badge-needs_input", "未保存");
    draftBadge.hidden = this.globalDraft === null;
    head.append(titleEl, draftBadge);
    panel.append(head);

    const draft = { ...snapshot.config, ...this.globalDraft };
    const update = <K extends keyof GlobalDraft>(key: K, value: SuperAgentConfig[K]) => {
      const patch = { ...this.globalDraft, [key]: value };
      if (value === snapshot.config[key]) delete patch[key];
      this.globalDraft = Object.keys(patch).length ? patch : null;
      draftBadge.hidden = saveBtn.hidden = this.globalDraft === null;
      saveBtn.disabled = !capacitiesValid();
    };

    const sbSelect = el("select");
    sbSelect.innerHTML = `
      <option value="workspace-write">可修改工单目录</option>
      <option value="read-only">仅允许只读分析</option>
    `;
    sbSelect.value = draft.codexSandbox;
    sbSelect.addEventListener("change", () => {
      update("codexSandbox", sbSelect.value as SuperAgentConfig["codexSandbox"]);
    });

    const speedSelect = el("select");
    speedSelect.add(new Option("跟随 Codex 配置", "inherit"));
    speedSelect.add(new Option("标准", "standard"));
    speedSelect.add(new Option("快速（Fast）", "fast"));
    speedSelect.value = draft.codexSpeed;
    speedSelect.addEventListener("change", () => {
      update("codexSpeed", speedSelect.value as SuperAgentConfig["codexSpeed"]);
    });
    const speedHint = el("p", "muted", "速度在首次启动 Codex 线程时生效。追问沿用原线程的速度。快速模式可能消耗更多额度。");
    speedHint.id = "codex-speed-hint";
    speedSelect.setAttribute("aria-describedby", speedHint.id);
    const speedField = el("div", "field");
    speedField.append(field("新建 Codex 工单的速度", speedSelect), speedHint);

    const wsInput = el("input");
    wsInput.type = "text";
    wsInput.value = draft.defaultWorkspaceRoot;
    wsInput.addEventListener("input", () => {
      update("defaultWorkspaceRoot", wsInput.value.trim());
    });

    const form = el("div", "form-stack");
    const grid = el("div", "field-grid");
    grid.append(
      field("Codex 工单写入权限", sbSelect),
      field("默认仓库路径", wsInput),
      speedField
    );
    const flags = el("div", "flag-row");
    flags.append(
      checkbox("允许可写 Codex 工单联网", draft.codexNetworkAccess, checked => update("codexNetworkAccess", checked)),
      checkbox("完工后自动回推原对话", draft.autoRelayOnComplete, checked => update("autoRelayOnComplete", checked))
    );
    const capacityInput = (key: "maxNormalConcurrency" | "maxFollowupConcurrency", min: number, max: number) => {
      const input = el("input");
      input.type = "number";
      input.name = key;
      input.min = String(min);
      input.max = String(max);
      input.required = true;
      input.value = Number.isNaN(draft[key]) ? "" : String(draft[key]);
      input.addEventListener("input", () => update(key, input.valueAsNumber));
      return input;
    };
    const normal = capacityInput("maxNormalConcurrency", 1, 10);
    const followup = capacityInput("maxFollowupConcurrency", 0, 5);
    const capacitiesValid = () => normal.validity.valid && followup.validity.valid;
    const capacityGrid = el("div", "field-grid");
    capacityGrid.append(field("常规槽（1–10）", normal), field("追问预留槽（0–5）", followup));
    const advanced = this.disclosure("capacity", "高级：并发容量");
    advanced.append(capacityGrid, el("p", "muted", "已有工单追问优先使用常规槽，满后使用预留槽。"));
    form.append(grid, flags, advanced);
    form.prepend(callout("info", "本地集成交付", "每阶段通过审核后进入集成副本。主对话记录你的终验决定后，插件按决定合并或放弃。"));
    panel.append(form);

    const saveBtn = button("保存全局设置");
    saveBtn.hidden = !this.globalDraft;
    saveBtn.disabled = !capacitiesValid();
    bindAsync(saveBtn, async () => {
      if (this.globalDraft) await this.callbacks.onSaveSettings(this.globalDraft);
    }, capacitiesValid);
    const foot = el("div", "panel-foot");
    foot.append(saveBtn);
    panel.append(foot);
    return panel;
  }

  private renderCreateProfilePanel(snapshot: DashboardSnapshot): HTMLElement {
    const panel = el("section", "panel profile-panel");
    const head = el("div", "panel-head");
    head.append(panelTitle("新建执行者"));
    panel.append(head);

    const idInput = el("input");
    idInput.type = "text";
    idInput.placeholder = "例如 codex-refactor / gemini-ui";
    idInput.value = this.createDraft.id;
    idInput.addEventListener("input", () => {
      this.createDraft.id = idInput.value;
    });

    const nameInput = el("input");
    nameInput.type = "text";
    nameInput.placeholder = "显示名称";
    nameInput.value = this.createDraft.name;
    nameInput.addEventListener("input", () => {
      this.createDraft.name = nameInput.value;
    });

    const engineSelect = el("select");
    engineSelect.add(new Option("Codex CLI", "codex_cli"));
    engineSelect.add(new Option(harnessNames.gemini_subagent, "gemini_subagent"));
    engineSelect.add(new Option(harnessNames.dsh_cli, "dsh_cli"));
    engineSelect.dataset.createHarness="true";
    engineSelect.value = this.createDraft.engine;

    const wsModeSelect = el("select");
    wsModeSelect.add(new Option("共享底层仓 (share)", "share"));
    wsModeSelect.add(new Option("隔离克隆 (branch)", "branch"));
    wsModeSelect.value = this.createDraft.workspaceMode;
    wsModeSelect.addEventListener("change", () => {
      this.createDraft.workspaceMode = wsModeSelect.value as GeminiWorkspaceMode;
    });

    const geminiFields = el("div", "field-grid");
    geminiFields.append(field("工作副本模式", wsModeSelect));
    geminiFields.hidden = this.createDraft.engine !== "gemini_subagent";

    engineSelect.addEventListener("change", () => {
      this.createDraft.engine = engineSelect.value as WorkerEngine;
      this.createDraft.model=this.createDraft.engine==="gemini_subagent" ? "inherit" : "";
      this.createDraft.writable=false;
      this.render(this.latestSnapshot);
      this.mount.querySelector<HTMLSelectElement>("[data-create-harness]")?.focus();
    });
    const model=modelPicker(this.createDraft.engine,this.createDraft.model,snapshot);
    model.onchange=()=>{this.createDraft.model=model.value;};
    const writable=checkbox("允许隔离实施",this.createDraft.writable,value=>{
      this.createDraft.writable=value;
      if(value)this.createDraft.workspaceMode="branch";
      wsModeSelect.disabled=value;wsModeSelect.value=this.createDraft.workspaceMode;
    });
    wsModeSelect.disabled=this.createDraft.writable;
    geminiFields.append(writable);
    const duty=el("input");duty.value=this.createDraft.routingHint;
    duty.oninput=()=>{this.createDraft.routingHint=duty.value;};
    const instructions=el("textarea");instructions.value=this.createDraft.codingGuidelines;
    instructions.oninput=()=>{this.createDraft.codingGuidelines=instructions.value;};

    const form = el("div", "form-stack");
    const grid = el("div", "field-grid");
    grid.append(
      field("执行者 ID", idInput),
      field("名称", nameInput),
      field("Harness", engineSelect),
      field(this.createDraft.engine==="gemini_subagent" ? "宿主模型档位" : "执行模型",model)
    );
    form.append(grid, geminiFields,field("职责",duty),field("执行提示词",instructions));
    panel.append(form);

    const cancelBtn = button("取消", "btn btn-quiet");
    cancelBtn.addEventListener("click", () => {
      this.closeCreateForm();
      this.render(this.latestSnapshot, false);
    });
    const createBtn = button("创建执行者", "btn btn-primary");
    bindAsync(createBtn, async () => {
      const ok = await this.callbacks.onCreateProfile({
        id: this.createDraft.id.trim().toLowerCase(),
        name: this.createDraft.name.trim(),
        engine: this.createDraft.engine,
        model:this.createDraft.model, codingGuidelines:this.createDraft.codingGuidelines,routingHint:this.createDraft.routingHint,
        ...(this.createDraft.engine === "gemini_subagent"
          ? { workspaceMode: this.createDraft.workspaceMode, writable:this.createDraft.writable }
          : {}),
      });
      if (ok) {
        this.closeCreateForm();
      }
    });

    const foot = el("div", "panel-foot");
    foot.append(cancelBtn, createBtn);
    panel.append(foot);
    return panel;
  }

  private renderProfilePanel(
    profile: WorkerProfile,
    snapshot: DashboardSnapshot
  ): HTMLElement {
    const existingDraft = this.profileDrafts.get(profile.id);
    const draft: ProfileDraft = existingDraft
      ? { ...existingDraft }
      : {
          name: profile.name,
          enabled: profile.enabled,
          model: profile.model,
          reasoningEffort: profile.reasoningEffort,
          allowSubagents: profile.allowSubagents,
          requireReview: profile.requireReview,
          codingGuidelines: profile.codingGuidelines,
          routingHint: profile.routingHint,
          workspaceMode: profile.workspaceMode ?? "share",
          writable: profile.writable ?? false,
        };

    const panel = el("section", "panel profile-panel");
    const draftBadge = el("span", "badge badge-needs_input", "未保存");
    draftBadge.hidden = !existingDraft;

    const markProfileDirty = () => {
      const dirty = (Object.keys(draft) as Array<keyof ProfileDraft>).some(key =>
        draft[key] !== (key === "workspaceMode" ? profile.workspaceMode ?? "share" : key==="writable" ? profile.writable ?? false : profile[key]));
      if (dirty) this.profileDrafts.set(profile.id, { ...draft });
      else this.profileDrafts.delete(profile.id);
      draftBadge.hidden = saveBtn.hidden = !dirty;
      saveBtn.disabled = !canSaveProfile();
    };

    const head = el("div", "panel-head");
    const titleStack = el("div", "title-stack");
    const engineTag = el(
      "span",
      "mono",
      `${profile.id} · ${harnessNames[profile.engine]}`
    );
    titleStack.append(panelTitle(draft.name), engineTag, draftBadge);
    head.append(
      titleStack,
      checkbox("启用", draft.enabled, (checked) => {
        draft.enabled = checked;
        markProfileDirty();
      })
    );
    panel.append(head);

    const form = el("div", "form-stack");

    const saveBtn = button("保存执行者配置", "btn btn-primary");
    saveBtn.hidden = !existingDraft;
    const validEffort = (catalog: DashboardSnapshot["modelCatalog"]) => {
      const supported = getModelCapability(draft.model, catalog)?.supportedEfforts ?? [];
      if (draft.reasoningEffort === null || supported.includes(draft.reasoningEffort)) return true;
      return supported.length === 0 &&
        profile.model === draft.model && profile.reasoningEffort === draft.reasoningEffort;
    };
    const missingNewModel = (catalog: DashboardSnapshot["modelCatalog"]) =>
      Boolean(draft.model && draft.model !== profile.model && !catalog.some((model) => model.id === draft.model));
    const canSaveProfile = () => {
      if (!draft.name.trim()) return false;
      if (profile.engine !== "codex_cli") return true;
      const catalog = (this.latestSnapshot ?? snapshot).modelCatalog;
      return !missingNewModel(catalog) && validEffort(catalog);
    };
    const nameInput = el("input");
    nameInput.type = "text";
    nameInput.required = true;
    nameInput.value = draft.name;
    nameInput.addEventListener("input", () => {
      draft.name = nameInput.value;
      markProfileDirty();
    });
    form.append(field("显示名称", nameInput));
    saveBtn.disabled = !canSaveProfile();

    if (profile.engine === "codex_cli") {
      const effortSelect = el("select");
      const effortError = el("p", "muted");
      effortError.id = `effort-error-${profile.id}`;
      effortError.setAttribute("role", "status");
      effortSelect.setAttribute("aria-describedby", effortError.id);
      const syncEffortOptions = () => {
        const supported = modelEffortOptions(snapshot.modelCatalog, [draft.model]);
        setEffortOptions(effortSelect, supported, draft.reasoningEffort, "跟随 Codex 配置");
        const missingModel = missingNewModel(snapshot.modelCatalog);
        const valid = validEffort(snapshot.modelCatalog);
        effortError.textContent = missingModel
          ? "所选模型已不在当前目录中，请重新选择。"
          : !valid
            ? "当前模型不支持该推理档位，请重新选择或跟随 Codex 配置。"
            : draft.reasoningEffort === "ultra" && !draft.allowSubagents ? ultraSubagentsDisabled : "";
        effortError.hidden = !effortError.textContent;
      };
      syncEffortOptions();
      effortSelect.addEventListener("change", () => {
        draft.reasoningEffort = (effortSelect.value || null) as ReasoningEffort | null;
        syncEffortOptions();
        markProfileDirty();
      });

      const modelSelect = modelPicker(profile.engine,draft.model,snapshot);
      const speedHint = el("p", "muted");
      speedHint.id = `codex-speed-model-${profile.id}`;
      speedHint.setAttribute("role", "status");
      modelSelect.setAttribute("aria-describedby", speedHint.id);
      const showModelSpeed = () => {
        const model = getModelCapability(draft.model, snapshot.modelCatalog);
        const fast = getFastServiceTier(model);
        const label = draft.model ? "所选模型" : model ? `目录默认模型 ${model.label || model.id}` : "默认模型";
        if (fast) {
          speedHint.textContent = `${label}支持快速模式。${fast.description}`;
        } else if (fast === null) {
          speedHint.textContent = draft.model && snapshot.config.codexSpeed === "fast"
            ? `${label}不支持快速模式，新工单会使用标准档。`
            : `${label}不支持快速模式。`;
        } else {
          speedHint.textContent = `当前模型目录未提供${label}的快速模式信息。`;
        }
      };
      showModelSpeed();
      modelSelect.addEventListener("change", () => {
        draft.model = modelSelect.value;
        if (!validEffort(snapshot.modelCatalog)) draft.reasoningEffort = null;
        syncEffortOptions();
        showModelSpeed();
        markProfileDirty();
      });

      const grid = el("div", "field-grid");
      grid.append(
        field("执行模型", modelSelect),
        field("推理档位", effortSelect)
      );
      form.append(grid, speedHint, effortError);
    } else if (profile.engine==="gemini_subagent") {
      const choice=modelPicker(profile.engine,draft.model,snapshot);
      choice.onchange=()=>{draft.model=choice.value;markProfileDirty();};
      form.append(field("宿主模型档位",choice));
      const wsModeSelect = el("select");
      wsModeSelect.add(new Option("共享底层仓 (share)", "share"));
      wsModeSelect.add(new Option("隔离克隆 (branch)", "branch"));
      wsModeSelect.value = draft.workspaceMode;
      wsModeSelect.disabled = draft.writable;
      wsModeSelect.addEventListener("change", () => {
        draft.workspaceMode = wsModeSelect.value as GeminiWorkspaceMode;
        markProfileDirty();
      });

      const grid = el("div", "field-grid");
      grid.append(field("工作副本模式", wsModeSelect),checkbox("允许隔离实施",draft.writable,value=>{
        draft.writable=value;
        if(value)draft.workspaceMode="branch";
        wsModeSelect.value=draft.workspaceMode;wsModeSelect.disabled=value;markProfileDirty();
      }));
      form.append(grid);
    } else {
      const choice=modelPicker(profile.engine,draft.model,snapshot);
      choice.onchange=()=>{draft.model=choice.value;markProfileDirty();};
      form.append(field("执行模型",choice));
    }



    const text = el("textarea");
    text.value = draft.codingGuidelines;
    text.oninput = () => {
      draft.codingGuidelines = text.value;
      markProfileDirty();
    };

    const hintArea = el("textarea");
    hintArea.value = draft.routingHint;
    hintArea.addEventListener("input", () => {
      draft.routingHint = hintArea.value;
      markProfileDirty();
    });
    form.append(field("职责",hintArea),field("执行提示词",text));

    bindAsync(saveBtn, async () => {
      const latest = this.latestSnapshot;
      if (profile.engine === "codex_cli" && latest &&
          (!validEffort(latest.modelCatalog) || missingNewModel(latest.modelCatalog))) {
        this.render(latest);
        return;
      }
      await this.callbacks.onSaveProfile({
        id: profile.id,
        name: draft.name.trim(),
        enabled: draft.enabled,
        model: draft.model,
        reasoningEffort: draft.reasoningEffort,

        codingGuidelines: draft.codingGuidelines,
        routingHint: draft.routingHint,
        ...(profile.engine === "gemini_subagent"
          ? { workspaceMode: draft.workspaceMode, writable:draft.writable }
          : {}),
      });
    }, canSaveProfile);

    const foot = el("div", "panel-foot panel-foot-between");
    if (snapshot.profiles.length > 1) {
      const isConfirming = this.confirmingDeleteId === profile.id;
      const delBtn = button(
        isConfirming ? "确认删除" : "删除",
        `btn ${isConfirming ? "btn-danger" : "btn-quiet"}`
      );
      bindAsync(delBtn, async () => {
        if (this.confirmingDeleteId !== profile.id) {
          this.confirmingDeleteId = profile.id;
          this.render(this.latestSnapshot, false);
          return;
        }
        this.confirmingDeleteId = null;
        const ok = await this.callbacks.onDeleteProfile(profile.id);
        if (ok) {
          this.clearDraft(profile.id);
        }
      });
      foot.append(delBtn, saveBtn);
    } else {
      foot.append(el("span"), saveBtn);
    }
    panel.append(form, foot);
    return panel;
  }
}
