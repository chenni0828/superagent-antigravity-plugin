# 只读报告

用 `deliverableKind="report"` 建单，Codex 使用只读隔离副本，Gemini 使用宿主只读定义。正文和证据链接均用仓库相对路径与行号。

以 wait 或看板回报的工单号和 runId 调用一次 `superagent_read_report`。收到 reportUri 时直接复用该 Artifact。isLatest=false 的历史轮仅供查阅。最新未交付轮返回完整 Markdown 与 filename；若有无法映射的引用，按提示位置核对并修正链接，保留原文证据。

由原对话在宿主 Artifact 目录生成同名 Markdown 文件。用 `superagent_finalize_ticket(ticketId, reportRunId=runId, reportSummary=短结论)` 确认交付，按授权附 cleanupWorktree。看板保留摘要与轮次。发布成功后清理失败，可按工单号重试清理并复用 reportUri。

落实报告建议时，取得修改授权并新建 changes 工单，以 sourceTicketId 关联报告。
