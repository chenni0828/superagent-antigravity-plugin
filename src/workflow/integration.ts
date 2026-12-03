import fs from "node:fs";
import type { SuperAgentDatabase } from "../storage/db.js";
import { TicketService } from "../ticket/service.js";
import { retryDeliveryCleanup } from "../ticket/delivery.js";
import { cleanupSavedTicketDelivery, deleteMergedTicketBranch, mainContainsCommit, savedWorkspaceDrift, stageAuditRef } from "../workspace/delivery.js";
import { assertIgnoredFilesReclaimable, canonicalPath, ensureTicketWorktree, planTicketWorktree,
  reclaimOwnedWorktree, runGit, verifyManagedLocation, verifyReportWorktree, withRepositoryLock } from "../workspace/worktree.js";
import type { WorkflowSnapshot } from "./types.js";

interface Integration {
  flow:string; base_sha:string;tip_sha:string;worktree_path:string;branch:string;
  state:"active"|"merged"|"discarded";main_sha:string|null;cleanup_error:string|null;needs_main:string|null;accept_quote:string|null;accept_version:number|null;
}
const slug = (id:string) => "F-"+id.slice(0,8);
export function integrationRow(db:SuperAgentDatabase,id:string) {
  return db.db.prepare("SELECT * FROM workflow_integrations WHERE flow=?").get(id) as unknown as Integration|undefined;
}
export function integrationView(db:SuperAgentDatabase,id:string):WorkflowSnapshot["integration"] {
  const r=integrationRow(db,id);
  return r ? {worktreePath:r.worktree_path,baseSha:r.base_sha,tipSha:r.tip_sha,state:r.state,mainSha:r.main_sha,cleanupError:r.cleanup_error} : null;
}
export function workflowIntegrationTip(db:SuperAgentDatabase,id:string,repo:string):string {
  const bound=db.db.prepare("SELECT workspace FROM workflows WHERE id=?").get(id);
  if (!bound || canonicalPath(String(bound.workspace))!==canonicalPath(repo)) throw new Error("集成区与流程仓库不符。");
  const r=db.withTransaction(()=>{
    const prior=integrationRow(db,id);
    if (prior) return prior;
    const base=runGit(repo,["rev-parse","--verify","refs/heads/main^{commit}"]).stdout.trim();
    const plan=planTicketWorktree(repo,slug(id),false);
    db.db.prepare("INSERT INTO workflow_integrations(flow,base_sha,tip_sha,worktree_path,branch) VALUES(?,?,?,?,?)")
      .run(id,base,base,plan.worktreePath,plan.branchName);
    return integrationRow(db,id)!;
  });
  return withRepositoryLock(repo,"integration",()=>{
    const current=integrationRow(db,id)!;
    if(current.state!=="active") throw new Error("隔离交付已结束。");
    if (!fs.existsSync(r.worktree_path)) {
      if(current.tip_sha!==current.base_sha) throw new Error("集成工作副本缺失，请核查登记后恢复。");
      ensureTicketWorktree(repo,slug(id),r.worktree_path,r.branch,current.base_sha,false);
    }
    const actual=runGit(repo,["rev-parse","--verify","refs/heads/"+r.branch]).stdout.trim();
    if(actual!==current.tip_sha && db.db.prepare("SELECT 1 FROM workflow_assignments WHERE flow=? AND purpose='work' AND candidate=? AND note IS NOT NULL AND released=0 AND retired=0").get(id,actual))
      throw new Error("上次隔离集成已写入 Git，交付回执尚未落库。请用原计划版本重试该项 release。");
    verifyReportWorktree(repo,slug(id),r.worktree_path,r.branch,current.tip_sha);
    return current.tip_sha;
  });
}

export function integrateStage(db:SuperAgentDatabase,id:string,repo:string,base:string,candidate:string,driftStage:boolean) {
  const r=integrationRow(db,id);
  if (!r || r.state!=="active") throw new Error("缺少活动的隔离集成工作副本。");
  if (r.tip_sha!==base && r.tip_sha!==candidate) throw new Error("集成基线已变化，请基于最新隔离候选重新验证和审查。");
  if (driftStage && (!r.needs_main || runGit(repo,["merge-base","--is-ancestor",r.needs_main,candidate],{allowFailure:true}).exitCode)) {
    throw new Error("整体验证候选尚未包含指定的最新 main 提交。");
  }
  if (runGit(repo,["merge-base","--is-ancestor",base,candidate],{allowFailure:true}).exitCode)
    throw new Error("候选无法从审核基线快进。");
  const tip=runGit(repo,["rev-parse","--verify","refs/heads/"+r.branch]).stdout.trim();
  if (tip!==base && tip!==candidate) throw new Error("集成分支顶端已改变，请重新审查。");
  verifyReportWorktree(repo,slug(id),r.worktree_path,r.branch,tip);
  if (savedWorkspaceDrift(repo,r.worktree_path,r.branch,r.branch,tip)) throw new Error("集成工作副本有本地改动，请在原对话核对。");
  if (tip!==candidate) runGit(r.worktree_path,["merge","--ff-only","--no-autostash","--no-overwrite-ignore","--no-edit",candidate]);
  db.db.prepare("UPDATE workflow_integrations SET tip_sha=?,needs_main=CASE WHEN ? THEN NULL ELSE needs_main END WHERE flow=?")
    .run(candidate,Number(driftStage),id);
}

