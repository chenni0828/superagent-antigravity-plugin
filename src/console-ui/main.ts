import type { previewLifecycle } from "../ticket/lifecycle.js";
import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from "@modelcontextprotocol/ext-apps";
import { z } from "zod/v4";
import type { DashboardSnapshot } from "../mcp-server/context.js";
import type { FileDiffPage, TicketRecord } from "../shared/types.js";
import { ComposerController, formatRoutingParameters } from "./composer.js";
import { RegistryPanelController, type SettingsGroup } from "./registry-panel.js";
import { TicketBoardController, type FollowupPreview } from "./ticket-board.js";
import { hasCurrentDelivery, ticketStage, ticketStatusLabel } from "./ticket-stage.js";
import { el, button, checkbox } from "./dom.js";

const app = new App({ name: "SuperAgent Console", version: "0.1.0" }, {});

let currentSnapshot: DashboardSnapshot | null = null;
let selectedTicketId: string | null = null;
type Tab = "execution" | "settings";
let activeTab: Tab = "execution";
const detailHistory: Array<string | null> = [];
let userNavigated = false;
let pollTimer: number | null = null;
let pollInFlight = false;
let pendingRefresh = false;
let pendingRefreshBackground = true;
let lastSampledAt = 0;

const toastEl = document.getElementById("toast")!;
const tabs = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
const notices = document.getElementById("work-notices")!;
const activity = document.querySelector<HTMLButtonElement>("#activity")!;
const composerMount = document.getElementById("composer-mount")!;
const boardMount = document.getElementById("board-mount")!;
const registryMount = document.getElementById("registry-mount")!;

function showToast(message: string, isError = false): void {
  toastEl.textContent = message;
  toastEl.className = `toast${isError ? " error" : ""}`;
  window.setTimeout(() => {
    if (toastEl.textContent === message) {
      toastEl.className = "toast hidden";
    }
  }, 4500);
}

function canSendMessage(): boolean {
  return Boolean(app.getHostCapabilities()?.message);
}

function extractToolErrorMessage(
  res: { content?: Array<{ type: string; text?: string }> },
  fallback: string
): string {
  const firstText = res.content?.find(
    (item) => item.type === "text" && typeof item.text === "string" && item.text.trim()
  )?.text;
  return firstText?.trim() || fallback;
}

async function callServerToolStrict(
  name: string,
  args: Record<string, unknown>
) {
  const res = await app.callServerTool({ name, arguments: args });
  if (res.isError) {
    throw new Error(
      extractToolErrorMessage(
        res as { content?: Array<{ type: string; text?: string }> },
        `工具 ${name} 执行失败`
      )
    );
  }
  return res;
}

async function sendMessageToOrchestrator(text: string): Promise<void> {
  if (!canSendMessage()) {
    throw new Error("当前视图未绑定对话，无法直接发送给主调度");
  }
  const res = await app.sendMessage({
    role: "user",
    content: [{ type: "text", text }],
  });
  if (res?.isError) {
    throw new Error("宿主拒绝了发送消息，请确认当前处于有效对话的辅助面板中");
  }
}

let attachedDispatchId: string | null = null;
const composer = new ComposerController(composerMount, {
  onAttach: async (payload) => {
    const id = `D-${crypto.randomUUID()}`;
    const content = formatRoutingParameters(id, payload);
    if (!app.getHostCapabilities()?.updateModelContext?.text) {
      attachedDispatchId = null;
      return content;
    }
    await app.updateModelContext({ content: [{ type: "text", text: content }] });
    attachedDispatchId = id;
    scheduleNextPoll();
    return null;
  },
  onClear: async () => {
    if (attachedDispatchId && app.getHostCapabilities()?.updateModelContext?.text) {
      await app.updateModelContext({ content: [] });
    }
    attachedDispatchId = null;
  },
});

