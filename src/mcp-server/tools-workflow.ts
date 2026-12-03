import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { takeHostOrigin } from "../orchestrator-guard/provenance.js";
import { assertGitRepoWithBaseCommit, canonicalPath } from "../workspace/worktree.js";
import { assignment, conversationAction, decidePlan, listWorkflows, openWorkflow, own, readWorkflow, savePlan } from "../workflow/store.js";
import { handoffItem, stageGuidance, dispatchItem, dispatchVerifier, guideItem, releaseItem } from "../workflow/execution.js";
import { capabilityNames } from "../worker-codex/capabilities.js";
import type { SuperAgentAppContext } from "./context.js";
import type { WorkflowSnapshot } from "../workflow/types.js";

const short = z.string().trim().min(1).max(512);
const id = z.string().regex(/^[\p{L}\p{N}_.-]{1,80}$/u);
const note = z.string().trim().min(1).max(16_000);
const revision = {flowId:z.string().uuid(),version:z.number().int().min(0)};
const selection = {...revision,itemId:id};
const planItem=z.object({id,stageId:id,title:short,role:z.enum(["explore","plan","implement"]),acceptance:note,
  domain:z.enum(["frontend","backend","search","general"]).optional(),
  preferredProfileId:short.optional().describe("用户在原对话指定本项执行者时记录配置 ID"),
  dependencies:z.array(id).max(200),requiredCapabilities:z.array(id).max(32).optional(),
  checks:z.array(z.object({id,label:short,kind:z.enum(["inspection","build","test","device"]),required:z.boolean(),command:short.optional(),requiredCapabilities:z.array(z.enum(capabilityNames)).optional()}))
    .min(1).max(64).optional().describe("各验收项，构建/测试/真机项填写对应实际命令特征；后续人工项标记 required=false")});
const out = (value: unknown) => ({content:[{type:"text" as const,text:JSON.stringify(value, (key, entry: unknown) =>
  key === "events" && Array.isArray(entry) ? (entry as WorkflowSnapshot["events"]).slice(-40) : entry)}]});

