# opencode-rooms

把同一个 OpenCode 服务器上的多个真实会话放进「房间」里协作：群聊、定向 @、Manager / Worker 分工、阶段目标与验收闭环、待你决定的收件箱、玩家测试一键启动、按需共享产物。普通消息只落库，不会偷偷塞进其他会话的上下文、浪费 token。

适用环境：**OpenCode V2 / Desktop 2.6.7**（插件 API 2.6.7，Desktop GUI contract 1.22）。目前只支持 OpenCode 运行时；外部 Agent 适配器（Codex / Gemini 等）已在数据模型预留，尚未实现。

## 功能

- **房间**：自由模式（平等群聊）或管理模式（实验性：当前仅单层 1 个 Manager + N 个 Worker，多 Manager / 多级管理尚未实现）；可随时把成员设为 Manager 转换模式。
- **消息**：你发的消息默认 **@所有人**（所有成员都会被唤醒并回应）；也可以只 @ 某人，或切到「仅记录」不唤醒任何人。Agent 之间只能定向 @ 单个成员，不能 @所有人，防止刷屏。
- **真实 @ 通知**：被通知的成员在消息上有独立的 `通知 @xxx` 行（可点击跳转会话）；正文里的 `@名字` 不会冒充通知。
- **分层管理**：
  - Worker 完成汇报默认唤醒 Manager；Manager 用 `room_task_review` 审核（通过 / 打回重做 / 取消）
  - 需要人类决定时 Manager 用 `room_decision_request` 提交带选项和推荐的决策卡；没有 Manager 的自由房间任何成员都可直接提交
  - 等待你决定时零模型调用、不挂起进程；你的选择会唤醒提交者
  - **退出管理**：成员页「退出管理」或 Manager 行的「取消管理权」会取消所有 Manager 的管理权限、清空汇报关系并退回自由模式；进行中的任务、普通待决策与未投递自动唤醒会被取消（待玩家测试保留），历史记录保留
  - **Manager 停滞兜底**：Worker 上报 blocked / completed 后超过 3 分钟 Manager 仍无动作，自动生成一条「任务停滞」待决策提醒你（可「唤醒 Manager 继续处理」或「我知道了，稍后处理」），避免全员静默休息。Manager 的唤醒仍在排队或刚送达时不会误报
- **阶段闭环（Stage Orchestrator）**：
  - 用户只给一个阶段目标（如“完整的第一阶段 demo”）；Manager 用 `room_stage_plan` 提交可验证验收标准，再拆任务派给 Worker
  - Worker 汇报 → Manager 审核 → 所有任务收尾后 Manager 必须做统一集成检查并用 `room_stage_check` 提交结果（每项验收标准需给出本房间真实存在的 evidenceRefs）
  - **通过**：插件原子生成「阶段验收」待决策（确认验收 / 要求继续修改），只有你确认才进入已验收并结束本轮 Run；不会自动开始下一阶段
  - **未通过**：进入下一轮迭代继续派活；**阻塞**：不消耗迭代，先处理阻塞
  - **自动接力**：Manager 结束回合（`experimental.idle` hook）或 Worker 汇报 / 人工决策 / 更换 Manager / 启动或恢复 Run 后，插件按结构化状态计算下一步义务（规划 / 派任务 / 审核 / 处理阻塞 / 阶段检查）并唤醒 Manager；另有 30 秒低频安全兜底（`session.get` 确认 Manager 空闲时才接力）；同一状态连续 2 次自动唤醒无实质进展即停止并生成「Manager 连续无进展」待决策（更换 Manager 不会清空计数）
  - 迭代上限默认 5 轮；达到上限生成「阶段迭代达到上限」待决策，可追加 1 轮或暂停自动推进（成员页「待决策」顶部阶段卡片可「继续自动推进」）；阶段等待验收期间冻结任务、验收标准与产物发布