const board = new TicketBoardController(boardMount, {
  onLifecycle: async (ticketId, action) => {
    try {
      const args = { ticketId, action };
      const preview = (await callServerToolStrict("app_preview_ticket_cleanup", args)).structuredContent as ReturnType<typeof previewLifecycle>;
      const dialog = el("dialog", "cleanup-dialog");
      const deleting = action === "delete";
      const title = (deleting ? "删除 " : "归档 ") + ticketId;
      dialog.setAttribute("aria-label", title);
      dialog.append(el("h2", undefined, title));
      const { state } = preview;
      const lines = [`改动 ${state.files} 个文件 · 未跟踪 ${state.untracked} · 忽略项 ${state.ignoredCount} · 额外提交 ${state.commits}`];
      if (deleting) lines.push("清除工单、轮次、事件、追问及通知", ...preview.localFiles);
      if (preview.worktree) lines.push((state.external || state.problem || !deleting && preview.dirty ? "保留工作副本 " : "清理工作副本 ") + preview.worktree);
      if (state.problem) lines.push(state.problem);
      if (state.baseRef) lines.push("临时引用 " + state.baseRef);
      if (preview.branch && preview.branch !== preview.deliveredBranch) lines.push("工单分支 " + preview.branch + "（仅清理空分支）");
      if (preview.deliveredBranch) lines.push("保留交付分支 " + preview.deliveredBranch);
      if (preview.artifact) lines.push("保留 Artifact " + preview.artifact);
      dialog.append(el("pre", undefined, lines.join("\n")));
      let discard = false, deleteBranch = false;
      if (!deleting && preview.dirty && !state.problem) dialog.append(checkbox("丢弃改动并清理", false, v => { discard = v; }));
      if (deleting && preview.canDeleteBranch) dialog.append(checkbox("同时删除交付分支", false, v => { deleteBranch = v; }));
      const cancel = button("取消"), confirm = button(deleting ? "确认删除" : "确认归档", "btn btn-warn");
      cancel.autofocus = true;
      cancel.onclick = () => dialog.close();
      confirm.onclick = async () => {
        confirm.disabled = true;
        try {
          const response = await callServerToolStrict("app_confirm_ticket_cleanup", { ...args, token: preview.token, discard, deleteBranch });
          const result = response.structuredContent as { pending: string[] };
          showToast(result.pending.length ? title + " · 待清理：" + result.pending.join("、") : title + "完成");
          if (deleting) selectedTicketId = null;
          dialog.close();
          await refreshDashboard();
        } catch (error) { dialog.close(); showToast((error as Error).message, true); }
      };
      dialog.append(cancel, confirm);
      document.body.append(dialog);
      dialog.onclose = () => dialog.remove();
      dialog.showModal();
    } catch (error) { showToast((error as Error).message, true); }
  },
  onAttachTicket: (ticketId) => composer.selectTicket(ticketId),
  onSelectTicket: openTicket,
  onBack: () => {
    navigate("execution", detailHistory.pop() ?? null);
  },
  onRefresh: () => {
    void refreshDashboard();
  },
  onListChange: () => { void refreshDashboard(true); },
  onStopTicket: async (ticket: TicketRecord) => {
    try {
      if (ticket.engine === "gemini_subagent" && ticket.status === "running") {
        await sendMessageToOrchestrator(
          `[SuperAgent 调度请求] 请停止 Gemini 工单 ${ticket.id}，保留未保存改动。`
        );
        showToast(`已通知主调度终止 Gemini 工单 ${ticket.id}`);
        return;
      }
      const res = await callServerToolStrict("app_ticket_action", {
        ticketId: ticket.id,
        action: "stop",
        ...(ticket.status === "queued" ? { expectedStatus: "queued" } : {}),
      });
      const content = res.structuredContent as { unsavedWorkWarning?: string | null } | undefined;
      showToast(content?.unsavedWorkWarning || (ticket.status === "queued" ? `已取消 ${ticket.id} 的等待` : `已停止工单 ${ticket.id}`));
      void refreshDashboard();
    } catch (err: unknown) {
      showToast(`停止失败: ${(err as Error).message}`, true);
      void refreshDashboard();
    }
  },
  onDirectFollowup: async (ticket: TicketRecord, prompt: string) => {
    try {
      const res = await callServerToolStrict("app_ticket_action", {
        ticketId: ticket.id,
        action: "followup",
        prompt,
      });
      const content = res.structuredContent as { mode?: string } | undefined;
      showToast(
        content?.mode === "queued_followup"
          ? `追问已入队，待 ${ticket.id} 当前轮次结束后自动恢复`
          : `已恢复执行工单 ${ticket.id}`
      );
      void refreshDashboard();
      return true;
    } catch (err: unknown) {
      showToast(`追问失败: ${(err as Error).message}`, true);
      return false;
    }
  },
  onAskOrchestratorReview: async (ticket, runId) => {
    try {
      await sendMessageToOrchestrator(`[SuperAgent 调度请求] 请审核 ${ticket.id} ${runId ?? ""} 的改动。`);
      showToast(`已通知主调度审核 ${ticket.id}`);
    } catch (err: unknown) {
      showToast(`通知主调度失败: ${(err as Error).message}`, true);
    }
  },
  onDraftOutOfScopeTicket: async (ticket, runId) => {
    try {
      await sendMessageToOrchestrator(`[SuperAgent 调度请求] 请根据 ${ticket.id} ${runId ?? ""} 的超范围问题起草新工单授权。`);
      showToast("已请主调度起草新工单");
    } catch (err: unknown) {
      showToast(`通知主调度失败: ${(err as Error).message}`, true);
    }
  },
  onAskOrchestratorFinalize: async (ticket, reportRunId) => {
    try {
      if (ticket.deliverableKind === "report") {
        if (ticket.status === "archived") {
          await sendMessageToOrchestrator(`[SuperAgent 调度请求] 请重试清理报告工单 ${ticket.id} 的工作副本。`);
          showToast(`已通知主调度重试清理 ${ticket.id}`);
          return;
        }
        await sendMessageToOrchestrator(`[SuperAgent 调度请求] 请交付 ${ticket.id} 轮次 ${reportRunId} 的原生报告并清理工作副本。`);
        showToast(`已通知主调度生成 ${ticket.id} 的报告`);
        return;
      }
      const alreadyDelivered = hasCurrentDelivery(ticket);
      const instruction = alreadyDelivered ? "清理已交付的工作副本" : "将成果保存到工单分支";
      await sendMessageToOrchestrator(`[SuperAgent 调度请求] 请为 ${ticket.id} ${instruction}。`);
      showToast(`已通知主调度收尾交付 ${ticket.id}`);
    } catch (err: unknown) {
      showToast(`通知主调度失败: ${(err as Error).message}`, true);
    }
  },
  onOpenFileInAuxPane: async (fileUri: string) => {
    try {
      const result = await app.request(
        {
          method: "com.google.antigravity/toggle-aux-pane",
          params: { tabType: "fileView", uri: fileUri },
        } as unknown as Parameters<typeof app.request>[0],
        z.object({ isError: z.boolean().optional() }).passthrough()
      );
      if (result.isError) {
        showToast("当前视图无法在侧栏打开该文件", true);
      }
    } catch {
      showToast("预览未能打开。报告可在原对话 Overview → Artifacts 查看", true);
    }
  },
  onLoadFileDiff: async (ticketId, filePath, offsetLines, offsetChars) => {
    try {
      const res = await callServerToolStrict("app_get_file_diff", {
        ticketId,
        filePath,
        offsetLines,
        offsetChars,
        limitLines: 160,
      });
      return (res.structuredContent as unknown as FileDiffPage) ?? null;
    } catch (err: unknown) {
      showToast(`加载 Diff 失败: ${(err as Error).message}`, true);
      return null;
    }
  },
  onReplayFollowup: async (ticket, followupId) => {
    try {
      await callServerToolStrict("app_ticket_action", { ticketId: ticket.id, action: "replay_followup", followupId });
      if (ticket.engine === "gemini_subagent" && ticket.status !== "running" && canSendMessage()) {
        await sendMessageToOrchestrator(`[SuperAgent 调度请求] 请为 ${ticket.id} 重放追问 #${followupId}。`);
      }
      showToast("追问已重新排队");
    } catch (error) {
      showToast((error as Error).message, true);
    }
    await refreshDashboard();
  },
  onListTicketFollowups: async (ticketId) => {
    try {
      const res = await callServerToolStrict("app_list_ticket_followups", { ticketId });
      return (res.structuredContent as { followups: FollowupPreview[] }).followups;
    } catch (error) {
      showToast(`读取排队追问失败: ${(error as Error).message}`, true);
      return null;
    }
  },
});

