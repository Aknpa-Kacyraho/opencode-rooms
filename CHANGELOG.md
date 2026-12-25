# Changelog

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
