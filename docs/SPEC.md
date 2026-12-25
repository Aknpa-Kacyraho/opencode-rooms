# opencode-rooms — 规格摘要（v0.1）

目标：让同一 OpenCode 服务器上的多个真实会话通过“房间”协作，并支持单 Manager 分层管理、人工决策收件箱、按需产物共享。

## 核心原则

- Room Core 与 OpenCode 解耦，通过 `AgentAdapter` 投递和感知运行时；首版只实现 OpenCode adapter，数据模型预留 `runtime`。
- 群聊记录 ≠ 模型上下文：普通消息只落房间数据库，不注入会话；只有显式定向（`targets` / 任务指派 / 决策结果）才唤醒目标。
- 结构化 @：调用方传目标 member id，不接受正文正则解析。
- Manager 是真实会话，是房间内角色而非全局属性；Manager 不高于人类，不拥有审批/预算/管理工具。
- 所有自动唤醒受 WorkRun 批次预算 + chain 预算约束；等待人类决策不占用模型调用。
- 人类决定单独持久化（DecisionRequest / DecisionResolution），懒唤醒 Manager；选择方向与具体操作授权分离（ActionGrant，首版预留/简化）。
- 退出房间立即撤销未来访问、取消未投递消息；无法清除已进入上下文的旧消息。
- 产物采用内容寻址快照（sha256），消息只带引用，按需分片读取或复制。

## 首版（M1-M3）范围

1. 房间：自由 / 管理模式；成员加入、退出、改角色（人类操作）。
2. 消息：post / mention / reply / status / artifact；仅定向消息唤醒。
3. 任务：WorkOrder 指派、结构化汇报（progress / checkpoint / completed / blocked / decision_needed / critical_incident）。
4. 分层：单 Manager + N Worker，数据模型用 `reportsTo` 预留多级。
5. 决策：DecisionRequest（选项、推荐、影响、阻塞范围）、DecisionResolution（选择/拒绝/新指示/继续）、暂停/恢复、追加预算。
6. 预算：WorkRun 总自动唤醒额度、chain 深度与额度、返工轮次、待处理上限。
7. 产物：发布、列表、分片读取、按需复制（工作区写入后续）。
8. 传输：OpenCode 原生 `session.synthetic`（delivery=queue, resume=true），投递幂等、状态记录。
9. 工具面：`room_*` server tools（原生注册，不需要 MCP）。RPC 供后续 GUI 使用。
10. 初始部署：在项目本地/全局配置以本地插件目录加载；首版不做外部运行时适配器与跨机器。

## 后续

- GUI 群聊面板 + 待决策收件箱（GUI Experimental 1.22，需 M0 验证拖拽边界）。
- MCP 端点与外部 Agent Adapter（Codex、Gemini 等）。
- 多级管理、Manager 交接完整流程、强权限隔离。

## 关键默认值

- WorkRun：maxAutoWakes=12，managerSummaryReserve=1，maxChainDepth=3，maxChainWakes=6，maxWorkers=5，maxConcurrentManagerWakes=2，maxReviewRounds=2。
- 单成员待处理自动唤醒上限：3。
- 自动 @所有人：禁止；Agent 不能改管理关系/预算/成员。
