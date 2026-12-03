import { randomUUID } from "node:crypto";
import type { HostOrigin } from "../orchestrator-guard/provenance.js";
import type { SuperAgentDatabase } from "../storage/db.js";
import { runGit } from "../workspace/worktree.js";
import { mergeReviewedCommitIntoMain, mainContainsCommit, savedWorkspaceDrift, stageAuditRef } from "../workspace/delivery.js";
import { cleanupFinalIntegration, integrationRow, integrationView } from "./integration.js";
import type { PlanItem, WorkflowItem, WorkflowMode, WorkflowSnapshot, WorkflowStatus } from "./types.js";

type StoredItem = PlanItem & {revision: number};
interface FlowRow {
  id: string; conversation: string; workspace: string; goal: string; mode: WorkflowMode; state: WorkflowStatus;
  version: number; question: string | null; last_input: string | null; items: string; replan_after:number;
}
export interface Assignment {
  id: string; flow: string; item: string; revision: number; purpose: "work" | "review" | "verify" | "guidance" | "checkpoint"; profile: string;
  base_sha: string; work_run: string | null; candidate: string | null; snapshot: string | null; note: string | null;
  released: number; report_uri: string | null; evidence_pages: number; verification: string | null;
  checks_json: string; ticketId: string | null; runId: string | null; ticketStatus: string | null; executionConfirmed: number | null;
}
const currentAssignments = `SELECT a.*,t.id AS ticketId,t.status AS ticketStatus,t.execution_confirmed AS executionConfirmed,
    (SELECT run_id FROM ticket_runs WHERE ticket_id=t.id ORDER BY started_at DESC,rowid DESC LIMIT 1) AS runId
    FROM workflow_assignments a LEFT JOIN tickets t ON t.dispatch_id=a.id AND t.dispatch_item=a.item
    WHERE a.flow=? AND a.retired=0`;