- **玩家测试闭环**：任何成员在需要你试玩 / 看 / 听 / 手动确认时必须用 `room_test_request` 提交「待玩家测试」卡片，写明目标、准备、步骤、预期和准备好的启动方式（命令 / URL / 文件）。GUI 里点「开始测试」可直接在内嵌终端运行命令，点「通过 / 有问题」才唤醒 AI 继续。
- **防循环**：**自动唤醒不再按次数暂停**（不会弹「预算耗尽」，房间菜单中的按钮用于开关自动唤醒）；房间并发唤醒上限默认 12、单会话待投递上限默认 12（可同时启动 7+ 个 Worker 并接收全部回报），单任务链最多 3 层 / 6 次唤醒，单 Worker 单活动任务，返工最多 2 轮；阶段另有连续无进展 2 次停止与迭代上限兜底。
- **省 token**：非房间成员的普通会话看不到任何 `room_*` 工具；成员只看到自己角色能用的工具（Worker 看不到指派/审核/决策工具）；系统简报只保留最小规则，不再每次注入成员名单、工作区路径、预算计数等动态信息（改为按需 `room_members` / `room_tasks` 查询）。
- **产物共享（工具/RPC）**：内容寻址（sha256）快照，消息只带引用；按需分片读取，发布不唤醒任何人。GUI 暂不单设产物页，避免界面冗余。
- **聊天室 UI**：连续消息合组、头像、加粗发送者、通知行高亮、自动跟随底部 / 一键回到底部、后台刷新、待决策角标、Toast + 桌面通知。
- **投递可审计**：每次唤醒记录 `deliveries`（`human_manual` / `human_decision` / `auto:manager` / `auto:worker`），以原生 `session.inbox.delivered` 事件精确更新状态。

## 安装

```bash
git clone https://github.com/Aknpa-Kacyraho/opencode-rooms.git
cd opencode-rooms
npm install
```

