# Changelog

## 0.3.7

### Decision suggestions & handled-choice visibility
- Problem choices in decision cards (player_test 「有问题」, stage acceptance 「要求继续修改」, reject, and problem-labeled options) now open an inline suggestion input before submitting; the text is stored as the resolution instruction (`new_instruction` keeps the selected option). Empty text submits the option normally; 「拒绝」 supports optional explanation.
- Handled decisions now always show `你的选择：<option label>` (and `你的建议：<instruction>` when present), even when collapsed; expanded options highlight the selected option with a 「你的选择」 badge. Stage acceptance rework now shows 「要求修改」 instead of 「已验收」.
- `getRoomState` includes each decision's resolution; `resolveDecision` validates `selectedOptionId` for `new_instruction` resolutions.
- Tests: 38 core tests (added selection + instruction persistence and room-state resolution exposure).

## 0.3.6

### Raise per-session pending delivery default for multi-worker reports
- Default `maxPendingPerSession` raised from 3 to 12 so a Manager in a 7+ Worker room can receive all completion/blocked reports without `pending_limit` skips; existing active runs still on the old default 3 are upgraded to 12 on load.
- Legacy `budget_exhausted` runs with a pending room-blocking decision are revived as `waiting_decision` instead of `running`.
- Fallback idle scan now ignores non-finite session timestamps instead of risking a false idle check.
- Tests: 37 core tests (default policy & migration assertions updated).

## 0.3.5

### Remove auto-wake budget pause (button is now a pure on/off switch)
- Auto wakes are no longer capped by `maxAutoWakes` and never enter `budget_exhausted` or create a 「自动唤醒预算耗尽」 decision. `reservedWakes` no longer reserves a worker slot from the auto-wake budget.
- Room header 自动唤醒 button is now a simple on/off switch: running → click pauses; paused → click resumes; no run → click starts; no 「预算暂停 / 追加额度」 path in the GUI.
- Existing `budget_exhausted` runs are revived to `running` on plugin load and pending 「自动唤醒预算耗尽」 incidents are cancelled; existing pending decision `add` resolution and `addBudget` RPC remain as compatibility no-ops for legacy data.
- Kept anti-loop guards: stage no-progress (2 relays), stage iteration cap, chain depth/chain wakes, review rounds, per-worker active task, and room concurrency (default 12).
- Tests: 37 core tests (no-budget test replaced with unlimited wake + pause/resume; concurrency-limit test; legacy budget_exhausted migration test).

## 0.3.4

### Raise concurrency & auto-wake limits for multi-worker rooms
- Default per-run auto-wake budget raised from 8 to 30 and max concurrent wakes from 2 to 12, so a Manager in an 8-session room can dispatch tasks to all 7 Workers at once instead of hitting `concurrency_limit` after 2.
- Existing active runs still using the old default limits (`max_auto_wakes = 8` / `max_concurrent_wakes = 2`) are upgraded once on plugin load to 30 / 12; already-added budgets are preserved.
- `startRun` RPC accepts optional `maxConcurrentWakes` and `maxPendingPerSession` overrides.
- Tests: 37 core tests (added 7-worker concurrent dispatch and migration of old run limits).

## 0.3.3

### Member chips wrap instead of overflowing
- Composer recipient chips (`发给：@...`) and the room header member status row now wrap onto multiple lines instead of using horizontal scroll, so rooms with many members (e.g. 8 sessions) show every target/status chip.

## 0.3.2

### GUI connection error recovery
- The Rooms panel now clears a transient connection banner (`RPC overview 失败` / `RPC getRoomState 失败`) on the next successful background poll, so a brief RPC unavailability during plugin hot-reload no longer leaves a stale error box until manually dismissed/refreshed. Action errors (e.g. failed archive/decision) still stay until dismissed or the action succeeds.

## 0.3.1