export function assignment(db: SuperAgentDatabase, flow: string, item: string, revision: number, purpose: Assignment["purpose"]) {
  return db.db.prepare(currentAssignments+" AND a.item=? AND a.revision=? AND a.purpose=?")
    .get(flow,item,revision,purpose) as unknown as Assignment | undefined;
}
export function workflowRow(db: SuperAgentDatabase, id: string) {
  const row = db.db.prepare("SELECT * FROM workflows WHERE id=?").get(id) as unknown as FlowRow | undefined;
  if (!row) throw new Error("找不到指定流程");
  return row;
}
export function readWorkflow(db: SuperAgentDatabase, id: string, eventLimit = -1): WorkflowSnapshot {
  const row = workflowRow(db, id);
  const assignments = db.db.prepare(currentAssignments).all(id) as unknown as Assignment[];
  const current = new Map(assignments.map(a=>[JSON.stringify([a.item,a.revision,a.purpose]),a]));
  const latestAdvice=new Map(db.db.prepare(`SELECT g.assignment,g.report,g.uri,g.run_id,g.decision FROM workflow_advice g
    JOIN workflow_assignments a ON a.id=g.assignment WHERE a.flow=? AND a.retired=0 ORDER BY g.rowid`).all(id).map(g=>[g.assignment,g]));
  const transfers=new Map(db.db.prepare(`SELECT coalesce(h.successor,a.id) AS owner,t.id AS ticketId,r.profile,r.reason,h.successor
    FROM workflow_transfer_requests r JOIN workflow_assignments a ON a.id=r.source JOIN tickets t ON t.dispatch_id=a.id
    LEFT JOIN workflow_handoffs h ON h.source=a.id WHERE a.flow=?`).all(id).map(r=>[r.owner,r]));
  const items = (JSON.parse(row.items) as StoredItem[]).map((item): WorkflowItem => {
    const lookup = (purpose: Assignment["purpose"]) => current.get(JSON.stringify([item.id,item.revision,purpose]));
    const work = lookup("work"), review = lookup("review"), verifier = lookup("verify"), guide = lookup("guidance");
    const adviser = review ?? guide ?? lookup("checkpoint");
    const advice=work && latestAdvice.get(work.id);
    const transfer=work && transfers.get(work.id);
    const pendingAdvice=advice && advice.run_id===work?.runId && ["continue","rework"].includes(String(advice.decision));
    const state = work?.ticketStatus;
    const blocked = (status?: string | null) => ["failed","stopped","needs_input","blocked","out_of_scope"].includes(status || "");
    const status = work?.released ? "delivered" : blocked(verifier?.ticketStatus) || blocked(review?.ticketStatus) ? "blocked" :
      verifier && !review ? (verifier.ticketStatus==="running" && verifier.executionConfirmed ? "verifying" :
        verifier.ticketStatus==="ready" || verifier.ticketStatus==="archived" ? "review" : verifier.ticketId ? "created" : "planned") :
      !verifier && blocked(state) ? "blocked" :
      review || state === "review_required" || state === "ready" || state === "archived" ? "review" :
      state === "running" && work?.executionConfirmed ? "running" : work?.ticketId ? "created" : "planned";
    return {...item,status,
      ...(transfer && (!transfer.successor || !work?.runId) ? {pendingHandoff:{ticketId:String(transfer.ticketId),profileId:String(transfer.profile),reason:String(transfer.reason)}} : {}),
      ...(pendingAdvice ? {pendingGuidance:{runId:work?.runId,decision:advice.decision,reportUri:advice.uri}} : {}),
      ticketId:work?.ticketId ?? null,runId:work?.runId ?? null,candidateSha:review?.candidate ?? verifier?.candidate ?? work?.candidate ?? null,
      reviewTicketId:review?.ticketId ?? null,reviewRunId:review?.runId ?? null, reportUri:work?.report_uri ?? null,
      verifierTicketId:verifier?.ticketId ?? null, verifierRunId:verifier?.runId ?? null, verifierProfile:verifier?.profile ?? null, verifierReportUri:verifier?.report_uri ?? null,
      verification:work?.verification ?? null,baseSha:review?.base_sha ?? verifier?.base_sha ?? work?.base_sha ?? null,owner:review?.profile ?? verifier?.profile ?? work?.profile ?? null,
      checkResults:JSON.parse(work?.checks_json ?? "[]"),
      ...(adviser ? {guidance:{ status:(adviser.released || adviser === review && work?.released) ? "recorded" : adviser.ticketStatus ?? "queued",
        handler:adviser.profile==="@main"?"主对话":adviser.profile, report:adviser.note ?? adviser.verification ?? work?.verification ?? null, reportUri:adviser.report_uri ?? (adviser === review ? work?.report_uri ?? null : null) }} : advice ? {guidance:{status:"recorded",handler:"主对话",report:String(advice.report).slice(0,1600),reportUri:String(advice.uri)}} : {})};
  });
  const events = db.db.prepare(`SELECT id,kind,message,created_at AS createdAt,model FROM workflow_events
    WHERE flow=? ORDER BY id DESC LIMIT ?`).all(id,eventLimit).reverse() as unknown as WorkflowSnapshot["events"];
  return {id,integration:integrationView(db,id),conversationId:row.conversation,workspaceRoot:row.workspace,goal:row.goal,mode:"ordinary",
    status:row.question ? "waiting_user" : row.state,version:row.version,items,events,question:row.question};
}
export function listWorkflows(db: SuperAgentDatabase, originConversation?: string, eventLimit = -1): WorkflowSnapshot[] {
  const ids = originConversation === undefined ? db.db.prepare("SELECT id FROM workflows ORDER BY created_at DESC").all() :
    db.db.prepare("SELECT id FROM workflows WHERE conversation=? ORDER BY created_at DESC").all(originConversation);
  return ids.map(row=>readWorkflow(db,String(row.id),eventLimit));
}
export function logEvent(db: SuperAgentDatabase, id: string, origin: HostOrigin, kind: string, message: string) {
  return Number(db.db.prepare("INSERT INTO workflow_events(flow,kind,message,created_at,model) VALUES(?,?,?,?,?)")
    .run(id,kind,message,new Date().toISOString(),origin.modelName ?? null).lastInsertRowid);
}
export function own(db: SuperAgentDatabase, id: string, origin: HostOrigin, version?: number) {
  const row = workflowRow(db,id);
  if (row.conversation !== origin.conversationId) throw new Error("此操作只能在流程的原对话进行");
  if (version !== undefined && row.version !== version) throw new Error("计划版本已变化，请重新读取流程");
  return row;
}
export function userInput(origin: HostOrigin, quote: string | undefined) {
  if (!quote?.trim() || !origin.lastUserInput?.trim() || quote.trim() !== origin.lastUserInput.trim())
    throw new Error("请引用原对话当前用户的完整回复");
  return quote.trim();
}
export function openWorkflow(db: SuperAgentDatabase, origin: HostOrigin, workspace: string, goal?: string) {
  return db.withTransaction(() => {
    const previous = db.db.prepare(`SELECT id FROM workflows WHERE conversation=? AND state!='completed' AND
      (workspace=? OR workspace='' OR ?='') ORDER BY (workspace=?) DESC,created_at DESC LIMIT 1`).get(origin.conversationId,workspace,workspace,workspace);
    if (previous) {
      const row = workflowRow(db,String(previous.id));
      if (!row.workspace && workspace) db.db.prepare("UPDATE workflows SET workspace=? WHERE id=?").run(workspace,row.id);
      if (!row.goal && goal) db.db.prepare("UPDATE workflows SET goal=? WHERE id=?").run(goal,row.id);
      return readWorkflow(db,row.id);
    }
    const id = randomUUID();
    db.db.prepare("INSERT INTO workflows(id,conversation,workspace,goal,mode,created_at) VALUES(?,?,?,?,?,?)")
      .run(id,origin.conversationId,workspace,goal ?? "","ordinary",new Date().toISOString());
    logEvent(db,id,origin,"open",goal || "进入初始讨论");
    return readWorkflow(db,id);
  });
}
function orderedItems(items: PlanItem[]) {
  const byId = new Map(items.map(i=>[i.id,i]));
  if (byId.size !== items.length) throw new Error("计划项 ID 重复");
  const seen = new Set<string>(), visiting = new Set<string>(), sorted: PlanItem[] = [];
  const visit = (id: string) => {
    if (seen.has(id)) return;
    if (visiting.has(id)) throw new Error("计划项存在循环依赖");
    const item=byId.get(id);
    if (!item) throw new Error("依赖的计划项不存在：" + id);
    visiting.add(id);
    for (const parent of item.dependencies) visit(parent);
    visiting.delete(id); seen.add(id); sorted.push(item);
  };
  for (const item of items) visit(item.id);
  return sorted;
}
export function savePlan(db: SuperAgentDatabase, origin: HostOrigin, id: string, version: number, items: PlanItem[], reason: string, scopeChangeQuote?:string) {
  return db.withTransaction(() => {
    const row = own(db,id,origin,version);
    if (row.question || row.state==="completed" || row.state==="awaiting_acceptance") throw new Error("当前流程不能改写计划");
    if (!row.workspace || !row.goal) throw new Error("请先在原对话绑定仓库和实际目标");
    const ordered = orderedItems(items);
    for (const item of ordered) {
      if (item.checks && (new Set(item.checks.map(c=>c.id)).size!==item.checks.length ||
          item.checks.some(c=>c.kind!=="inspection" && !c.command?.trim()))) throw new Error("每项验证需要唯一 ID，构建、测试、真机验证须登记实际命令");
    }
    const before = new Map((JSON.parse(row.items) as StoredItem[]).map(i=>[i.id,i]));
    const removed = [...before.keys()].filter(old=>!items.some(i=>i.id===old));
    if (removed.length) {
      const quote=userInput(origin,scopeChangeQuote);
      if (!/(?:取消|移除|删除|去掉|撤下|不再|暂缓|不用做|不用再做|drop|remove|cancel|defer)/iu.test(quote) &&
          !db.db.prepare("SELECT 1 FROM workflow_events WHERE flow=? AND kind='answer' AND message=? ORDER BY id DESC LIMIT 1").get(id,quote))
        throw new Error("移除已登记计划项需在原对话核对范围：" + removed.join("、"));
    }
    const changed = new Set<string>();
    for (const item of ordered) {
      const old = before.get(item.id);
      if (!old || old.title!==item.title || old.stageId!==item.stageId || old.role!==item.role || old.acceptance!==item.acceptance ||
          old.domain!==item.domain || old.preferredProfileId!==item.preferredProfileId ||
          JSON.stringify(old.dependencies)!==JSON.stringify(item.dependencies) ||
          JSON.stringify(old.requiredCapabilities ?? [])!==JSON.stringify(item.requiredCapabilities ?? []) ||
          JSON.stringify(old.checks ?? [])!==JSON.stringify(item.checks ?? []) ||
          item.dependencies.some(dep=>changed.has(dep))) changed.add(item.id);
    }
    if (row.state==="planning" && db.db.prepare("SELECT kind FROM workflow_events WHERE flow=? ORDER BY id DESC LIMIT 1").get(id)?.kind==="revise" &&
        !ordered.some(item=>changed.has(item.id))) throw new Error("根据终验反馈登记修订计划项后再提交。");
    for (const old of before.values()) {
      if (items.some(i=>i.id===old.id) && !changed.has(old.id)) continue;
      const assigned=assignment(db,id,old.id,old.revision,"work");
      const others = [assignment(db,id,old.id,old.revision,"review"), assignment(db,id,old.id,old.revision,"verify"),
        assignment(db,id,old.id,old.revision,"guidance"),assignment(db,id,old.id,old.revision,"checkpoint")];
      if (assigned?.released || assigned?.note || [assigned,...others].some(a=>a && (!a.ticketId || a.ticketStatus==="running")))
        throw new Error("正在创建、执行或已交付的项目必须保留；停止活跃工单或另增修订项：" + old.id);
      db.db.prepare("UPDATE workflow_assignments SET retired=1 WHERE flow=? AND item=? AND revision=?").run(id,old.id,old.revision);
    }
    const next = ordered.map(item=>({...item,revision:changed.has(item.id) ? version+1 : before.get(item.id)!.revision}));
    const json = JSON.stringify(next);
    db.db.prepare("INSERT INTO workflow_versions VALUES(?,?,?,?)").run(id,version+1,json,reason);
    db.db.prepare("UPDATE workflows SET version=?,items=?,state=? WHERE id=?").run(version+1,json,"active",id);
    logEvent(db,id,origin,"plan",`计划 v${version+1} · ${reason}`);
    return readWorkflow(db,id);
  });
}
export function decidePlan(db: SuperAgentDatabase, origin: HostOrigin, id: string, version: number, approve: boolean, note: string) {
  return db.withTransaction(() => {
    const row = own(db,id,origin,version), flow=readWorkflow(db,id);
    if ((row.state!=="planning" && !(row.state==="active" && !approve)) || row.question || !flow.items.length) throw new Error("当前没有待审核计划");
    if (approve && row.replan_after && !db.db.prepare(`SELECT 1 FROM workflow_assignments WHERE flow=? AND released=1 AND retired=0
      AND release_event>? AND item IN (SELECT json_extract(value,'$.id') FROM json_each(?) WHERE json_extract(value,'$.role')='plan')`)
        .get(id,row.replan_after,row.items)) throw new Error("上次技术计划已退回，请先提交修订后的计划报告");
    const event=logEvent(db,id,origin,approve?"plan_approved":"plan_revision",note);
    db.db.prepare("UPDATE workflows SET state=?,replan_after=? WHERE id=?").run(approve?"active":"planning",approve?0:event,id);
    if (!approve) {
      for (const item of flow.items.filter(i=>i.role==="plan"&&i.status==="delivered")) {
        if (flow.items.some(i=>i.role==="implement" && i.status==="delivered"&&i.dependencies.includes(item.id))) continue;
        db.db.prepare("UPDATE workflow_assignments SET retired=1,note=? WHERE flow=? AND item=? AND revision=? AND retired=0").run(note,id,item.id,item.revision);
      }
    }
    if (approve) reconcileAcceptance(db,origin,id);
    return readWorkflow(db,id);
  });
}
export function reconcileAcceptance(db: SuperAgentDatabase, origin: HostOrigin, id: string) {
  const flow=readWorkflow(db,id);
  if (flow.status!=="active" || !flow.items.length || flow.items.some(i=>i.status!=="delivered")) return;
  db.db.prepare("UPDATE workflows SET state='awaiting_acceptance',last_input=? WHERE id=?").run(origin.lastUserInput?.trim() ?? null,id);
  logEvent(db,id,origin,"awaiting_acceptance","全部计划项已交付，等待用户在原对话验收隔离成果");
}
export function conversationAction(db: SuperAgentDatabase, origin: HostOrigin, id: string, version: number,
    action:"question"|"answer"|"accept"|"revise"|"discard", value:string) {
  if (action==="accept") return acceptWorkflow(db,origin,id,version,value);
  const result=db.withTransaction(() => {
    const row = own(db,id,origin,version);
    if (action==="question") {
      if (row.question===value) return readWorkflow(db,id);
      if (row.question || row.state==="completed" || row.state==="awaiting_acceptance") throw new Error("当前不能添加待决事项");
      db.db.prepare("UPDATE workflows SET question=?,last_input=? WHERE id=?").run(value,origin.lastUserInput?.trim() ?? null,id);
    } else {
      const answer = userInput(origin,value);
      if (action==="discard") {
        if (!/^(?:(?:确认|请|直接|我(?:要|决定)?)?\s*(?:放弃|丢弃|废弃)(?:本次|此次|当前|这个|这次|本轮)?(?:流程|改动|变更|交付|成果|隔离成果)?|discard(?: this (?:workflow|delivery))?)[。！!\s]*$/iu.test(answer))
          throw new Error("请在原对话明确选择丢弃本次隔离成果。");
        if(row.state==="completed" && row.last_input===answer) return readWorkflow(db,id);
      }
      if (row.last_input===answer) throw new Error("请等候用户在原对话针对本次问题回复");
      if (action==="discard") {
        if (row.state==="completed") throw new Error("该流程已结案。");
        if (db.db.prepare(`SELECT 1 FROM tickets t JOIN workflow_assignments a ON a.id=t.dispatch_id
          WHERE a.flow=? AND t.status='running' LIMIT 1`).get(id)) throw new Error("先由主对话停止尚在运行的工单，再丢弃隔离成果。");
        db.db.prepare("DELETE FROM workflow_main_slots WHERE assignment IN (SELECT id FROM workflow_assignments WHERE flow=?)").run(id);
      } else if (action==="answer" ? !row.question : row.state!=="awaiting_acceptance" || !!row.question) throw new Error("当前没有对应的待决事项");
      const integrated=integrationRow(db,id);
      if (integrated?.accept_quote && integrated.base_sha!==integrated.tip_sha && mainContainsCommit(row.workspace,integrated.tip_sha))
        throw new Error("已获准的交付已进入 main，请先恢复该次验收回执。");
      if (action==="discard" && integrated) {
        runGit(row.workspace,["update-ref",stageAuditRef(integrated.tip_sha),integrated.tip_sha]);
        db.db.prepare("UPDATE workflow_integrations SET state='discarded',accept_quote=NULL,accept_version=NULL WHERE flow=?").run(id);
      }
      if (action==="revise" && integrated) db.db.prepare("UPDATE workflow_integrations SET accept_quote=NULL,accept_version=NULL WHERE flow=?").run(id);
      db.db.prepare("UPDATE workflows SET question=NULL,state=?,last_input=? WHERE id=?")
        .run(action==="answer"?row.state:action==="discard"?"completed":"planning",answer,id);
    }
    logEvent(db,id,origin,action,value);
    return readWorkflow(db,id);
  });
  if(action==="discard"){cleanupFinalIntegration(db,id,result.workspaceRoot);return readWorkflow(db,id);}
  return result;
}

