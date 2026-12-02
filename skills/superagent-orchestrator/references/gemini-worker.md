# Gemini 原生子代理执行者操作指南

当 `superagent_get_state` 返回本指南时，可同步或收尾已有 Gemini 工单。新建工单须选择已启用的 Gemini 执行者。

## 前提约束

1. **当前宿主工作区限定**：Antigravity 原生子代理的 `Workspace: "share" | "branch"` 只能基于当前打开的 Active Workspace 创建隔离副本。建单时请向 `superagent_create_ticket` 传入 `activeWorkspaceRoot`（当前工作区根路径）；若目标仓库不在当前工作区，改用 Codex CLI 或先在 Antigravity 打开目标仓库。
2. **子代理权限**：沿用派发结果中的 `subagentType` 和 `subagentDefinition`。报告工单使用只读定义。

## 派发与生命周期闭环

1. **唤醒前核实（如为已有 `idle` 工单）**：
   - 若工单记录 `geminiSubagentState === "idle"`，先调用 `manage_subagents(Action="list")` 核实原 `geminiSubagentId` 是否存活。若会话已消失且本轮尚未领取，用本次派发编号和 `forceNewSubagent: true` 新建子代理。
2. **领取槽位与获取提示词**：
   - 调用 `superagent_dispatch_gemini`，人工派单或追问传 `source: "human"`，审核返工传 `source: "review_rework"`。若回执未收到，用原 `ticketId` 和 `dispatchId` 查询，省略 `forceNewSubagent` 和 `consumeFollowupId`。命中原回执时按所示状态跟进；拿到 `prepared` 后按 `invocationMode` 继续。
   - 若 `invocationMode === "send_message"`，调用原生 `send_message(Recipient=subagentConversationId, Message=prompt)` 唤醒待命子代理，成功后以本轮 `runId` 调用 `superagent_sync_gemini(action="attach", subagentConversationId=...)`。
   - 若 `invocationMode === "invoke_subagent"`：若本会话尚未定义 `subagentType`，先调用 `define_subagent` 注册 `subagentDefinition`；随后调用 `invoke_subagent(TypeName=subagentType, Role="SuperAgent Gemini Worker", Model="inherit", Workspace=workspaceMode, Prompt=prompt)`（固定使用 `Model="inherit"` 沿用当前 Antigravity 对话选中的真实模型），拿到 `conversationId` 后立即调用 `superagent_sync_gemini(action="attach", subagentConversationId=...)` 登记。
   - 唤醒时报会话不存在，或创建子代理失败，用已领取的 `runId` 调用 `superagent_sync_gemini(action="fail", runId=..., errorMessage=...)` 释放槽位，并按实际会话状态传 `subagentKilled`。确认该轮 failed 后，在同一工单用**新的 dispatchId**、原指令、原 `source` 和 `forceNewSubagent: true` 重派。已消费的追问直接使用原指令，省略 `consumeFollowupId`。后续 attach、complete 或 fail 都使用新轮次编号。
3. **收到子代理回报后同步**：
   - 调用 `superagent_sync_gemini(action="complete", runId=本轮编号, worktreePath=实际路径, outcome=..., summary=..., question=..., verificationSummary=...)`。按 Worker 回报传入问题或受阻原因，将 `verification_summary` 原文传给 `verificationSummary`。报告工单的 `summary` 填完整 Markdown，从宿主工作区信息或只读文件工具获取实际隔离副本根目录，供服务端核验。执行失败用 `action="fail"` 同步原因。
   - 若返回 `nextQueuedFollowup`，调用 `superagent_dispatch_gemini` 并传 `consumeFollowupId: nextQueuedFollowup.id` 消费队首追问。服务端按 ID 读取原文。
4. **安全停止（先杀子代理，再释放槽位）**：
   - 宿主 `manage_subagents(Action="kill")` 会直接销毁子代理的临时工作副本。若工作区存在需要保留的改动，应**等待当前轮次结束进入 `idle` 后**先调用 `superagent_finalize_ticket` 保存到保留分支，再执行 `kill`；
   - 若用户要求立即强行中止运行中的子代理（放弃未保存副本），先调用 `manage_subagents(Action="kill", ConversationIds=[geminiSubagentId])` 终止子代理，确认后再调用 `superagent_stop_ticket` 释放槽位并标记 `killed`。下次重试须开新 Run。