### Stage lifecycle & liveness hardening
- Stall watchdog now ignores stage tasks while the stage is `auto_paused` or `awaiting_acceptance`, and uses the stage's `updated_at` as the stale baseline so resuming a stage does not immediately re-trigger old blocked/review incidents.
- `reportTask` only schedules stage reconciliation for substantive reports (`completed`, `blocked`, `decision_needed`, `critical_incident`); progress/checkpoint stay passive and still contribute to stats.
- Low-frequency fallback safety net (every 30s): if an active stage has an actionable obligation and `session.get` confirms the Manager session is idle (`time.busy` not active), reconcile runs even if the idle hook was missed.
- `cancelRun` now also cancels the active stage (previously an awaiting-acceptance stage could be left without its acceptance decision); `startRun` RPC triggers reconcile so a freshly started/replaced run can resume an active stage.
- Removing a Worker cancels their in-flight tasks, bumps the owning stage state/revision and re-arms the Manager obligation instead of leaving the stage waiting on a departed Worker.
- Replacing Manager no longer resets stage no-progress counters (prevents bypassing the no-progress guard; old pending relay deliveries are still cancelled).
- Tests: 36 core tests (added autoPaused watchdog/review suppression, Worker removal re-arming, cancelRun stage cancellation and no-progress preservation across Manager replacement).

## 0.3.0

### Stage Orchestrator: goal -> tasks -> unified check -> human acceptance
- New `stages` table (goal, state planning/executing/reviewing/verifying/awaiting_acceptance/accepted/cancelled, acceptance criteria, iteration/maxIterations, revision, autoPaused, no-progress counter/fingerprint) and immutable `stage_checks` table; `tasks` gain `stage_id`/`iteration`, `runs` gain `stage_id`, `decisions` gain `stage_id`/`stage_revision`. Partial unique index enforces one active stage per room; additive migrations keep old rows at NULL.
- New tools: `room_stage_plan` (root Manager submits goal + verifiable criteria; criteria frozen once executing; active tasks created before planning are bound to the new stage) and `room_stage_check` (root Manager submits pass/fail/blocked with per-criterion results, real evidenceRefs from room tasks/reports/artifacts, integrationSummary and required current `stageRevision`). `room_tasks` now returns the active stage and recent checks; briefing includes active stage summary and workflow rules.
- Pass checks require all required criteria to pass with explanation + evidence, no active room tasks (including unbound/escaped ones), and no pending human decisions; the check is saved atomically with a `stage_acceptance` decision (accept/rework, blocking_scope=room) and the run pauses in `waiting_decision`. Human accept marks the stage accepted, ends the run and wakes nobody; rework/reject returns to executing for the next iteration (explicitly raising the quota if at the cap) and wakes the Manager.
- Fail checks advance iteration and revision (reset relay counters); at the iteration cap an actionable `阶段迭代达到上限` incident is created (append 1 iteration / pause). Blocked checks keep the iteration and route the obligation to HANDLE_BLOCKERS.
- Stage obligations computed from structured state: PLAN_STAGE / PLAN_NEXT_ITERATION (also covers zero-task or all-cancelled iterations and allows direct verification) / HANDLE_BLOCKERS / REVIEW_TASKS / TRIAGE_TASKS (review + blocked work handled in one pass) / VERIFY_STAGE / WAIT_WORKERS / WAIT_HUMAN / NONE.
- Automatic relay: a single idempotent `scheduleReconcile(roomId)` (per-room promise chain + SQLite `BEGIN IMMEDIATE` claim) runs on Manager `experimental.idle` hook, task reports, decision resolutions, budget/resume/manager changes, human resume and plugin startup. It re-evaluates obligations, reserves the Manager wake budget, conditionally claims the stage fingerprint/counter, inserts the system relay message/delivery (recording stage_id/stage_revision/run_id and manager metadata), commits, re-validates stage revision/run/manager before dispatch, and only then dispatches via `session.synthetic`; stale relays are cancelled with refund, explicit dispatch failure refunds budget and rolls back counters. Concurrent triggers/instances cannot double-wake.
- No-progress protection: substantive progress fingerprint (goal/criteria/iteration/task states/assignments/latest check content, not revision/check-id); at most 2 relays with the same fingerprint, then `Manager 连续无进展` incident (retry / pause). `autoPaused` pauses automatic progression independently of Run pause/budget (assignTask/reviewTask/stageCheck are rejected while paused); new RPC `resumeStage` clears pause and relays. `auto_paused` suppresses Worker report wakeups.
- Freeze while awaiting acceptance: task assignment/edits, criteria changes, artifact publishing and further checks are rejected; stale acceptance decisions (revision mismatch) are cancelled with `stage_stale`. Archive/flatten/manager removal cancels active stages; delete removes stage checks/stages; replacing Manager cancels old pending relays and resets relay counters.
- GUI: 待决策 page now shows an active-stage card (state badge, goal, iteration x/y, criteria, latest check summary, auto-paused + 继续自动推进 button), renders stage-acceptance decisions expanded with `待阶段验收` badge and 按推荐验收, and confirms Manager removal.
- Tests: 34 core tests covering plan/workflow/acceptance, validation/evidence/freeze/stale, fail/blocked/cap/ack/resume, no-progress relays, zero-task/all-cancelled verification, rework at cap, Manager replacement, archive/delete cleanup, concurrent triggers, dispatch failure refund, two Service instances sharing one DB, pre-stage task binding and mixed review+blocked triage.