function verifyAcceptedHistory(db: SuperAgentDatabase, flow: FlowRow, tip:string) {
  const code = (JSON.parse(flow.items) as StoredItem[]).filter(item => item.role === "implement");
  if (!code.length) return;

  for (const item of code) {
    const delivered = assignment(db, flow.id, item.id, item.revision, "work");
    if (!delivered?.released || !delivered.candidate) {
      throw new Error(`计划项 ${item.id} 缺少已交付提交的记录，流程仍待终验。`);
    }
    const reachable = runGit(flow.workspace, ["merge-base", "--is-ancestor", delivered.candidate, tip], { allowFailure: true });
    if (reachable.exitCode !== 0) {
      throw new Error(`集成候选 ${tip} 未包含 ${item.id} 的已审交付 ${delivered.candidate}。`);
    }
  }
}

function acceptWorkflow(db:SuperAgentDatabase,origin:HostOrigin,id:string,version:number,value:string) {
  const quote=userInput(origin,value);
  if (!explicitAcceptance(quote)) throw new Error("需要用户明确表示验收通过或同意合并。");
  const ready=db.withTransaction(()=>{
    const row=own(db,id,origin,version), r=integrationRow(db,id);
    if(row.state==="completed" && row.last_input===quote && r?.state!=="discarded") return false;
    if(row.state!=="awaiting_acceptance" || row.question || row.last_input===quote) throw new Error("当前没有对应的待验收成果或新用户确认。");
    if(!r) {
      if((JSON.parse(row.items) as StoredItem[]).some(i=>i.role==="implement")) throw new Error("缺少隔离交付凭证。");
      return true;
    }
    if(r.state!=="active" || r.needs_main) throw new Error("候选尚未完成整体验证。");
    verifyAcceptedHistory(db,row,r.tip_sha);
    const main=runGit(row.workspace,["rev-parse","--verify","refs/heads/main"]).stdout.trim();
    const replay=r.accept_version===version && r.accept_quote===quote && mainContainsCommit(row.workspace,r.tip_sha);
    if(!replay && main!==r.base_sha) {
      // Reopen as an ordinary, auditable implementation item. Its candidate must
      // include both the previous integrated result and this exact new main.
      const items=JSON.parse(row.items) as StoredItem[];
      const next=version+1;
      const code=items.filter(i=>i.role==="implement");
      const checks=code.filter(i=>i.stageId!=="__integration").flatMap((i,n)=>(i.checks??[]).map((c,j)=>({...c,id:"c"+n+"_"+j})));
      items.push({id:"integration-"+next,stageId:"__integration",title:"整合最新 main 并重新验证",role:"implement",revision:next,
        acceptance:"在隔离实施副本合入本地 main 的准确提交 "+main+"，保留已有阶段成果，重新验证完整交付并独立审查。",
        dependencies:code.map(i=>i.id),...(checks.length?{checks}:{})});
      db.db.prepare("INSERT INTO workflow_versions VALUES(?,?,?,?)").run(id,next,JSON.stringify(items),"本地 main 已前进，追加整体验证");
      db.db.prepare("UPDATE workflows SET version=?,items=?,state='active',last_input=? WHERE id=?").run(next,JSON.stringify(items),quote,id);
      db.db.prepare("UPDATE workflow_integrations SET base_sha=?,needs_main=?,accept_quote=NULL,accept_version=NULL WHERE flow=?").run(main,main,id);
      logEvent(db,id,origin,"integration_stale","main 已前进至 "+main+"，已追加隔离整合并重新验证的计划项，等待重新验收。");
      return false;
    }
    if(savedWorkspaceDrift(row.workspace,r.worktree_path,r.branch,r.branch,r.tip_sha)) throw new Error("集成副本已变化，需要重新审核。");
    db.db.prepare("UPDATE workflow_integrations SET accept_quote=?,accept_version=? WHERE flow=?").run(quote,version,id);
    return true;
  });
  if(ready)db.withTransaction(()=>{
    const row=own(db,id,origin,version),r=integrationRow(db,id);
    if(row.state!=="awaiting_acceptance" || row.question || (r && (r.accept_quote!==quote || r.accept_version!==version))) throw new Error("验收状态已变化。");
    if(r) {
      const merged=mergeReviewedCommitIntoMain(row.workspace,r.base_sha,r.tip_sha,id);
      if(merged.status==="conflict")throw new Error(merged.reason);
      db.db.prepare("UPDATE workflow_integrations SET state='merged',main_sha=? WHERE flow=?").run(r.tip_sha,id);
      db.db.prepare(`UPDATE tickets SET applied_commit_sha=delivered_commit_sha,merge_base_sha=?,merge_result_sha=?
        WHERE dispatch_id IN (SELECT id FROM workflow_assignments WHERE flow=? AND purpose='work' AND released=1 AND retired=0)
        AND delivered_commit_sha IS NOT NULL`).run(r.base_sha,r.tip_sha,id);
    }
    db.db.prepare("UPDATE workflows SET state='completed',last_input=? WHERE id=?").run(quote,id);
    logEvent(db,id,origin,"accept",r ? quote+" · main "+r.tip_sha : quote);
  });
  const flow=readWorkflow(db,id);
  if(flow.status==="completed"){cleanupFinalIntegration(db,id,flow.workspaceRoot);return readWorkflow(db,id);}
  return flow;
}

// Freeform feedback may contain both an approval example and a request to keep working.
// Only short affirmative answers or an explicit terminal instruction close a workflow.
function explicitAcceptance(answer: string) {
  if (/[?？]|(?:暂缓|暂不|不同意|不通过|别结案|不要|勿|先别|尚未|还没|未验收|如果|假如|能否|是否|等到|再决定|之后|but\b|not\b|don't|do not)/iu.test(answer)) return false;
  return /^(?:好(?:的)?|可以|确认|通过|没问题|同意|(?:同意|确认)(?:合并|合入)(?:到|至)?(?:本地)?\s*(?:main)?|ok(?:ay)?|yes|approved|accepted)[。.!！\s]*$/iu.test(answer) ||
    /^(?:我?确认(?:验收(?:通过)?|结案)|验收(?:已)?通过|我?同意(?:验收|结案)|可以结案|已验收|accept(?:ed)? (?:the |this )?(?:delivery|workflow)|close the (?:workflow|task))[。.!！\s]*$/iu.test(answer);
}