export function cleanupFinalIntegration(db:SuperAgentDatabase,id:string,repo:string) {
  const r=integrationRow(db,id);
  const owner=db.db.prepare("SELECT workspace,state FROM workflows WHERE id=?").get(id);
  if (!owner || owner.state!=="completed" || r?.state==="active") return;
  if(canonicalPath(String(owner.workspace))!==canonicalPath(repo))
    throw new Error("回收仓库与流程不符。");
  const tickets=new TicketService(db);
  const reports=db.db.prepare(`SELECT t.id FROM tickets t JOIN workflow_assignments a ON a.id=t.dispatch_id
    WHERE a.flow=? AND t.deliverable_kind='report' AND t.engine!='gemini_subagent' AND t.worktree_cleaned=0`).all(id);
  const pending:string[]=[];
  for (const row of reports) {
    const t=retryDeliveryCleanup({storage:db,tickets},String(row.id));
    if (t.cleanupError) pending.push(t.id+" · "+t.cleanupError);
  }
  if(r) return withRepositoryLock(repo,"integration",()=>cleanClosedFlow(db,id,repo,r,pending));
}

function cleanClosedFlow(db:SuperAgentDatabase,id:string,repo:string,r:Integration,pending:string[]) {
  const tickets=new TicketService(db);
  const rows=db.db.prepare(`SELECT t.id,a.candidate FROM tickets t JOIN workflow_assignments a ON a.id=t.dispatch_id AND a.item=t.dispatch_item
    WHERE a.flow=? AND t.deliverable_kind='changes'`).all(id);
  for(const row of rows) {
    const t=tickets.getTicketOrThrow(String(row.id));
    try {
      if(!t.deliveredCommitSha) {
        if(t.engine!=="codex_cli" || t.worktreeCleaned || !t.worktreePath || !t.branchName) continue;
        const sha=typeof row.candidate==="string"?row.candidate:t.baseCommitSha;
        // A rejected or interrupted candidate can have local edits. Only reclaim a
        // verified, clean registered checkout; retain unpublished material for inspection.
        if(runGit(repo,["cat-file","-e",sha+"^{commit}"],{allowFailure:true}).exitCode) throw new Error("未交付副本缺少可核验的提交。");
        runGit(repo,["update-ref",stageAuditRef(sha),sha]);
        cleanupSavedTicketDelivery({...t,deliveredBranch:t.branchName,deliveredCommitSha:sha},stageAuditRef(sha),
          r.state==="merged" && !mainContainsCommit(repo,sha));
        tickets.archive(t.id);
        db.db.prepare("UPDATE tickets SET worktree_cleaned=1,cleanup_error=NULL WHERE id=?").run(t.id);
        continue;
      }
      if (!t.worktreeCleaned && t.engine==="codex_cli") {
        const result=retryDeliveryCleanup({storage:db,tickets},t.id);
        if(result.cleanupError) throw new Error(result.cleanupError);
      }
      const branch=t.deliveredBranch,sha=t.deliveredCommitSha!;
      if (!branch || !(branch==="superagent/"+t.id || branch.replace(/-[a-f0-9]{4,8}$/,"")==="superagent/"+t.id) ||
          runGit(repo,["show-ref","--verify","--quiet","refs/heads/"+branch],{allowFailure:true}).exitCode===1) continue;
      const anchor = r.state==="merged" ? "refs/heads/main" : stageAuditRef(sha);
      deleteMergedTicketBranch(repo,branch,sha,anchor);
    } catch(error){pending.push(t.id+" · "+(error as Error).message);}
  }
  try {
    verifyManagedLocation(repo,slug(id),r.worktree_path,r.branch);
    if (fs.existsSync(r.worktree_path)) {
      verifyReportWorktree(repo,slug(id),r.worktree_path,r.branch,r.tip_sha);
      if (savedWorkspaceDrift(repo,r.worktree_path,r.branch,r.branch,r.tip_sha)) throw new Error("集成工作副本含有未保存改动。");
      assertIgnoredFilesReclaimable(r.worktree_path);
    }
    reclaimOwnedWorktree(repo,slug(id),r.worktree_path,r.branch,r.tip_sha);
    const tip=runGit(repo,["rev-parse","--verify","--quiet","refs/heads/"+r.branch],{allowFailure:true});
    if(tip.exitCode===0) {
      if(tip.stdout.trim()!==r.tip_sha) throw new Error("集成分支顶端已变化。");
      deleteMergedTicketBranch(repo,r.branch,r.tip_sha,r.state==="merged"?"refs/heads/main":stageAuditRef(r.tip_sha));
    }
  } catch(error){pending.push((error as Error).message);}
  db.db.prepare("UPDATE workflow_integrations SET cleanup_error=? WHERE flow=?").run(pending.length?pending.join("\n"):null,id);
}