const registryPanel = new RegistryPanelController(registryMount, {
  onProbeCodex: async () => {
    try {
      await callServerToolStrict("app_probe_codex", {});
      showToast("已完成本机 Codex CLI 探测");
      await refreshDashboard();
      return true;
    } catch (err: unknown) {
      showToast(`探测失败: ${(err as Error).message}`, true);
      return false;
    }
  },
  onSelectCodexCandidate: async (candidatePath) => {
    try {
      await callServerToolStrict("app_select_codex_candidate", {
        candidatePath,
      });
      showToast("已更新 Codex 可执行路径");
      await refreshDashboard();
      return true;
    } catch (err: unknown) {
      showToast(`切换失败: ${(err as Error).message}`, true);
      return false;
    }
  },
  onCreateProfile: async (profile) => {
    try {
      await callServerToolStrict(
        "app_create_profile",
        profile as unknown as Record<string, unknown>
      );
      showToast(`已创建执行者 ${profile.id}`);
      await refreshDashboard(false);
      return true;
    } catch (err: unknown) {
      showToast(`创建失败: ${(err as Error).message}`, true);
      return false;
    }
  },
  onDeleteProfile: async (profileId) => {
    try {
      await callServerToolStrict("app_delete_profile", { id: profileId });
      showToast(`已删除执行者 ${profileId}`);
      await refreshDashboard(false);
      return true;
    } catch (err: unknown) {
      showToast(`删除失败: ${(err as Error).message}`, true);
      return false;
    }
  },
  onSaveProfile: async (profile) => {
    try {
      await callServerToolStrict(
        "app_save_profile",
        profile as unknown as Record<string, unknown>
      );
      showToast(`已保存执行者 ${profile.id}`);
      registryPanel.clearDraft(profile.id);
      await refreshDashboard(false);
      return true;
    } catch (err: unknown) {
      showToast(`保存失败: ${(err as Error).message}`, true);
      return false;
    }
  },
  onCleanSessions: async () => {
    try {
      const result = await callServerToolStrict("app_clean_sessions", {});
      showToast("已清理 " + result.structuredContent?.count + " 个过期会话");
      await refreshDashboard();
    } catch (error) { showToast((error as Error).message, true); }
  },
  onSessionBypass: async (conversationId, bypass) => {
    try {
      await callServerToolStrict("app_set_session_bypass", { conversationId, bypass });
    } catch (error) {
      showToast((error as Error).message, true);
    }
    await refreshDashboard();
  },
  onSaveSettings: async (settings) => {
    try {
      await callServerToolStrict(
        "app_update_settings",
        settings as unknown as Record<string, unknown>
      );
      showToast("已保存全局运行设置");
      registryPanel.clearDraft("global");
      await refreshDashboard(false);
      return true;
    } catch (err: unknown) {
      showToast(`保存失败: ${(err as Error).message}`, true);
      return false;
    }
  },
});

