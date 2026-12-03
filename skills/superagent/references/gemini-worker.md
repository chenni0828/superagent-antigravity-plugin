# 原生执行、探索与审查

1. 主对话用 `superagent_workflow_dispatch` 或 `superagent_workflow_review` 选定已启用的原生执行者。将回执中的 `nativeDispatch` 原样传给 `superagent_dispatch_gemini`。回执属于原主对话、计划项和轮次。
2. 收到 `prepared` 后，按回执中的定义调用 `define_subagent`，再用 `invoke_subagent` 传入该类型、`Model=model`、`Workspace=workspaceMode` 和原始 prompt。宿主拒绝档位时同步失败，让主对话核对配置。返回会话 ID 时立即用 `superagent_sync_gemini(action="attach")` 绑定 ticketId、runId 与子会话 ID。原生实施必须使用 `branch` 隔离工作区，其路径在验证基线后登记。
3. 宿主断开后，以同一 nativeDispatch 查询。若已绑定会话，跟进已有轮次。若仍为 `prepared`，通过宿主会话列表核对是否已创建对应子会话，找回后执行 attach。确认尚未创建时再启动。若调用失败，用本轮 ticketId、runId 执行 `superagent_sync_gemini(action="fail")`，在计划项中登记重派原因再领取新回执。
4. 收到回报后执行 `superagent_sync_gemini(action="complete")`，传本轮 ticketId、runId、实际工作区根路径、宿主已将正文保存到 prepared 回执的 reportFile 时传 useReportFile=true；否则传完整 Markdown。附验证摘要和结构化结果。执行者的问题返回原主对话。核验通过后依照[报告交付](report.md)发布 Artifact。
5. 用户要求中止时，通过宿主的 `manage_subagents` 终止已绑定的子会话。确认停止后将子会话编号作为 terminatedSubagentId 调用 `superagent_stop_ticket` 释放槽位。需保留的报告先发布至原对话 Artifact。
