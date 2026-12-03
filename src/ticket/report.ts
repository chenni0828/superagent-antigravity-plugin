import { withdrawNotifications } from "../notification/outbox.js";
import MarkdownIt from "markdown-it";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { SuperAgentAppContext } from "../mcp-server/context.js";
import type { TicketRecord } from "../shared/types.js";
import { inspectTicketWorkspace } from "../workspace/preflight.js";
import { assertIgnoredFilesReclaimable, reclaimOwnedWorktree, removeOwnedBranch, verifyManagedLocation, deleteTicketBaselineRef, findRegisteredWorktree, runGit, verifyReportWorktree, withRepositoryLock } from "../workspace/worktree.js";

const markdown = new MarkdownIt();
const reportReferences = new RegExp([
  /(`+)([^`]+?)\1/.source,
  /\[([^\]\n]*)\]\((<[^>\n]+>|(?:[^()\n]|\([^()\n]*\))+?)(\s+(?:"[^"]*"|'[^']*'))?\)/.source,
  /^(\s{0,3}\[[^\]]+\]:\s*)(<[^>]+>|\S+)/.source,
  /(?<![\p{L}\p{N}_./:\\-])((?:file:\/\/\/|[A-Za-z]:[\\/]|\/|(?:\.\/)?\.superagent-worktrees[\\/])[^`<>()\[\]\r\n]+?(?:#L\d+(?:-L?\d+)?|:\d+(?::\d+)?(?:-\d+)?)(?![\w/]))/u.source,
].join("|"), "gu");

export function normalizeReportReferences(source: string, repo: string, worktree: string | null) {
  const issues: { line: number; column: number; reference: string }[] = [];
  const paths = /^[A-Za-z]:[\\/]|^\\\\/.test(repo) ? path.win32 : path.posix;
  const managed = ".superagent-worktrees/";
  const relativeCopy = worktree && paths.relative(repo, worktree).replaceAll("\\", "/");
  const codeLines = new Set<number>();
  for (const token of markdown.parse(source, {})) {
    if ((token.type === "fence" || token.type === "code_block") && token.map) {
      for (let i = token.map[0]; i < token.map[1]; i++) codeLines.add(i);
    }
  }
  const lines = source.split("\n").map((line, index) => {
    if (codeLines.has(index)) return line;
    const normalize = (ref: string, column: number, link = false) => {
      if (/^(?:https?:|mailto:|#)/i.test(ref)) return ref;
      const location = (link ? /[?#].*$|:\d+(?::\d+)?(?:-\d+)?$/ : /#L\d+(?:-L?\d+)?$|:\d+(?::\d+)?(?:-\d+)?$/i).exec(ref);
      let file = location ? ref.slice(0, location.index) : ref;
      if (link || file.startsWith("file://")) {
        try { file = decodeURIComponent(file); } catch (error) { if (!(error instanceof URIError)) throw error; }
      }
      file = file.replaceAll("\\", "/").replace(/^file:\/\/(?=\/)/i, "").replace(/^\/(?=[A-Za-z]:\/)/, "");
      file = file.replace(/^\.\//, "");
      let relative: string | undefined;
      if (paths.isAbsolute(file)) {
        if (worktree) relative = paths.relative(worktree, file);
      } else if (file.startsWith(managed)) {
        if (relativeCopy && file.startsWith(relativeCopy + "/")) relative = paths.normalize(file.slice(relativeCopy.length + 1));
      } else if (!paths.normalize(file).replaceAll("\\", "/").startsWith("../") && !file.includes("/" + managed) && !/^(?:[A-Za-z]:\/|file:)/i.test(file)) {
        return ref;
      }
      if (!relative || relative === ".." || relative.startsWith(".." + paths.sep) || paths.isAbsolute(relative)) {
        // Inline commands, API routes and regexes can start with a slash too.
        if (!link && !location && !file.startsWith(managed) && !file.includes("/" + managed) && !/^file:/i.test(ref)) return ref;
        issues.push({ line: index + 1, column: column + 1, reference: ref });
        return ref;
      }
      let result = relative.replaceAll("\\", "/");
      if (link) {
        // Re-escape path characters with special meaning in URLs or Markdown before restoring the suffix.
        result = result.replace(/[%#?()<>\[\]]/g, char => "%" + char.charCodeAt(0).toString(16).toUpperCase());
        if (ref.includes("%20")) result = result.replaceAll(" ", "%20");
      }
      return result + (location?.[0] ?? "");
    };

    return line.replace(reportReferences,
      (_match, ticks, code, label, target, title, definition, dest, bare, offset: number) => {
        if (ticks) return ticks + normalize(code, offset + ticks.length) + ticks;
        if (bare) return normalize(bare, offset);
        const value = (target ?? dest) as string;
        const angle = value.startsWith("<") && value.endsWith(">");
        const ref = angle ? value.slice(1, -1) : value;
        const quoted = label?.match(/^(`+)(.+)\1$/);
        const prefix = definition ?? "[" + (quoted
          ? quoted[1] + normalize(quoted[2], offset + 1 + quoted[1].length) + quoted[1]
          : normalize(label, offset + 1)) + "](";
        let mapped = normalize(ref, offset + (definition?.length ?? label.length + 3) + Number(angle), true);
        if (angle || (mapped !== ref && /\s/.test(mapped))) mapped = "<" + mapped + ">";
        return prefix + mapped + (title ?? "") + (definition ? "" : ")");
      });
  });
  return issues.length ? { report: source, referenceIssues: issues } : { report: lines.join("\n") };
}