export function registerWorkflowTools(server: McpServer, ctx: SuperAgentAppContext) {
  const db=ctx.storage;
  const host=(op:string,args:Record<string,unknown>)=>{
    const origin=takeHostOrigin(db,"superagent_workflow_"+op,args);
    if (!origin) throw new Error("缺少当前 Antigravity 宿主 Hook 来源，请在原对话重试");
    return origin;
  };
  server.registerTool("superagent_workflow_open",{description:"由 /superagent 绑定当前原对话和仓库。所有任务使用统一工作流程。",inputSchema:{
    workspaceRoot:z.string().min(1).optional(),goal:note.optional(),hostModels:z.array(z.string().trim().min(1).max(256)).min(1).max(256).optional().describe("宿主 invoke_subagent 的 Model 参数当前明确公布的可选值")}},async args=>{
    const origin=host("open",args);
    const repo=args.workspaceRoot ? assertGitRepoWithBaseCommit(args.workspaceRoot).repoRoot : "";
    if (repo && origin.workspacePaths?.length && !origin.workspacePaths.some(p=>{
      const rel=path.relative(canonicalPath(p.startsWith("file:")?fileURLToPath(p):p),canonicalPath(repo));
      return !path.isAbsolute(rel) && rel!==".." && !rel.startsWith(".."+path.sep);
    }))
      throw new Error("请选择当前宿主对话的工作区");
    const flow = openWorkflow(db,origin,repo,args.goal);
    if (args.hostModels) ctx.registry.setHostModels(args.hostModels);
    return out(flow);
  });
  server.registerTool("superagent_workflow_state",{description:"读取当前原对话的流程、版本、实际建单与执行回执、待决事项及交付证据。指定 planVersion 可查看历史清单。",inputSchema:{flowId:z.string().uuid().optional(),planVersion:z.number().int().positive().optional()}},async args=>{
    const origin=host("state",args);
    if (!args.flowId) return out(listWorkflows(db,origin.conversationId,20));
    own(db,args.flowId,origin);
    if (args.planVersion) {
      const version=db.db.prepare("SELECT version,items,reason FROM workflow_versions WHERE flow=? AND version=?").get(args.flowId,args.planVersion);
      if (!version) throw new Error("没有指定的计划版本");
      return out({...version,items:JSON.parse(String(version.items))});
    }
    return out(readWorkflow(db,args.flowId,40));
  });
  server.registerTool("superagent_workflow_plan",{description:"登记或修订完整计划清单。使用稳定项 ID、前置依赖和可验证验收条件。主对话按需并行探索，自行汇总并制定实施方案。",inputSchema:{
    ...revision,items:z.array(planItem).min(1).max(200),reason:note,scopeChangeQuote:note.optional()}},async args=>
    out(savePlan(db,host("plan",args),args.flowId,args.version,args.items,args.reason,args.scopeChangeQuote)));
  server.registerTool("superagent_workflow_decide_plan",{description:"主对话对照原始需求审技术计划，放行或给出返工意见。",inputSchema:{
    ...revision,decision:z.enum(["approve","revise"]),note}},async args=>
    out(decidePlan(db,host("decide_plan",args),args.flowId,args.version,args.decision==="approve",args.note)));
  for (const op of ["dispatch","review"] as const) {
    server.registerTool("superagent_workflow_"+op,{description:op==="dispatch"?"主对话将该计划项派给选定执行者，返回真实工单/轮次；宿主子代理需按 nativeDispatch 完成调用。":"默认由主对话领取审查证据，也可按配置指派独立只读审查者，对冻结候选的全部 Diff 页和验证证据出具报告。缺页或失败时传 replaceReviewTicketId 只重派独立审查。",inputSchema:{
      ...selection,selectionReason:short.optional().describe("主对话选择该执行者的理由"),profileId:short.optional(),replaceReviewTicketId:op==="review"?short.optional():z.never().optional()}},async args=>
      out(await dispatchItem(ctx,host(op,args),args.flowId,args.version,args.itemId,args.profileId,op==="review",args.replaceReviewTicketId,args.selectionReason)));
  }
  server.registerTool("superagent_workflow_guidance",{description:"为本轮阶段报告或阻塞派发独立指导；指导轮结束后用 record 发布到原对话。实施就绪走冻结候选审查。",
    inputSchema:{...selection,action:z.enum(["dispatch","record"]),profileId:short.optional(),replaceGuidanceTicketId:short.optional(),checkpoint:z.boolean().optional().describe("运行中进度指导，dispatch 与 record 使用同一标志")}},async args=>
    out(await guideItem(ctx,host("guidance",args),args.flowId,args.version,args.itemId,args.action,args.profileId,args.replaceGuidanceTicketId,args.checkpoint)));
  server.registerTool("superagent_workflow_handoff",{description:"停止原实施轮次，冻结隔离成果，将同一计划项交给指定执行者。",inputSchema:{
    ...selection,ticketId:short,profileId:short,reason:note}},async args=>
    out(await handoffItem(ctx,host("handoff",args),args.flowId,args.version,args.itemId,args.ticketId,args.profileId,args.reason)));
  server.registerTool("superagent_workflow_stage_guidance",{description:"主对话按运行回执记录完整指导。continue/rework 将指导送回同一 Codex 工单，verify 允许补验，accept 进入放行审核。",inputSchema:{
    ...selection,runId:short,decision:z.enum(["continue","rework","verify","accept"]),report:note}},async args=>
    out(stageGuidance(ctx,host("stage_guidance",args),args.flowId,args.version,args.itemId,args.runId,args.decision,args.report)));
  server.registerTool("superagent_workflow_verify",{description:"主对话为已产出代码或因验证受阻的实施项指派独立验证者。在冻结候选的隔离副本运行已登记的构建/测试/真机验证，验证报告随独立审查交付。先探测所选执行者的 cache 及所需工具链。",inputSchema:{
    ...selection,profileId:short,requiredCapabilities:z.array(z.enum(capabilityNames)).optional(),replaceTicketId:short.optional(),
  }},async args=>out(await dispatchVerifier(ctx,host("verify",args),args.flowId,args.version,args.itemId,args.profileId,args.requiredCapabilities ?? [],args.replaceTicketId)));
  server.registerTool("superagent_workflow_release",{description:"主对话决定返工或放行本项。报告写入原对话 Artifact；已审核代码汇入专属隔离集成副本供用户终验。",inputSchema:{
    ...selection,decision:z.enum(["approve","rework"]),reviewReport:z.string().optional(),note}},async args=>
    out(releaseItem(ctx,host("release",args),args.flowId,args.version,args.itemId,args.decision==="approve",args.note,args.reviewReport)));
  server.registerTool("superagent_workflow_question",{description:"登记需要用户决策的一个具体问题；在本原对话提问。",inputSchema:{...revision,question:note}},async args=>
    out(conversationAction(db,host("question",args),args.flowId,args.version,"question",args.question)));
  server.registerTool("superagent_workflow_answer",{description:"记录原对话用户刚回复的原文，恢复计划。",inputSchema:{...revision,userQuote:note}},async args=>
    out(conversationAction(db,host("answer",args),args.flowId,args.version,"answer",args.userQuote)));
  server.registerTool("superagent_workflow_accept",{description:"在原对话引用用户的最新明确选择。accept 将已验收的整个隔离候选合入本地 main；revise 保留成果并重开；discard 明确放弃并清理隔离交付。",inputSchema:{
    ...revision,decision:z.enum(["accept","revise","discard"]),userQuote:note}},async args=>
    out(conversationAction(db,host("accept",args),args.flowId,args.version,args.decision,args.userQuote)));
  server.registerTool("superagent_workflow_read_evidence",{description:"读取指定项目在当前冻结候选的独立审查证据页，页号从 1 开始。",inputSchema:{
    flowId:z.string().uuid(),itemId:id,page:z.number().int().positive()}},async args=>{
    const origin=host("read_evidence",args),flow=readWorkflow(db,args.flowId);
    const item=flow.items.find(i=>i.id===args.itemId);
    const review=item&&assignment(db,flow.id,item.id,item.revision,"review");
    if (!review || flow.conversationId!==origin.conversationId && (!review.runId ||
        ctx.tickets.getRun(review.runId)?.subagentConversationId!==origin.conversationId)) throw new Error("此会话不能读取该审查");
    const page=db.db.prepare("SELECT page,body,token FROM workflow_evidence WHERE assignment=? AND page=?").get(review.id,args.page);
    if (!page) throw new Error("此候选不存在该页");
    return out({...page,candidateSha:review.candidate,totalPages:review.evidence_pages});
  });
}
