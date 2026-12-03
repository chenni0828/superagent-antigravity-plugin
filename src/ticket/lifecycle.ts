import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { SuperAgentAppContext } from "../mcp-server/context.js";
import type { TicketRecord } from "../shared/types.js";
import { listTicketChanges } from "../workspace/diff.js";
import { deleteMergedTicketBranch, mainContainsCommit } from "../workspace/delivery.js";
import {
  canonicalPath, deleteTicketBaselineRef, findRegisteredWorktree, listRegisteredWorktrees, removeOwnedBranch,
  removeOwnedWorktree, runGit, ticketBaselineRef, verifyExistingWorktree, verifyManagedLocation, verifyReportWorktree
} from "../workspace/worktree.js";
import { isProcessAlive } from "./concurrency.js";

type Context = Pick<SuperAgentAppContext, "tickets" | "storage">;
type Action = "archive" | "delete";
type CleanupTicket = Pick<TicketRecord, "id" | "status" | "activeRunId" | "updatedAt" | "workspaceRoot" | "worktreePath" | "worktreeCleaned" |
  "deliverableKind" | "engine" | "branchName" | "baseCommitSha" | "deliveredBranch" | "deliveredCommitSha" | "reportUri" | "baselineMode">;

function resources(ticket: CleanupTicket) {
  const { id, workspaceRoot: repo, worktreePath: wt, branchName: branch } = ticket;
  const result = {
    offline: false, external: ticket.engine === "gemini_subagent", missing: !wt || !fs.existsSync(wt),
    files: 0, untracked: 0, ignoredCount: 0, commits: 0, snapshot: "", branchTip: "", deliveredTip: "",
    baseTip: "", occupied: false, problem: "", baseRef: ticket.baselineMode === "working_tree" ? ticketBaselineRef(id) : null
  };
  const top = runGit(repo, ["rev-parse", "--show-toplevel"], { allowFailure: true });
  if (top.exitCode || canonicalPath(top.stdout.trim()) !== canonicalPath(repo)) {
    result.offline = true;
    result.problem = "仓库离线或根目录已变更";
    return result;
  }
  const tip = (name: string | null) => name ? runGit(repo, ["branch", "--list", "--format=%(objectname)", "--", name]).stdout.trim() : "";
  if (result.baseRef) {
    result.baseTip = runGit(repo, ["rev-parse", "--verify", "--quiet", result.baseRef], { allowFailure: true }).stdout.trim();
    if (result.baseTip && result.baseTip !== ticket.baseCommitSha) {
      result.problem = "临时基线引用已改变";
      return result;
    }
  }
  result.branchTip = tip(branch);
  result.deliveredTip = tip(ticket.deliveredBranch);
  result.occupied = !!ticket.deliveredBranch && listRegisteredWorktrees(repo).some(entry =>
    entry.branchRef === "refs/heads/" + ticket.deliveredBranch &&
    (result.external || !wt || entry.canonicalWorktreePath !== canonicalPath(wt)));
  const detached = !branch && ticket.deliverableKind === "report";
  if (result.external || !wt || (!branch && !detached) || ticket.worktreeCleaned) return result;
  try {
    verifyManagedLocation(repo, id, wt, branch);
    const base = ticket.deliveredCommitSha ?? ticket.baseCommitSha;
    if (result.branchTip && result.branchTip !== base) {
      result.commits = Number(runGit(repo, ["rev-list", "--count", base + "..." + result.branchTip]).stdout);
    }
    if (result.missing) {
      const registered = findRegisteredWorktree(repo, wt);
      if (registered && (branch ? registered.branchRef !== "refs/heads/" + branch : !registered.detached || registered.head !== ticket.baseCommitSha)) throw new Error("工作副本登记已变化");
      return result;
    }
    if (detached) verifyReportWorktree(repo, id, wt, null, ticket.baseCommitSha);
    else verifyExistingWorktree(repo, wt, branch);
    const changes = listTicketChanges(id, wt, base);
    result.files = changes.totalFiles;
    result.snapshot = changes.snapshotHash;
    result.untracked = changes.files.filter(f => f.untracked).length;
    result.problem = changes.files.find(f => f.snapshotError)?.snapshotError ?? "";
    const ignored = runGit(wt, ["ls-files", "--others", "--ignored", "--exclude-standard", "-z"]).stdout.split("\0").filter(Boolean);
    result.ignoredCount = ignored.length;
    if (ignored.length) {
      const hash = crypto.createHash("sha256").update(result.snapshot);
      for (const file of ignored) {
        const entry = path.join(wt, file);
        const stat = fs.lstatSync(entry);
        hash.update(JSON.stringify([file, stat.size, stat.mtimeMs]));
      }
      result.snapshot = hash.digest("hex");
    }
  } catch (error) { result.problem = (error as Error).message; }
  return result;
}