## 0.2.14

### Lifecycle & stall-detection hardening (GPT review)
- Leaving managed mode (`setRoomMode('flat')`, 退出管理 / 取消管理权) is now transactional cleanup: all Managers become Workers, reporting lines clear, auto deliveries cancel with wake-budget refunds, open tasks and ordinary pending decisions are cancelled, player tests are preserved, and `waiting_decision` runs resume when unblocked. Per-manager "取消管理权" now goes through the same guard; GUI confirms that open work will be cancelled.
- Removing the last Manager no longer leaves a `managed` room without a Manager: it returns the room to flat mode, clears `reports_to`, cancels open tasks/ordinary decisions, and GUI asks to confirm before removing a Manager.
- Budget exhaustion in a managed room immediately creates one pending `自动唤醒预算耗尽` incident with `追加 50 次并继续` / `先停在这里`; resolving `add` raises `max_auto_wakes` and resumes the run, while adding budget from the header clears stale budget incidents.
- Stall watchdog no longer false-positives while the Manager's wake is queued/admitted (unless stuck >3× timeout) or was delivered within the timeout window; the stall clock now effectively starts when the Manager actually receives a wake.
- Replacing a Manager similarly cancels the old Manager's queued wakes with budget refunds.
- Tests: 23 core tests (added watchdog pending/recent delivery, budget-exhausted incident, exit-mode cleanup, remove-Manager flattening).

## 0.2.13

### Management lifecycle & stalled-Manager safety net
- New `setRoomMode` RPC: switching a managed room to `flat` ("退出管理" / "取消管理权") demotes every Manager to Worker, clears `reports_to`, cancels queued deliveries to former managers, and returns the room to flat mode; history/tasks are preserved. GUI adds an exit-managed confirmation panel on the 成员 page plus a per-manager 取消管理权 button.
- Stalled-task watchdog: `RoomService.escalateStalledTasks` runs every 30s and checks active `running` runs whose tasks sit in `blocked` / `review` longer than `stallTimeoutMs` (default 180000 ms) with no Manager action. It creates one pending `incident` decision per task with options `唤醒 Manager 继续处理` / `我知道了，稍后处理`, so a room cannot silently sleep.
- Resolving an incident with `wake` wakes the current Manager with an explicit take-over instruction and resets the stall timer; `ack` silences repeats for that task until the task is updated again.
- README clarifies that hierarchical / multi-Manager management is not implemented yet (current model: a single Manager + Workers).

## 0.2.12

### UI cleanup
- Handled (resolved) decisions/tests are collapsed by default to a compact row (title, status badge, submitter/task meta, time) with `展开详情` / `收起`; no longer block the 待决策 page.
- Resolved player tests no longer render their full test body or launch buttons unless expanded; state badge shows 已处理 / 已拒绝 / 已取消.
- Pending cards keep their existing expanded behavior (pending tests expanded; other pending decisions expand options).

## 0.2.11