function openTicket(id: string): void {
  if (id === selectedTicketId && activeTab === "execution") {
    void refreshDashboard();
    return;
  }
  if (!isWide()) detailHistory.push(selectedTicketId);
  navigate("execution", id);
}

function navigate(tab: Tab, id: string | null): void {
  userNavigated = true;
  const switched = tab !== activeTab;
  activeTab = tab;
  selectedTicketId = id;
  syncNavigation();
  if (switched) window.scrollTo(0, 0);
  renderAll();
  if (switched || tab === "execution" && id) void refreshDashboard();
}

function syncNavigation(): void {
  for (const btn of tabs) {
    const active = btn.dataset.tab === activeTab;
    btn.setAttribute("aria-selected", String(active));
    btn.tabIndex = active ? 0 : -1;
    btn.classList.toggle("active", active);
    document.getElementById(btn.getAttribute("aria-controls")!)!.hidden = !active;
  }
}

const settingButtons = Array.from(document.querySelectorAll<HTMLButtonElement>("[data-settings]"));

function selectSettingsGroup(group: SettingsGroup): void {
  for (const btn of settingButtons) btn.setAttribute("aria-pressed", String(btn.dataset.settings === group));
  registryPanel.selectGroup(group);
  if (activeTab === "settings") void refreshDashboard();
}

