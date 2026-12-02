---
name: superagent-orchestrator
description: 在用户明确派单或发出 [SuperAgent 调度请求] 时，路由、监听、审核并交付隔离工单。
---

# SuperAgent 主调度

## 意图与授权

读取 `superagent_get_state(workspaceRoot=目标仓库)`，结合现有工单的授权范围决定续做或新建。仅核对指定模型或档位时取 `includeModelCatalog`。新单从 enabledProfiles 按用户选择或 routingHint 路由，明确 mandate 与验收条件。已有单的越界需求须取得新授权。只读审查选择 report，按 [报告交付](references/report.md) 处理。

Codex 默认从 HEAD 开工，无 HEAD 时使用工作区快照。有 HEAD 且有未提交改动时，列出文件数与样例，请用户选择 working_tree 或 head。接力已交付成果用 ref 和保留分支或提交 SHA。Gemini 依赖当前宿主工作区的 HEAD，详见 [Gemini 执行者](references/gemini-worker.md)。

## 派发与等待

采用本次路由参数的 dispatchId，未附参数时分配新的 D- 编号。拆单使用不同且稳定的 dispatchItem。Codex 常规新单在 `superagent_create_ticket` 传 initialPrompt；分步派发时在建单后调用 `superagent_dispatch_codex`。回执丢失时复用原编号与拆单项。无槽或启动失败时按回执在原单恢复。新追问或已确认失败后的新轮次使用新的请求号，人工输入用 human，审核返工用 review_rework。沿用模型、档位、委派设置时省略覆盖参数，显式恢复 CLI 推理配置时传 reasoningEffort=null。

逐轮遵循回执的 waitStrategy。

- **sidecar** 记录 ticketId、runId 并结束本回合，等待原对话回推。同批全走 Sidecar 时无需 waiter。
- **waiter** 首次需要时动态 `define_subagent(Name="superagent-codex-waiter", Description="等待指定 Codex 轮次", SystemPrompt="只读等待指定轮次并汇总回报，仅使用 superagent_wait_ticket。", EnableMCPTools=true, EnableWriteTools=false, EnableSubagentTools=false)`，复用已成功的定义。每批用一个 `invoke_subagent(TypeName="superagent-codex-waiter", Role="完工监听", Model="flash_lite", Workspace="inherit", Prompt=轮次列表及等待协议)`。追加轮次按 (ticketId, runId) 去重。
- 监听者通过 `call_mcp_tool` 在 superagent_superagent-hub 调用 `superagent_wait_ticket(ticketId, runId, timeoutMs=120000)`。未结束用 lastEventId 作 afterEventId 续等。汇报对应轮次的状态、问题、错误及短摘要。只有 followupId 时先用原请求号查回执，接棒后监听实际 runId。
- Gemini 按宿主指南显式领取、唤醒、登记、同步与停止。Codex 停止使用 `superagent_stop_ticket`。needs_input 转达 pendingQuestion，failed 转达该轮错误。

可写 Codex 工单默认允许联网，每次启动或恢复时读取插件的网络设置。旧工单因联网或依赖下载受阻暂停后，用户要求继续或确认允许联网时，若 `superagent_get_state` 返回 `codexNetworkAccess=true`，直接用 `superagent_dispatch_codex` 在原单重试失败的命令并继续任务。仍失败时报告实际错误；若设置已关闭，可在控制台的「工作区默认设置」调整。

## 审核与收尾

审核 review_required 或快照已失效的 changes 工单时，用 selectedTicketId 读取冻结的 codingGuidelines、mandate 和该 runId 的验证结果。用 `superagent_list_ticket_changes` 核对含未跟踪文件的完整清单，再用 `superagent_get_ticket_file_diff` 分页检查补丁。对照授权、验证与冻结规范决定返工或用 `superagent_approve_review` 绑定已审 snapshotHash。

获准收尾时，用 `superagent_finalize_ticket` 传 expectedSnapshotHash 保存到保留分支。按用户清理授权传 cleanupWorktree。仅在用户明确授权回写主工作区且基线为 head 或 working_tree 时传 applyToWorkspace=true。遇到冲突，报告保留分支、提交与补丁位置。向用户汇报实际工单号及交付状态。