function ticketForCleanup(ctx: Context, id: string): CleanupTicket {
  const current = ctx.tickets.getTicket(id);
  if (current) return current;
  const deferred = ctx.storage.db.prepare("SELECT value_json FROM kv_settings WHERE key=?").get("cleanup:" + id);
  if (!deferred) throw new Error("未找到工单 " + id);
  return JSON.parse(String(deferred.value_json)) as CleanupTicket;
}

export function previewLifecycle(ctx: Context, id: string, action: Action) {
  const ticket = ticketForCleanup(ctx, id);
  if (ticket.activeRunId || ticket.status === "running" || ctx.storage.db.prepare(
    "SELECT 1 FROM ticket_runs WHERE ticket_id=? AND status='running'").get(id)) throw new Error("工单正在运行");
  const state = resources(ticket);
  const localFiles = action === "delete" ? [ctx.storage.logsDir, ctx.storage.patchesDir].flatMap(dir =>
    fs.readdirSync(dir).filter(name => name.startsWith(id + "-") && (dir === ctx.storage.logsDir
      ? /^\d+(?:\.jsonl|-last\.json)$/ : /^(?:incremental-[a-f0-9]{10}-)?[a-f0-9]{10}\.patch$/).test(name.slice(id.length + 1)))
      .sort().map(name => path.join(dir, name))) : [];
  const dirty = !!(state.files || state.ignoredCount || state.commits);
  const canDeleteBranch = !!ticket.deliveredBranch && !!ticket.deliveredCommitSha && !state.occupied &&
    (ticket.deliveredBranch === "superagent/" + id || ticket.deliveredBranch.replace(/-[a-f0-9]{4,8}$/, "") === "superagent/" + id) &&
    ticket.deliveredCommitSha === state.deliveredTip && mainContainsCommit(ticket.workspaceRoot, ticket.deliveredCommitSha);
  const token = crypto.createHash("sha256").update(JSON.stringify([action, ticket, state, localFiles])).digest("hex");
  return {
    ticketId: id, action, token, state, dirty, canDeleteBranch, localFiles, worktree: ticket.worktreePath,
    branch: ticket.branchName, deliveredBranch: ticket.deliveredBranch, artifact: ticket.reportUri
  };
}