for (const btn of settingButtons) {
  btn.onclick = () => selectSettingsGroup(btn.dataset.settings as SettingsGroup);
}

function isWide(): boolean {
  return getComputedStyle(boardMount).getPropertyValue("--split").trim() === "1";
}

function renderNotices(snapshot: DashboardSnapshot): void {
  const enabled = snapshot.profiles.filter(p => p.enabled);
  const issue = !enabled.length ? "尚未启用执行者" :
    enabled.some(p => p.engine === "codex_cli") && !snapshot.codexProbe.ready ? "本机 Codex 未就绪" : "";
  const openSettings = () => {
    selectSettingsGroup(enabled.length ? "environment" : "profiles");
    navigate("settings", selectedTicketId);
  };
  const { normalActive, normalLimit, followupActive, followupLimit } = snapshot.slotUsage;
  const running = normalActive + followupActive;
  const queuedTicket = snapshot.tickets.find(t => t.status === "queued");
  const queue = snapshot.queuedFollowups;
  const queued = snapshot.tickets.filter(t => t.status === "queued").length + queue.reduce((n, f) => n + f.count, 0);
  const parts = [
    running && `执行中 ${running}/${normalLimit + (followupActive ? followupLimit : 0)}`,
    queued && `排队 ${queued}`, issue && "运行问题",
  ].filter(Boolean);
  activity.hidden = !parts.length;
  activity.textContent = parts.join(" · ");
  activity.onclick = () => {
    if (issue) return openSettings();
    const id = queuedTicket?.id ?? queue[0]?.ticketId ?? snapshot.tickets.find(t => t.status === "running")?.id;
    if (id) openTicket(id);
  };
  const health = snapshot.relayHealth;
  const banner = document.getElementById("relay-notice")!;
  banner.hidden = health.status !== "degraded";
  if (health.status === "degraded") {
    const strip = el("div", "work-strip");
    const retry = button("重试", "btn btn-quiet");
    retry.onclick = async () => {
      try {
        const result = await callServerToolStrict("app_retry_notifications", {});
        showToast("已受理 " + result.structuredContent?.accepted + " 项" + (health.offline ? "，等待 Sidecar 恢复" : ""));
        await refreshDashboard();
      } catch (error) { showToast((error as Error).message, true); }
    };
    strip.append(el("strong", undefined, "完工回推异常"), el("span", undefined,
      [health.offline && "等待 Sidecar 恢复", health.lastError, `连续失败 ${health.failures} · 待发 ${health.pending}`,
      "最后心跳 " + (health.lastHeartbeat ?? "未连接"), health.nextRetry && "下次重试 " + health.nextRetry].filter(Boolean).join(" · ")), retry);
    if (!banner.firstElementChild?.isEqualNode(strip)) banner.replaceChildren(strip);
  }
  if (activeTab !== "execution") return;
  const next = el("div", "notice-stack");
  if (issue) {
    const strip = el("div", "work-strip");
    const fix = button("打开设置", "btn btn-quiet");
    fix.dataset.notice = "settings";
    fix.onclick = openSettings;
    strip.append(el("strong", undefined, "运行问题"), el("span", undefined, issue), fix);
    next.append(strip);
  }
  const attention = snapshot.tickets.filter(t => ticketStage(t) === "attention");
  if (attention.length) {
    const strip = el("div", "work-strip");
    strip.append(el("strong", undefined, "需要你处理"));
    for (const ticket of attention) {
      const stale = snapshot.selectedTicketDetail?.ticket.id === ticket.id && snapshot.selectedTicketDetail.reviewStale;
      const link = button(`${ticket.id} · ${ticketStatusLabel(ticket, stale)}`, "btn btn-quiet");
      link.title = ticket.title;
      link.dataset.notice = ticket.id;
      link.onclick = () => openTicket(ticket.id);
      strip.append(link);
    }
    next.append(strip);
  }
  notices.hidden = !next.childElementCount;
  if (notices.firstElementChild?.isEqualNode(next)) return;
  const key = (document.activeElement as HTMLElement)?.dataset.notice;
  notices.replaceChildren(next);
  if (key) notices.querySelector<HTMLElement>(`[data-notice="${CSS.escape(key)}"]`)?.focus({ preventScroll: true });
}