### Test launch & notification fixes
- Player-test notifications now use a single actionable Toast with a `查看` button (opens the room's 待决策 tab); removed the duplicate unclickable toast/desktop pair.
- `打开文件` for executable test files (.exe/.bat/.cmd/.ps1/.sh/.app) now falls back to `Process.Spawn({ detached: true })` when `System.OpenPath` refuses a path outside the active workspace, so a member's build in another workspace actually launches. Non-executables fall back to Reveal in Explorer, then copy.
- GUI plugin adds the `process` capability (Desktop will ask to approve it on reload).

## 0.2.10

### UI clarity & workspace/version alignment
- Text action buttons (`展开全文`, `复制`, `继续`) now use the outlined button style with a visible border/fill instead of transparent ghost text.
- @ target pills are custom chips with a subtle fill; a working member now shows a **green dot** before the name (fixed: the dot was baked into button text and always black).
- Room header shows a `⚠ N 个工作区` warning (with full directory list on hover) when members belong to different workspace directories; member-status tooltips include the workspace.
- System briefing adds a rule: before working/testing, members must confirm they are on the same workspace / build copy / version; report mismatches to the Manager or via room_decision_request / room_test_request instead of assuming.

## 0.2.9

### Chat noise reduction and attention (GPT polish review)
- Long messages (>800 chars or >16 lines) are collapsed by default to a ~320–420 char preview with `展开全文 · N 字` / `收起`; expanded state is kept per message id across refreshes; `复制` always copies the full original text.
- Persistent attention banner at the top of a room when it has pending decisions/tests: `● N 项等待你处理 [查看]` (hidden on the 待决策 tab; clicking opens it).
- Intentionally not added: automatic unrequested continuation loops (kept explicit `继续` button + briefing rule); independent reading pane (expand + copy covers it without new layout complexity).

## 0.2.8

### Chat usability
- Every message has a `复制` button that copies the full original text (works around native drag-selection getting stuck on long/scrollable messages).
- Member messages have a `继续` button that wakes that member with a direct instruction to execute the next step it promised instead of stopping at a plan.
- Outgoing system briefing adds a rule: never end a turn with a "接下来做/马上继续" promise without executing it; continue in the same turn or use room_test_request / room_decision_request.

## 0.2.7

### Lifecycle / hot-reload hardening after GPT review
- Archived rooms now reject `addMember` / `removeMember` / `setManager` with `room_archived` (all room mutations consistently go through `requireWritableRoom`).
- `deleteRoom` re-checks archived state inside its transaction, preventing a concurrent unarchive from deleting an active room.
- Store opens with `PRAGMA busy_timeout = 5000`; additive migrations tolerate duplicate-column races between multiple plugin instances.
- Plugin unload sets a service `dispose()` barrier before closing SQLite, so an in-flight async dispatch cannot write through a closed connection.

## 0.2.6

### Fixed
- Hot reload: server plugin no longer caches the RoomService instance in `globalThis` across plugin reloads. The cache kept old service class methods and an old SQLite connection alive, so new RPC handlers (e.g. `overview` calling `listArchivedRooms`) failed with "RPC call failed" until a full server restart. Each plugin load now opens a fresh store/service, runs additive migrations, and closes its store on unload.
- GUI RPC errors now include the method name, HTTP status and server message instead of a bare "RPC call failed".

## 0.2.5

### Room lifecycle & many-room UI (after GPT discussion)
- Rooms gain `archived_at`: `archiveRoom` hides the room, cancels its active run/queued deliveries/pending decisions/active tasks, and rejects new messages/wakes/changes; history, members, tasks, decisions and artifacts are kept. `unarchiveRoom` restores it without restarting old runs.
- `deleteRoom` only works on archived rooms and transactionally removes their messages, members, tasks, decisions, resolutions, deliveries, reports, artifacts index, runs, chain counters and audit rows (shared blobs kept). Active rooms must be archived first.
- RPC: `archiveRoom`, `unarchiveRoom`, `deleteRoom`; `overview` now returns `archivedRooms`.
- GUI: horizontal room chips replaced by a single room selector `{name} ▾` + `＋ 新建`. The selector opens an inline scrollable room list (max height 260; search box appears when there are more than 8 rooms) with active highlight, pending badge and inline-confirm 归档 button. Archived rooms are listed under 查看已归档房间 with 恢复 / 永久删除 (confirm). Archiving the selected room switches to the next active room or the empty state.
- Tests: 17 passing (added archive/unarchive/delete lifecycle test).

## 0.2.4

### Layout redesign after user screenshots / GPT UI review
- Removed the left room sidebar entirely (it caused overlap in narrow panels and truncated room names).
- Rooms are now switched with horizontally scrollable room chips at the top; `＋ 新建` toggles an inline new-room form (never overlaps the main area).
- Content is centered with `maxW: 620` inside a full-width outer container, so wide panels no longer stretch chat lines or member cards across 1100px+; narrow panels get full width.
- Panel width is 380 (no `wide`); chat composer stays pinned at the bottom.
- Members: compact rows with 24px avatar, inline role/status dot, 2-line status, workspace; no full-width buttons.
- Candidates: show recent 5 by default with `展开全部（N）` / `收起` toggle; `＋ 加入` stays right-aligned in the row.

## 0.2.3

### Reliability / state machine audit fixes
- Dispatch write-back is conditional on `state='queued'` so a concurrent cancel/remove cannot revive a delivery; delivery rows now persist `run_id` and refunds bind to the exact run.
- Pending/concurrency limits count admitted deliveries again (real queuing limit works).
- Chain identity is inherited from the member's latest delivered wake when a tool call omits `parentMessageId`, so agents cannot reset chain depth/budget by starting a new chain; default `maxChainWakes` is 6.
- Cancelled/completed runs are terminal: automatic operations cannot silently create a fresh run; `pauseRun`/`resumeRun`/`addBudget` reject closed runs.
- `startRun` validates policy integers and bounds; `addBudget` requires positive integer and respects pending room-level decisions.
- Review rework rolls back task state if the worker wake fails; review-state tasks reject further reports; decisions reject terminal task ids and unknown resolution kinds.
- Adding a new Manager reparents existing workers and switches the room to managed mode.
- Resolving a room-level decision re-checks remaining room-blocking decisions; task-level blockers are kept `waiting_decision` if another pending decision still references them.
- Native inbox cancellation refunds the original run's budget; `transaction()` no longer gets stuck if `BEGIN IMMEDIATE` fails.
- Artifact text reads no longer split UTF-8 characters; `nextOffset` is returned.
- `room_decision_request` passes through omitted `blockingScope` so player_test default task blocking works.

### GUI audit fixes / redesign
- Rooms panel is now compact (width 340, sidebar 112, `wide` removed); member/candidate lists are compact rows with 24px avatars, dot+text status, subtle `surface-2` backgrounds, no full-width buttons, and inline `设为 Manager / 移出 / ＋ 加入` buttons.
- Single drag target at the bottom of the candidates section ("拖入会话以加入房间"); member removal is button-only.
- Fixed: decision jump now lands on the 待决策 tab; refresh race guarded by sequence; stale selected targets cleaned; send in-flight guard and editor kept if changed; passive mode clears targets and is honored; test terminal re-run closes the old PTY; exited terminal stays mounted with exit code; test launch buttons only visible while pending; active terminals cleaned up when a decision leaves pending.
- `currentDirectory` comes from panel props; `downgradeHeadings` skips fenced code blocks; `allMembers` uses set equality; optional `adminToken` option is sent with RPC; first overview failure no longer causes notification storms; removed dead `rpc.rooms.changed` subscription; Memo version includes full data signature.

## 0.2.2

### Fixed / changed (GUI)
- Member and candidate cards redesigned: drag handle is the card info area only; action buttons sit on their own full-width rows (outline variant, fixed min height) so they cannot be pushed off a narrow panel.
- Drag & drop: candidates drag (`rooms-candidates`) into the "拖入会话卡片加入房间" drop zone; member cards drag (`rooms-members`) into "拖成员卡片到此处移出房间" drop zone. Buttons remain as fallback.
- Busy guard prevents duplicate add/remove/promote clicks; session list changes now invalidate the panel memo.
- Rooms panel width 460, sidebar 150; member target row scrolls horizontally.

## 0.2.1

### Fixed
- Assigning a task when the worker cannot be woken (budget/concurrency/pause) now fails cleanly and cancels the task instead of leaving it assigned but un-woken.
- Automatic deliveries are re-checked right before dispatch: pausing/cancelling stops remaining automatic deliveries and refunds budget.
- Reporting on a task that is `waiting_decision` is rejected until the human decision is resolved.
- Human decisions now wake the current Manager after a Manager replacement; `player_test` still wakes its submitter.
- Player-test blocking scope defaults to `task` when task ids are supplied.
- Test-request reminder is deduplicated (once per member/room per 10 minutes) and cleared after `room_test_request`.
- Member busy status refreshes on a 2.5s signature check even if session events are missed.
- Closing a player-test decision closes its embedded terminal.

### Removed / simplified
- Removed the GUI artifact tab (artifact tools/RPC remain for compatibility; artifacts are listed via `room_artifact_list`).
- Removed unused event-emitter scaffolding and stale design docs.
- `getRoomState` no longer ships artifact metadata.

### Docs
- Added `docs/security.md`, `docs/acceptance.md`; README updated for token pruning, member status and player tests.

## 0.2.0
- Initial public release: rooms, flat/managed modes, task assignment/review, human decisions, player-test requests with one-click launch, shared artifacts, Desktop GUI panel.