export function executeLifecycle(ctx: Context, id: string, action: Action, options: {
  token?: string; discard?: boolean; deleteBranch?: boolean;
} = {}) {
  const { storage, tickets } = ctx;
  const key = "lifecycle-owner:" + id;
  if (action === "archive") tickets.getTicketOrThrow(id);
  const ticket = ticketForCleanup(ctx, id);
  const plan = previewLifecycle(ctx, id, action);
  if ((action === "delete" || options.discard) && !options.token || options.token && options.token !== plan.token)
    throw new Error("确认已过期，请重新预览");
  if (options.deleteBranch && (action !== "delete" || !plan.canDeleteBranch)) throw new Error("无法删除交付分支，请重新预览分支占用与提交");
  storage.withTransaction(() => {
    const owner = storage.db.prepare("SELECT value_json FROM kv_settings WHERE key=?").get(key);
    if (owner && isProcessAlive(Number(owner.value_json))) throw new Error("工单清理正在执行");
    if (ticketForCleanup(ctx, id).updatedAt !== ticket.updatedAt) throw new Error("工单已变化，请重新预览");
    if (tickets.getTicket(id)) tickets.archive(id);
    storage.db.prepare("INSERT OR REPLACE INTO kv_settings VALUES(?,?,CURRENT_TIMESTAMP)").run(key, String(process.pid));
  });
  const removed: string[] = [], kept: string[] = [], pending: string[] = [];
  try {
    const state = resources(ticket);
    if (JSON.stringify(state) !== JSON.stringify(plan.state)) throw new Error("工作副本已变化，请重新预览");
    const preserve = !!state.problem || (!state.missing && plan.dirty && !options.discard);
    if (state.problem) pending.push(state.problem);
    if (preserve && state.baseRef) kept.push(state.baseRef);
    if (ticket.reportUri) kept.push(ticket.reportUri);
    if (ticket.worktreePath && !ticket.worktreeCleaned) {
      if (preserve || state.external) kept.push(ticket.worktreePath);
      else if (ticket.branchName || ticket.deliverableKind === "report") {
        removeOwnedWorktree(ticket.workspaceRoot, id, ticket.worktreePath, ticket.branchName, plan.dirty, ticket.baseCommitSha);
        removed.push(ticket.worktreePath);
        storage.db.prepare("UPDATE tickets SET worktree_cleaned=1 WHERE id=?").run(id);
      }
    }
    if (!preserve && !state.external && state.baseRef && state.baseTip) {
      deleteTicketBaselineRef(ticket.workspaceRoot, id, ticket.baseCommitSha);
      removed.push(state.baseRef);
    }
    if (!preserve && !state.external && ticket.branchName && ticket.branchName !== ticket.deliveredBranch &&
      state.branchTip === ticket.baseCommitSha && ticket.worktreePath) {
      verifyManagedLocation(ticket.workspaceRoot, id, ticket.worktreePath, ticket.branchName);
      removeOwnedBranch(ticket.workspaceRoot, ticket.branchName, state.branchTip);
      removed.push(ticket.branchName);
    } else if (ticket.branchName && state.branchTip && ticket.branchName !== ticket.deliveredBranch) kept.push(ticket.branchName);
    if (ticket.deliveredBranch) {
      if (options.deleteBranch && !preserve) {
        deleteMergedTicketBranch(ticket.workspaceRoot, ticket.deliveredBranch, ticket.deliveredCommitSha!);
        removed.push(ticket.deliveredBranch);
      } else kept.push(ticket.deliveredBranch);
    }
    if (action === "delete") {
      for (const file of plan.localFiles) { fs.rmSync(file, { force: true }); removed.push(file); }
      storage.withTransaction(() => {
        if (tickets.getTicket(id)) tickets.deleteTicketRecord(id);
        if (pending.length) {
          const { id, status, updatedAt, workspaceRoot, worktreePath, worktreeCleaned, engine, branchName, baseCommitSha,
            deliverableKind, deliveredBranch, deliveredCommitSha, reportUri, baselineMode } = ticket;
          storage.db.prepare("INSERT OR REPLACE INTO kv_settings VALUES(?,?,CURRENT_TIMESTAMP)").run("cleanup:" + id,
            JSON.stringify({
              id, status, updatedAt, workspaceRoot, worktreePath, worktreeCleaned, engine, branchName, baseCommitSha,
              deliverableKind, deliveredBranch, deliveredCommitSha, reportUri, baselineMode, activeRunId: null
            }));
        } else storage.db.prepare("DELETE FROM kv_settings WHERE key=?").run("cleanup:" + id);
      });
      removed.push("工单数据库记录");
    }
    return { ticketId: id, files: state.files, untracked: state.untracked, commits: state.commits, removed, kept, pending };
  } finally { storage.db.prepare("DELETE FROM kv_settings WHERE key=?").run(key); }
}
