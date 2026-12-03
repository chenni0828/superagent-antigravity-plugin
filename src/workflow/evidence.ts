import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { SuperAgentDatabase } from "../storage/db.js";
import type { TicketRunRecord } from "../shared/types.js";
import { runGit } from "../workspace/worktree.js";
import type { Assignment } from "./store.js";
import type { AcceptanceCheck, CheckResult, WorkflowItem, WorkflowSnapshot } from "./types.js";
import { matchesValidationCommand } from "../worker-codex/validation-command.js";

// Each page carries its own receipt. Only the independent review run's original report
// can acknowledge coverage. Dashboard reads or a main-chat approval do not count.
export function acceptanceChecks(item: WorkflowItem): AcceptanceCheck[] {
  return item.checks?.length ? item.checks : [{id:"review",kind:"inspection",label:item.acceptance,required:true}];
}

export function stageAcceptanceItem(flow: WorkflowSnapshot, item: WorkflowItem): WorkflowItem {
  if (item.stageId === "__integration" || item.role !== "implement") return item;
  const siblings = flow.items.filter(sibling => sibling.role === "implement" && sibling.id !== item.id);
  if (siblings.some(sibling => sibling.status !== "delivered")) return item;
  const checks = [...acceptanceChecks(item)];
  const seen = new Set(checks.filter(check => check.required && check.command).map(check => check.command));
  const ids = new Set(checks.map(check => check.id));
  let serial = 0;
  for (const sibling of siblings) {
    for (const check of sibling.checks ?? []) {
      if (!check.required || !check.command || check.kind === "inspection" || seen.has(check.command)) continue;
      let id: string;
      do { id = "integrated-" + ++serial; } while (ids.has(id));
      seen.add(check.command);
      ids.add(id);
      checks.push({ ...check, id, label: sibling.title + " · " + check.label });
    }
  }
  return { ...item, checks };
}
export function prepareEvidence(db: SuperAgentDatabase, repo: string, review: Assignment, worker: TicketRunRecord,
  criteria: AcceptanceCheck[], verifier?: Assignment) {
  if (!review.candidate) throw new Error("缺少冻结提交");
  const dir = path.join(db.dataDir,"review-evidence",review.id);
  if (!review.evidence_pages) db.withTransaction(() => {
    if (db.db.prepare("SELECT 1 FROM workflow_evidence WHERE assignment=? LIMIT 1").get(review.id)) return;
    const base = review.base_sha, sha = review.candidate!;
    const diff = ["--literal-pathspecs","diff","--no-color","--no-ext-diff","--no-textconv","--no-renames"];
    const names = runGit(repo,[...diff,"--name-only","-z",base,sha,"--"],{maxBuffer:Infinity}).stdout.split("\0").filter(Boolean);
    let count = 0;
    const put = db.db.prepare("INSERT INTO workflow_evidence VALUES(?,?,?,?)");
    const page = (body: string) => put.run(review.id,++count,body,randomBytes(12).toString("hex"));
    const commands=db.db.prepare("SELECT event_id AS eventId,run_id AS runId,command,exit_code AS exitCode,output_excerpt AS output FROM command_evidence WHERE run_id IN (?,?) ORDER BY event_id")
      .all(worker.runId,verifier?.runId ?? null);
    const overview=`验收条件\n${JSON.stringify(criteria)}\n基线 ${base}\n候选 ${sha}\n实施轮次 ${worker.runId}\n实施者阶段报告（原文）\n${worker.summary ?? "未提供"}\n待决问题\n${worker.question ?? "无"}\n实施者验证记录\n${worker.verificationSummary ?? "未执行"}\n独立验证\n${verifier ? JSON.stringify({profile:verifier.profile,run:verifier.runId,report:verifier.report_uri,summary:verifier.verification}) : "无"}\n命令证据\n${JSON.stringify(commands)}\n文件清单\n${names.join("\n")}`;
    const paginate=(source:string,title:string)=>{
      for (let start=0;start<Math.max(source.length,1);) {
        let end=Math.min(start+8192,source.length);
        const last=source.charCodeAt(end-1);
        if (end<source.length && last>=0xd800 && last<=0xdbff) end--;
        page(title+"\n"+source.slice(start,end));
        if (end===source.length) break;
        start=end;
      }
    };
    paginate(overview,"审查清单");
    for (const name of names) {
      const metadata = runGit(repo,[...diff,"--raw","--no-abbrev",base,sha,"--",name]).stdout;
      const body = runGit(repo,[...diff,"--full-index",base,sha,"--",name],{maxBuffer:Infinity}).stdout;
      // Git's binary diff supplies the blob identities in metadata. Text, deletion,
      // mode and symlink changes all retain their full immutable patch.
      paginate(body,`${name}\n${metadata}`);
    }
    db.db.prepare("UPDATE workflow_assignments SET evidence_pages=? WHERE id=?").run(count,review.id);
  });
  fs.mkdirSync(dir,{recursive:true});
  const rows=db.db.prepare("SELECT page,body,token FROM workflow_evidence WHERE assignment=? ORDER BY page").iterate(review.id);
  for (const p of rows) {
    const file=path.join(dir,`${p.page}.txt`), data=`${p.body}\nPAGE_RECEIPT ${p.token}\n`;
    try { fs.writeFileSync(file,data,{flag:"wx"}); }
    catch(error) {
      if ((error as NodeJS.ErrnoException).code!=="EEXIST" || fs.readFileSync(file,"utf8")!==data) throw error;
    }
  }
  return dir;
}
export function checkReviewResults(db: SuperAgentDatabase, item: WorkflowItem, work: Assignment, reviewer: Pick<TicketRunRecord,"runId"|"summary"|"projectRoot"> & {engine:TicketRunRecord["engine"]|"@main"},
  review: Assignment, verifier: TicketRunRecord | null = null): CheckResult[] {
  const encoded=reviewer.summary?.split(/\r?\n/).find(line=>line.startsWith("CHECKS "))?.slice(7);
  if (!encoded) throw new Error("审查报告缺少逐项 CHECKS 验收结果");
  const results: unknown=JSON.parse(encoded);
  const expected=acceptanceChecks(item);
  if (!Array.isArray(results) || results.length!==expected.length) throw new Error("验收项与已批准计划不符");
  return expected.map(check=>{
    const result=results.find((r: CheckResult)=>r && r.id===check.id) as CheckResult | undefined;
    if (!result || !["passed","failed","blocked","not_run"].includes(result.result) || typeof result.detail!=="string" || !result.detail.trim() ||
        check.required && result.result!=="passed") throw new Error("必需验收未通过或缺少结果："+check.label);
    let evidenceRunId: string | undefined;
    if (check.kind!=="inspection" && result.result==="passed") {
      // A specifically assigned verifier must produce its own command evidence.
      const eligibleReviewer=!verifier && reviewer.engine==="codex_cli"?reviewer.runId:null;
      const eligibleWorker=!verifier && work.base_sha===review.base_sha?review.work_run:null;
      const commands=db.db.prepare(`SELECT c.event_id,c.command,c.exit_code,c.run_id,t.tree_sha FROM command_evidence c
        LEFT JOIN workflow_command_trees t ON t.event_id=c.event_id WHERE c.run_id IN (?,?,?) ORDER BY c.event_id DESC`)
        .all(eligibleReviewer,eligibleWorker,verifier?.runId ?? null);
      const ev=commands.find(c=>matchesValidationCommand(String(c.command),check.command!));
      const tree=runGit(reviewer.projectRoot,["rev-parse",review.candidate+"^{tree}"]).stdout.trim();
      if (!ev || ev.exit_code!==0 || ev.tree_sha!==tree || result.eventId!==undefined && result.eventId!==ev.event_id)
        throw new Error("验证命令、运行基线或退出状态与验收项不符："+check.label);
      result.eventId=Number(ev.event_id);
      evidenceRunId = String(ev.run_id);
    }
    return {id:check.id,result:result.result,detail:result.detail,
      ...(check.id.startsWith("integrated-") ? {label:check.label,kind:check.kind} : {}),
      ...(evidenceRunId?{eventId:result.eventId,runId:evidenceRunId}:{})};
  });
}
export function reviewCoverage(db: SuperAgentDatabase, review: Assignment, summary: string) {
  const rows=db.db.prepare("SELECT token FROM workflow_evidence WHERE assignment=? ORDER BY page").all(review.id);
  const receipts = new Set(summary.match(/\b[a-f0-9]{24}\b/g) ?? []);
  if (!rows.length || rows.length!==review.evidence_pages || !rows.every(p=>receipts.has(String(p.token))))
    throw new Error("独立审查报告缺少完整 Diff 页回执，请重新审查缺页");
  if (!summary.split(/\r?\n/).some(line=>line.trim()===`APPROVE ${review.candidate}`))
    throw new Error("独立审查尚未批准该候选提交，请按审查意见返工");
}