然后在 OpenCode 配置 `opencode.jsonc`（全局 `~/.config/opencode/opencode.jsonc` 或项目配置）里加入本地插件：

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "/absolute/path/to/opencode-rooms",
      "options": {
        "dataDir": "/absolute/path/to/opencode-rooms/data"
      }
    }
  ]
}
```

> Windows 路径示例：`"package": "D:/Works/opencode-rooms"`。

重启或重载 OpenCode Desktop 后，在插件确认弹窗里允许：

- `server-rpc`（调用插件自己的 RPC）
- `terminal`（仅用于「开始测试」时在面板内嵌终端运行 AI 准备好的测试命令；拒绝后会自动降级为复制命令）
- `process`（仅用于「打开文件」时启动工作区外的测试程序/可执行文件；拒绝后降级为在文件管理器中定位或复制路径）

然后打开任意会话，在侧栏标签里打开 **Rooms**，或使用 `/rooms` 命令。

## 使用

### Desktop 面板

- 点击房间名切换或归档房间，点击下方成员人数管理会话。右上角「•••」提供决策与验收、自动唤醒、新建房间和刷新功能。
- 点击输入区的 `@` 选择收件人，默认通知全员。点击消息旁的「···」可复制原文，成员消息还可选择「继续」。
- 点击待处理提示可直接打开唯一事项。有多项时，先按房间列出所有事项，选中后进入对应房间并置顶该事项。
- **成员**页默认列出前 5 个可加入会话。超过 5 个时，可按会话名称、工作区路径或 ID 搜索。已加入的会话不会重复出现。
- **决策与验收**页先显示待处理事项和阶段信息，已处理记录默认显示 10 条，可分批展开。
- **群聊**按本地日期分隔消息。上翻阅读时，底部按钮会显示新增消息数，点击可回到最新位置。


1. **创建房间**：点击「新建」并填写房间名，选择自由 / 管理模式。
2. **加入成员**：在「成员」页点「加入」，或把会话从列表拖入。管理房间第一个加入的成员自动成为 Manager；自由房间可随时对某人点「设为 Manager」。
3. **自动唤醒按钮**（右上角「•••」菜单）：
   - 开：点一下暂停新的自动唤醒与任务指派
   - 关：点一下开始/恢复本轮运行（不限制自动唤醒次数）
   - 待你决策：先去「待决策」页处理
4. **群聊**：不选 @ 目标直接发 = 发给所有人；也可以点选特定成员；或开启「仅记录（不唤醒）」。
5. **待决策 / 待玩家测试**：房间顶部「待决策」按钮可跳转；卡片支持选择选项、按推荐继续、拒绝；选择「有问题 / 要求继续修改 / 拒绝」时可填写你的建议；已处理的卡片会显示「你的选择」和「你的建议」；测试卡片支持内嵌终端一键启动。
6. **点击跳转**：消息发送者、通知里的 @ 名字、成员名、候选会话名都可点击打开对应会话。

### 管理模式建议流程

1. 建管理房间，把 3 个会话加入：第一个自动 Manager，其余 Worker。
2. 在 Manager 自己的会话里告诉它目标（例如“我要完整的第一阶段 demo”）；它会收到系统简报，知道自己的角色、成员名单、memberId、工作区和当前阶段。
3. Manager 用 `room_stage_plan` 提交目标与可验证验收标准；系统自动建/接本轮 Run。
4. Manager 用 `room_task_assign` 分派任务（写入目标、验收标准、允许范围、禁止事项）。
5. Worker 执行并 `room_task_report` 汇报；完成 / 阻塞 / 需要决策会唤醒 Manager。Manager 用 `room_task_review` 审核、`room_decision_request` 询问你。
6. 所有任务收尾后，插件自动接力提醒 Manager 做统一集成检查；Manager 用 `room_stage_check(verdict, criteriaResults, evidenceRefs, integrationSummary, stageRevision)` 提交结果。
7. 通过时你在「待决策」看到阶段验收卡片（顶部有阶段进度卡），点「确认验收」结束本轮，或点「要求继续修改」进入下一轮。需要你实机验证时，任何成员都可以 `room_test_request` 直接提交。

## 工具（`room_*` 命名空间，权限 action：`rooms`）

| 工具 | 作用 |
| --- | --- |
| `room_list` | 列出你加入的房间和角色 |
| `room_members` | 房间成员、角色、工作区、运行状态 |
| `room_read` | 按需读取房间消息历史 |
| `room_send` | 发消息；`targetMemberIds` 指定被唤醒成员（Agent 每次最多一个） |
| `room_status` | 被动进度更新，不唤醒任何人 |
| `room_tasks` / `room_task_get` | 查看任务、汇报与当前阶段 / 最近阶段检查 |
| `room_task_assign` | Manager 指派任务（默认完成后通知 Manager） |
| `room_task_report` | Worker 汇报：progress / checkpoint / completed / blocked / decision_needed / critical_incident |
| `room_task_review` | Manager 审核：approve / rework / cancel |
| `room_stage_plan` | 根 Manager 创建/规划阶段：提交目标与可验证验收标准（执行开始后冻结） |
| `room_stage_check` | 根 Manager 提交统一集成检查：pass / fail / blocked + 每项验收证据与 `stageRevision`；pass 原子生成人工验收决策 |
| `room_decision_request` | 提交人类决策（需要 Manager 或自由房间无 Manager） |
| `room_test_request` | 提交玩家测试请求（任何成员，包括管理房间的 Worker） |
| `room_decision_read` | 读取决策与结果 |
| `room_artifact_publish` / `room_artifact_list` / `room_artifact_read` | 发布 / 列出 / 按需分片读取共享产物 |

### RPC（`rooms`）

`overview`, `getRoomState`, `createRoom`, `deleteRoom`, `archiveRoom`, `unarchiveRoom`, `addMember`, `removeMember`, `setManager`, `setRoomMode`, `startStage`, `resumeStage`, `startRun`, `pauseRun`, `resumeRun`, `addBudget`, `cancelRun`, `sendHumanMessage`, `listDecisions`, `resolveDecision`。

## 房间很多时

- 顶部只显示当前房间选择器 `{房间名} ▾` + `＋ 新建`，不再横向堆房间 chip。
- 点选择器展开内联房间列表（最高 260，可滚动；房间超过 8 个时出现搜索框）；当前房间高亮，点名字切换。
- 每行可 **归档**（行内确认）：归档后保留历史/成员/任务/决策，但不能再发消息或唤醒；活动 run/待决策/任务会被安全取消。已归档房间在列表底部「查看已归档房间」里，可 **恢复**。
- 已归档房间可 **永久删除**（二次确认，事务级联删除该房间的消息、成员、任务、决策、产物索引；共享 blob 暂不删）。活跃房间必须先归档才能永久删除。

## 数据与配置

- SQLite：`<dataDir>/rooms.sqlite`（默认 `~/.local/share/opencode-rooms`，可用 `options.dataDir` 或环境变量 `OPENCODE_ROOMS_DATA` 覆盖）
- 产物快照：`<dataDir>/artifacts/blobs/<sha256>`
- `OPENCODE_ROOMS_ADMIN_TOKEN`：设置后，管理 RPC 必须带 `token` 字段；不设置时为单机本地信任模式。
- 权限：可给 `rooms` action 配 `allow` / `ask` / `deny` 规则。

## 开发与验证

```bash
npm test            # node:test 核心测试（38 项）
npm run typecheck   # 服务端类型检查
npm run typecheck:gui
```

核心逻辑在 `src/service.ts`（不依赖 OpenCode API），OpenCode 适配在 `src/index.ts` + `src/adapter-opencode.ts`，GUI 面板在 `gui/init.ts`。

## 变更与验收记录

- [CHANGELOG.md](./CHANGELOG.md)
- [docs/security.md](./docs/security.md) · [docs/acceptance.md](./docs/acceptance.md)

## 安全边界与已知限制

- **人类专属 RPC 目前是单机本地信任模型**：同账户进程可调用；Agent 若拥有 shell 权限理论上可绕过房间角色调用管理 RPC。需强隔离时请配置 `OPENCODE_ROOMS_ADMIN_TOKEN` 并限制 Agent 权限。
- Manager 不会自动切换宿主 Agent 为只读；是否让 Manager 只做规划由你决定。
- 消息不授予宿主权限：原生权限弹窗仍由 OpenCode 自己弹出，群聊不会自动批准。
- 等待测试 / 决策期间不占模型调用；但模型是否遵守「必须提交测试请求」仍依赖其遵循系统简报，出现遗漏时直接提醒它使用 `room_test_request`。
- 投递回执依赖原生 `session.inbox.delivered` 事件；极少数情况下可能停留在 `admitted`。
- Desktop 面板按房间暂存消息草稿、接收成员和「仅记录」状态，关闭窗口或重载后不保留。所选成员全部离开时会自动切换为「仅记录」，避免意外唤醒全员。点击房间名下方的成员人数可进入成员管理。
- GUI 的自动刷新为 2.5 秒轮询；右侧滚动条沿用 Desktop 原生滚动条，无法自定义样式。
- 仅支持同 OpenCode Server 内的 `opencode` 会话；跨机器、外部 Agent（Codex / Gemini）、文件复制到工作区（materialize）、多级管理 / 多 Manager 尚未实现（当前只有单个 Manager + 平铺 Worker）。
- 阶段自动接力依赖 OpenCode 的 `session.hook("experimental.idle")`；插件校验验收结构、证据引用存在性、开放任务/待决策与版本冻结，但不能证明 AI 的测试结论真实正确，最终仍由你确认验收。真实多会话长跑压力测试尚未完成。

## License

MIT