export function readReport(ctx: Pick<SuperAgentAppContext, "storage" | "tickets">, ticketId: string, runId?: string) {
  return ctx.storage.withTransaction(() => {
    const ticket = ctx.tickets.getTicketOrThrow(ticketId);
    if (ticket.deliverableKind !== "report") throw new Error(`工单 ${ticketId} 不是报告工单。`);
    const latest = ctx.tickets.listRunOverviews(ticketId, 1)[0];
    const id = runId ?? latest?.runId;
    if (!id) throw new Error(`工单 ${ticketId} 尚无执行轮次。`);
    const isLatest = id === latest?.runId;
    const metadata = { runId: id, isLatest, filename: `${ticketId}-${id}.md` };
    if (isLatest && ticket.reportUri) return { ...metadata, reportUri: ticket.reportUri, summary: ticket.latestSummary };
    const run = ctx.tickets.getRun(id);
    if (!run || run.ticketId !== ticketId) throw new Error(`工单 ${ticketId} 没有轮次 ${id}。`);
    if (run.status !== "completed" || run.outcome !== "ready" || !run.summary?.trim()) {
      throw new Error(`轮次 ${id} 尚无就绪报告。`);
    }
    return { ...metadata, reportUri: null, ...normalizeReportReferences(run.summary, ticket.workspaceRoot, run.worktreePath) };
  }, "DEFERRED");
}

function assertReportArtifact(file: string, expected: string): void {
  if (!fs.existsSync(file) || fs.realpathSync(file) !== file || !fs.statSync(file).isFile() ||
      !expected.trim()) throw new Error("请先在原对话生成指定文件名的非空 Markdown Artifact。");
  const normalize = (text: string) => text.replace(/^\uFEFF/, "").replaceAll("\r\n", "\n").replace(/\n$/, "");
  if (normalize(fs.readFileSync(file, "utf8")) !== normalize(expected)) {
    throw new Error("原对话 Artifact 与该工单本轮的完整报告不一致。");
  }
}

function assertReportWorktreeRemovable(worktreePath: string, baseCommitSha: string): void {
  const head = runGit(worktreePath, ["rev-parse", "HEAD"]).stdout.trim();
  const status = runGit(worktreePath, ["status", "--porcelain", "--untracked-files=all"]).stdout;
  if (head !== baseCommitSha || status) throw new Error("审查工作区存在改动，请核查；工作区已保留。");
  assertIgnoredFilesReclaimable(worktreePath);
}

export function removeReportWorktree(ticket: TicketRecord): void {
  const { id, workspaceRoot, worktreePath, branchName, baseCommitSha } = ticket;
  if (!worktreePath) throw new Error("缺少托管工单的工作副本记录。");
  verifyManagedLocation(workspaceRoot, id, worktreePath, branchName);
  const entry = fs.existsSync(worktreePath);
  const staleRegistration = !entry && findRegisteredWorktree(workspaceRoot, worktreePath);
  if (entry) {
    verifyReportWorktree(workspaceRoot, id, worktreePath, branchName, baseCommitSha);
    assertReportWorktreeRemovable(worktreePath, baseCommitSha);
  } else if (staleRegistration && (staleRegistration.head !== baseCommitSha || (branchName ? staleRegistration.branchRef !== "refs/heads/" + branchName : !staleRegistration.detached))) {
    throw new Error("残留的 worktree 登记与报告分支不符");
  }
  reclaimOwnedWorktree(workspaceRoot, id, worktreePath, branchName, baseCommitSha);
  // A previous attempt may already have removed the worktree or its branch.
  const tip = branchName && runGit(workspaceRoot, ["branch", "--list", "--format=%(objectname)", "--", branchName]).stdout.trim();
  if (branchName && tip) {
    if (tip !== baseCommitSha) throw new Error("报告分支已离开基准提交，已保留分支。");
    removeOwnedBranch(workspaceRoot, branchName, baseCommitSha);
  }
  if (ticket.baselineMode === "working_tree") deleteTicketBaselineRef(workspaceRoot, id, baseCommitSha);
}