function renderAll(background = false): void {
  if (currentSnapshot) renderNotices(currentSnapshot);
  if (activeTab === "execution") {
    if (isWide() && !selectedTicketId && currentSnapshot?.tickets.length) {
      const tickets = currentSnapshot.tickets;
      selectedTicketId = (tickets.find(t => ticketStage(t) === "attention") ?? tickets[0]!).id;
      void refreshDashboard();
    }
    composer.render(currentSnapshot, canSendMessage() || Boolean(app.getHostCapabilities()?.updateModelContext?.text), background);
    const origin = detailHistory.at(-1);
    const backLabel = origin ? `返回 ${origin}` : "返回工单列表";
    board.render(currentSnapshot, selectedTicketId, canSendMessage(), background, backLabel);
  } else {
    registryPanel.render(currentSnapshot, background);
  }
}

function scheduleNextPoll(): void {
  if (pollTimer !== null) {
    window.clearTimeout(pollTimer);
    pollTimer = null;
  }
  const hasLocalWork = Boolean(attachedDispatchId);
  if (document.hidden && !hasLocalWork) return;
  const hasRunning = Boolean(
    currentSnapshot?.tickets.some((t) => t.status === "running")
  );
  const delayMs = !document.hidden && hasRunning ? 2500 : hasLocalWork ? 8000 : 30000;
  pollTimer = window.setTimeout(() => {
    pollTimer = null;
    void refreshDashboard(true);
  }, delayMs);
}

