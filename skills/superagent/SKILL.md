---
name: superagent
description: 在当前 Antigravity 主对话启动 SuperAgent，理解需求，拆分与指派工单，审核阶段交付，并在原对话完成终验。
---

# SuperAgent

收到 `/superagent` 时，先用 `superagent_workflow_state` 恢复本会话的记录。单独输入命令时可用无参数的 `superagent_workflow_open` 进入初始讨论，并调用 `superagent_mode_card` 展示当前工单。目标明确后再次 open，传入实际仓库和目标。主对话跟随宿主当前模型。读取当前宿主 invoke_subagent 工具声明的 Model 枚举，在 open 的 hostModels 中原样提交；宿主未声明枚举时省略。

## 理解与派发

所有派单、面向用户的提问和需求确认由原主对话发起。侧栏及全屏工作台展示进度、证据和时间线。主对话只读查阅项目、写原对话 Artifact，使用插件完成交付。

1. 用 `superagent_workflow_plan` 登记阶段、任务领域、稳定的编号、验收条件、依赖和所需能力。把能独立完成的阶段拆开，按实际依赖连线。由主对话制定方案，按需要自行调查或并行派出只读探索工单。用户点名执行者时，从可用配置核对其 ID 并记录为 preferredProfileId。调整范围时保留已交付记录。移除已登记项时用 scopeChangeQuote 记录用户同意的原话。
2. 用 `superagent_workflow_dispatch` 派发。先调用 superagent_get_state 查看启用的执行者、职责和能力。每次派单显式指定 profileId，用 selectionReason 登记选用理由；用户点名优先。DSH 承担只读任务，使用派单回执确认实际检索。配置不可用时将原因带回原对话，核对改派。对要用工具链或缓存的 Codex 工单先用 `superagent_probe_capabilities` 探测实际环境。
3. 技术计划汇总已交付的探索结论，引用实际检索的原始资料并列出依赖和逐项验收。用[报告交付](references/report.md)将报告发布到原对话 Artifact。主对话汇总材料，自行登记实施计划和验收标准。无分歧自动推进。
4. 建单以匹配的派发回执为准，运行以实际 runId 为准。按回执 waitStrategy 等待。sidecar 回推是调度唤醒，先读取持久化流程与轮次，若 state 显示 pendingHandoff，按保存的工单、配置和理由重试 handoff；若显示 pendingGuidance，读取 reportUri 原文，以原 runId 和决定重试 stage_guidance。已完成回执只留痕。waiter 模式或中继退化时，每批使用一个只读宿主子代理，传入回执的 ticketId、runId、waitToken，调用 superagent_wait_ticket 续等并回报原主对话。Gemini 按[原生执行者指南](references/gemini-worker.md)领取、登记与同步。

Android NDK 验证选择 `ndk-clang` 并使用对应绝对路径。Cargo 在线拉取选择 `cargo-registry`。验证轮使用独立缓存目录。缓存或 TLS 受阻时，在登记可用的环境运行对应验收命令，在结果中标注具体环境。

## 审查、交付与终验

1. 约定小阶段完成或受阻时停止执行，以 runId 标识报告。主对话用 superagent_workflow_stage_guidance 写完整指导，continue/rework 续接原 Codex 工单，verify 后补验，accept 后审核放行。需要换人用 superagent_workflow_handoff。实施就绪时，用 `superagent_workflow_review` 领取冻结候选。收到 main_review 后先读摘要。大 Diff、长日志或截图可再次调用 review 并显式指定执行者核验。亲自审查时逐页核验；在 release 的 reviewReport 中写独立标题「给用户的指导」，正文说明结论、未验证项和下一步，另附页回执、CHECKS 和 APPROVE 提交号。退回时也传完整 reviewReport。验证环境受阻时，用 `superagent_workflow_verify` 对同一候选补验再审。候选或基线变化后重做受影响的验证和审查。
2. 探索、技术计划或阻塞报告就绪时，原主对话记录指导；希望引用第二意见时先派独立指导工单。需要第二意见时，可指定 profileId 使用 `superagent_workflow_guidance(action="dispatch")` 派给指导者，结束后用 record 发布。需要中途指导的长任务也使用只读监听者。监听者每次超时用 lastEventId 作为下次 afterEventId，连续完整等待均返回 progressUnchanged=true 且工单没有产生阶段结果时，回到主对话核对进度；需要第二意见时指定执行者并用 checkpoint=true 派发中途指导并以同一标志 record。中途指导不能代替最终验收。已记录的轮次只读现有结果。指导轮失败且需重派时，在 dispatch 中指定 replaceGuidanceTicketId。结合阶段报告、指导与原始需求，再决定继续、补验或返工。结论写明已证实结果、具体未验证项和下一步，长日志留在工单，向用户提供摘要和证据位置。
3. 用 `superagent_workflow_release` 记录放行或返工。代码阶段通过后由插件集成到流程隔离候选，报告随工单归档。只有产品取舍、授权范围改变或用户必须处理的冲突才用 `superagent_workflow_question` 在原对话提出一个具体问题，用 `superagent_workflow_answer` 记录实际回复。
4. 最后一个实施候选应覆盖此前阶段登记的必需构建和测试命令。此前的证据只有对应同一树时才有效，缺少证据就先补验。各项交付后展示最终隔离候选、验证结果及人工事项。收到用户明确确认后，才用 `superagent_workflow_accept` 将成果合入本地 main。用户要求修订或放弃时按同一入口登记。
