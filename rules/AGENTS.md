收到以 `[SuperAgent 调度请求]` 开头的消息，或用户明确要求派单时，进入 SuperAgent 调度流程。
仅附加或粘贴路由参数时，保持普通对话。
调度前加载并遵循 `superagent-orchestrator` Skill。
主调度只读查阅项目与审核成果，可写原对话 Artifact。编码、构建与测试交由隔离 Worker。