async function refreshDashboard(background = false): Promise<void> {
  if (pollInFlight) {
    pendingRefresh = true;
    if (!background) pendingRefreshBackground = false;
    return;
  }
  pollInFlight = true;
  const requestedTicketId = activeTab === "execution" ? selectedTicketId : null;
  const requestedPage = board.historyRequest;
  const dispatchIds = attachedDispatchId ? [attachedDispatchId] : [];
  try {
    if (document.hidden) {
      if (attachedDispatchId) {
        const res = await callServerToolStrict("app_get_dispatch_status", { dispatchIds });
        await composer.clearAcceptedAttachment(attachedDispatchId, (res.structuredContent as { updates: { dispatchId: string }[] }).updates);
      }
      return;
    }
    const includeChanges = Boolean(requestedTicketId &&
      (!background || Date.now() - lastSampledAt >= 30000));
    const res = await callServerToolStrict("app_get_dashboard", {
      ...requestedPage,
      profileSettings: activeTab === "settings" && document.querySelector('[data-settings="profiles"]')?.getAttribute("aria-pressed") === "true",
      settings: activeTab === "settings" && document.querySelector('[data-settings="workspace"]')?.getAttribute("aria-pressed") === "true",
      includeDefaultDetail: false,
      includeChanges,
      ...(requestedTicketId ? { selectedTicketId: requestedTicketId } : {}),
      ...(dispatchIds.length ? { dispatchIds } : {}),
    });
    if (res.structuredContent) {
      const next = res.structuredContent as unknown as DashboardSnapshot;
      if (next.dispatchUpdates) await composer.clearAcceptedAttachment(attachedDispatchId, next.dispatchUpdates);
      const ticketChanged = requestedTicketId !== (activeTab === "execution" ? selectedTicketId : null);
      if (ticketChanged || requestedPage !== board.historyRequest) {
        pendingRefresh = true;
        if (ticketChanged) pendingRefreshBackground = false;
      } else {
        const detail = next.selectedTicketDetail;
        const previous = currentSnapshot?.selectedTicketDetail;
        if (includeChanges && detail) lastSampledAt = Date.now();
        if (detail?.workspaceState === "unsampled" && !includeChanges) {
          if (!previous || previous.ticket.id !== detail.ticket.id || previous.ticket.status !== detail.ticket.status ||
              previous.ticket.worktreePath !== detail.ticket.worktreePath || previous.runs[0]?.runId !== detail.runs[0]?.runId ||
              previous.ticket.approvedSnapshotHash !== detail.ticket.approvedSnapshotHash ||
              previous.ticket.deliveredCommitSha !== detail.ticket.deliveredCommitSha || previous.workspaceState === "missing") {
            pendingRefresh = true;
            pendingRefreshBackground = false;
          } else {
            detail.changes = previous.changes;
            detail.changesError = previous.changesError;
            detail.workspaceState = previous.workspaceState;
            detail.reviewStale = previous.reviewStale;
            detail.reportBlockedReason = previous.reportBlockedReason;
          }
        }
        if (next.relayMigrationNotice) showToast("旧侧栏通知已停用，可在设置中开启完工回推。");
        currentSnapshot = next;
        if (!document.hidden) renderAll(background);
      }
    }
  } catch (error) {
    if (!background || !currentSnapshot) showToast(`刷新失败，将自动重试。 ${(error as Error).message}`, true);
  } finally {
    pollInFlight = false;
    if (pendingRefresh) {
      const nextBg = pendingRefreshBackground;
      pendingRefresh = false;
      pendingRefreshBackground = true;
      void refreshDashboard(nextBg);
    } else {
      scheduleNextPoll();
    }
  }
}

for (const [index, btn] of tabs.entries()) {
  btn.addEventListener("click", () => {
    navigate(btn.dataset.tab as Tab, selectedTicketId);
  });
  btn.addEventListener("keydown", (event) => {
    const positions: Record<string, number> = {
      ArrowRight: (index + 1) % tabs.length, ArrowLeft: (index + tabs.length - 1) % tabs.length,
      Home: 0, End: tabs.length - 1,
    };
    const position = positions[event.key];
    if (position === undefined) return;
    event.preventDefault();
    tabs[position]!.focus();
    tabs[position]!.click();
  });
}

// Register handlers BEFORE connect() so no initial notification is missed.
app.ontoolresult = (result) => {
  if (result.structuredContent) {
    currentSnapshot = result.structuredContent as unknown as DashboardSnapshot;
    const id = result.structuredContent.initialTicketId;
    if (!userNavigated && typeof id === "string") {
      activeTab = "execution";
      selectedTicketId = id;
      syncNavigation();
    }
    renderAll();
  }
};

app.onhostcontextchanged = (ctx) => {
  if (ctx.theme) applyDocumentTheme(ctx.theme);
  if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
};

await app.connect();
document.addEventListener("visibilitychange", () => {
  if (document.hidden) scheduleNextPoll();
  else void refreshDashboard();
});
const ctx = app.getHostContext();
if (ctx?.theme) applyDocumentTheme(ctx.theme);
if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);

let wideLayout = isWide();
new ResizeObserver(() => {
  const wide = isWide();
  if (wide === wideLayout) return;
  wideLayout = wide;
  renderAll();
}).observe(document.getElementById("app")!);

renderAll();
void refreshDashboard();