export function publishReport(
  ctx: Pick<SuperAgentAppContext, "storage" | "tickets">,
  ticketId: string,
  reportRunId?: string,
  reportSummary?: string,
  cleanupWorktree = false
) {
  const published = ctx.storage.withTransaction(() => {
    const current = ctx.tickets.getTicketOrThrow(ticketId);
    if (current.deliverableKind !== "report") throw new Error("该工单需要按代码改动交付。");
    const run = ctx.tickets.listRunOverviews(current.id, 1)[0];
    const complete = run && ctx.tickets.getRun(run.runId);
    const source = complete?.summary && normalizeReportReferences(complete.summary, current.workspaceRoot, complete.worktreePath);
    if (!source || source.referenceIssues?.length) throw new Error("本轮报告正文缺失或含无法映射的路径，须修订后再交付。");
    if (current.status === "archived" && current.reportUri) {
      if (reportRunId !== undefined && path.basename(fileURLToPath(current.reportUri)) !== `${current.id}-${reportRunId}.md`) {
        throw new Error("指定轮次与已交付报告的轮次不符。");
      }
      assertReportArtifact(fileURLToPath(current.reportUri), source.report);
      return current;
    }
    if (current.status !== "ready" || run?.status !== "completed" || run.outcome !== "ready" ||
        !current.latestSummary?.trim() || reportRunId !== run.runId) {
      throw new Error("请先生成本轮报告 Artifact，再用对应的 reportRunId 确认交付。");
    }
    if (current.engine !== "gemini_subagent" && current.worktreePath) {
      verifyReportWorktree(current.workspaceRoot, current.id, current.worktreePath, current.branchName, current.baseCommitSha);
    }
    const { reportBlockedReason } = inspectTicketWorkspace(current);
    if (reportBlockedReason) throw new Error(reportBlockedReason);
    const origin = ctx.storage.db.prepare("SELECT artifact_directory FROM tickets WHERE id = ?").get(ticketId);
    if (typeof origin?.artifact_directory !== "string") throw new Error("缺少原对话的宿主记录，请检查 Antigravity 派发 Hook。");
    const directory = fs.realpathSync(origin.artifact_directory);
    const file = path.join(directory, `${current.id}-${run.runId}.md`);
    assertReportArtifact(file, source.report);
    withdrawNotifications(ctx.storage, current.id);
    const conclusion = reportSummary ?? current.latestSummary;
    const now = new Date().toISOString();
    ctx.storage.db.prepare("UPDATE tickets SET status = 'archived', report_uri = ?, latest_summary = ?, updated_at = ? WHERE id = ?")
      .run(pathToFileURL(file).href, conclusion, now, current.id);
    ctx.tickets.appendEvent(current.id, run.runId, "info", "report_delivered", "审查报告已交付到原对话 Artifact");
    return ctx.tickets.getTicketOrThrow(current.id);
  });
  if (!cleanupWorktree || published.engine === "gemini_subagent" || published.worktreeCleaned) return published;

  // Commit publication first, so cleanup can be retried by ticket ID after a failure.
  try {
    withRepositoryLock(published.workspaceRoot, "cleanup", () => {
      const current = ctx.tickets.getTicketOrThrow(ticketId);
      if (current.worktreeCleaned) return;
      removeReportWorktree(current);
      ctx.storage.db.prepare("UPDATE tickets SET worktree_cleaned=1,cleanup_error=NULL,updated_at=? WHERE id=?")
        .run(new Date().toISOString(), ticketId);
    });
  } catch (error) {
    const reason = (error as Error).message;
    ctx.storage.withTransaction(() => {
      const row = ctx.storage.db.prepare("UPDATE tickets SET cleanup_error=?,updated_at=? WHERE id=? AND worktree_cleaned=0 AND cleanup_error IS NOT ?")
        .run(reason, new Date().toISOString(), ticketId, reason);
      if (row.changes) ctx.tickets.appendEvent(ticketId, null, "warn", "cleanup_pending", reason);
    });
  }
  return ctx.tickets.getTicketOrThrow(ticketId);
}
