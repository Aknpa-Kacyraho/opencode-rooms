**English** | [简体中文](README.zh-CN.md)

# opencode-rooms

Brings multiple real sessions on the same OpenCode server together into a "room" to collaborate: group chat, targeted @, Manager / Worker division of labor, stage goals and an acceptance loop, an inbox of decisions awaiting you, one-click player-test launch, and on-demand artifact sharing. Ordinary messages are only stored in the database and are never secretly injected into other sessions' context or waste tokens.

Supported environment: **OpenCode V2 / Desktop 2.6.7** (plugin API 2.6.7, Desktop GUI contract 1.22). Currently only the OpenCode runtime is supported; external agent adapters (Codex / Gemini, etc.) are reserved in the data model but not yet implemented.

## Features

- **Rooms**: free mode (equal group chat) or managed mode (experimental: currently only a single layer with 1 Manager + N Workers; multiple Managers / multi-level management are not yet implemented); any member can be set as Manager at any time to switch modes.
- **Messages**: messages you send default to **@all** (all members are woken and respond); you can also @ a specific person, or switch to "Record only" to wake no one. Agents can only target a single member with @ and cannot @all, to prevent spam.
- **Real @ notifications**: mentioned members have a separate `Notify @xxx` line on the message (clickable to jump to the session); `@name` in body text does not pose as a notification.
- **Layered management**:
  - By default, a Worker's completion report wakes the Manager; the Manager reviews with `room_task_review` (approve / send back for rework / cancel)
  - When a human decision is needed, the Manager submits a decision card with options and a recommendation via `room_decision_request`; in a free room without a Manager, any member can submit directly
  - While waiting for your decision, zero model calls are made and no process is suspended; your choice wakes the submitter
  - **Exit management**: "Exit management" on the Members page or "Revoke management" on the Manager row revokes all Managers' management permissions, clears reporting relationships, and returns to free mode; in-progress tasks, ordinary pending decisions, and undelivered automatic wakeups are canceled (pending player tests are kept), while history is preserved
  - **Manager stall fallback**: if more than 3 minutes pass after a Worker reports blocked / completed and the Manager still takes no action, a "Task stalled" pending decision is automatically generated to remind you (you can "Wake Manager to continue" or "Got it, handle later"), preventing everyone from silently resting. If the Manager's wakeup is still queued or was just delivered, no false alarm is raised; if this round's budget is exhausted, an "Auto-wake budget exhausted" pending decision is generated immediately (add 50 more and continue / stop here for now)
- **Stage Orchestrator**:
  - The user gives only one stage goal (such as "a complete Phase 1 demo"); the Manager submits verifiable acceptance criteria with `room_stage_plan`, then breaks down tasks and assigns them to Workers
  - Worker reports → Manager reviews → after all tasks are wrapped up, the Manager must perform a unified integration check and submit the result with `room_stage_check` (each acceptance criterion must provide evidenceRefs that actually exist in this room)
  - **Pass**: the plugin atomically generates a "Stage acceptance" pending decision (confirm acceptance / request further changes); only after you confirm does it become accepted and end the current Run; it never automatically starts the next stage
  - **Fail**: enters the next iteration and continues assigning work; **Blocked**: does not consume an iteration, handles the block first
  - **Auto-relay**: after the Manager ends its turn (the `experimental.idle` hook) or after a Worker report / budget recovery / manual decision / Manager change / Run start, the plugin computes the next obligation from structured state (plan / assign tasks / review / handle blocks / stage check) and wakes the Manager; there is also a low-frequency 30-second safety fallback (only relays when `session.get` confirms the Manager is idle); if the same state gets 2 consecutive automatic wakeups with no substantive progress, it stops and generates a "Manager no progress" pending decision (changing the Manager does not reset the counter)
  - The iteration limit defaults to 5 rounds; reaching the limit generates a "Stage iteration limit reached" pending decision, where you can add 1 round or pause automatic progression (the stage card at the top of "Decisions" on the Members page offers "Continue automatic progression"); while a stage is awaiting acceptance, tasks, acceptance criteria, and artifact publishing are frozen
- **Player-test loop**: when any member needs you to play / look / listen / manually confirm, it must submit a "Pending player test" card via `room_test_request`, specifying the goal, preparation, steps, expectations, and a ready launch method (command / URL / file). In the GUI, clicking "Start test" runs the command directly in the embedded terminal, and only clicking "Pass / Issue" wakes the AI to continue.
- **Budgets and loop prevention**: each run defaults to 8 automatic wakeups (1 reserved for the Manager), a single task chain has at most 3 levels / 6 wakeups, a single Worker has one active task, and rework is capped at 2 rounds; quota and pause are controlled by a single "Auto-wake" button in the room header.
- **Token saving**: ordinary sessions that are not room members cannot see any `room_*` tools; members only see tools available for their role (Workers cannot see assign/review/decision tools); the system brief keeps only minimal rules and no longer injects dynamic information such as member lists, workspace paths, or budget counts every time (instead, query on demand with `room_members` / `room_tasks`).
- **Artifact sharing (tools/RPC)**: content-addressed (sha256) snapshots; messages carry only references; chunked reads on demand; publishing wakes no one. The GUI has no separate artifacts page for now, to avoid redundant UI.
- **Chat room UI**: consecutive messages grouped, avatars, bold senders, highlighted notification lines, auto-follow bottom / one-click back to bottom, background refresh, decision badges, Toast + desktop notifications.
- **Auditable delivery**: every wakeup records `deliveries` (`human_manual` / `human_decision` / `auto:manager` / `auto:worker`), with status updated precisely from native `session.inbox.delivered` events.

## Installation

```bash
git clone https://github.com/Aknpa-Kacyraho/opencode-rooms.git
cd opencode-rooms
npm install
```

Then add the local plugin in the OpenCode configuration `opencode.jsonc` (global `~/.config/opencode/opencode.jsonc` or project configuration):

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

> Windows path example: `"package": "D:/Works/opencode-rooms"`.

After restarting or reloading OpenCode Desktop, allow the following in the plugin confirmation dialog:

- `server-rpc` (calls the plugin's own RPC)
- `terminal` (only used by "Start test" to run AI-prepared test commands in the panel's embedded terminal; if denied, it automatically falls back to copying the command)
- `process` (only used by "Open file" to launch test programs/executables outside the workspace; if denied, it falls back to locating in the file manager or copying the path)

Then open any session and open **Rooms** in the sidebar tab, or use the `/rooms` command.

## Usage

1. **Create a room**: enter the room name on the left, and choose free / managed mode.
2. **Add members**: on the "Members" page click "Add", or drag sessions from the list into the room. In a managed room, the first member added automatically becomes Manager; in a free room you can click "Set as Manager" on anyone at any time.
3. **Auto-wake button** (the only switch in the room header):
   - Off: click to start the current round's run
   - On: click to pause new automatic wakeups and task assignments
   - Budget paused: click to add quota and resume
   - Awaiting your decision: go to the "Decisions" page to handle it first
4. **Group chat**: send without selecting an @ target = send to everyone; you can also click to select specific members; or enable "Record only (no wake)".
5. **Decisions / Pending player tests**: the "Decisions" button at the top of the room jumps there; cards support choosing an option, continuing with the recommendation, or rejecting; test cards support one-click launch in the embedded terminal.
6. **Click to jump**: message senders, @ names in notifications, member names, and candidate session names are all clickable to open the corresponding session.

### Recommended Workflow for Managed Mode

1. Create a managed room and add 3 sessions: the first automatically becomes Manager, the rest Workers.
2. Tell the Manager the goal in its own session (for example, "I want a complete Phase 1 demo"); it receives the system brief and knows its role, member list, memberId, workspace, and current stage.
3. The Manager submits the goal and verifiable acceptance criteria with `room_stage_plan`; the system automatically creates/resumes the current round's Run.
4. The Manager assigns tasks with `room_task_assign` (writing goals, acceptance criteria, allowed scope, and prohibitions).
5. Workers execute and report with `room_task_report`; completed / blocked / decision_needed wakes the Manager. The Manager reviews with `room_task_review` and asks you with `room_decision_request`.
6. After all tasks are wrapped up, the plugin automatically relays a reminder to the Manager to do a unified integration check; the Manager submits the result with `room_stage_check(verdict, criteriaResults, evidenceRefs, integrationSummary, stageRevision)`.
7. On pass, you see a stage acceptance card in "Decisions" (with a stage progress card at the top); click "Confirm acceptance" to end the round, or "Request further changes" to enter the next round. When you need to verify on the real machine, any member can submit directly with `room_test_request`.

## Tools (`room_*` namespace, permission action: `rooms`)

| Tool | Purpose |
| --- | --- |
| `room_list` | List the rooms you have joined and your role |
| `room_members` | Room members, roles, workspaces, and running status |
| `room_read` | Read room message history on demand |
| `room_send` | Send a message; `targetMemberIds` specifies members to wake (agents: at most one per call) |
| `room_status` | Passive progress update; wakes no one |
| `room_tasks` / `room_task_get` | View tasks, reports, and current stage / most recent stage check |
| `room_task_assign` | Manager assigns a task (notifies the Manager on completion by default) |
| `room_task_report` | Worker report: progress / checkpoint / completed / blocked / decision_needed / critical_incident |
| `room_task_review` | Manager review: approve / rework / cancel |
| `room_stage_plan` | Root Manager creates/plans a stage: submit the goal and verifiable acceptance criteria (frozen once execution starts) |
| `room_stage_check` | Root Manager submits the unified integration check: pass / fail / blocked + evidence for each acceptance criterion and `stageRevision`; pass atomically generates the human acceptance decision |
| `room_decision_request` | Submit a human decision (requires a Manager, or a free room without a Manager) |
| `room_test_request` | Submit a player test request (any member, including Workers in a managed room) |
| `room_decision_read` | Read decisions and results |
| `room_artifact_publish` / `room_artifact_list` / `room_artifact_read` | Publish / list / read shared artifacts in chunks on demand |

### RPC (`rooms`)

`overview`, `getRoomState`, `createRoom`, `deleteRoom`, `archiveRoom`, `unarchiveRoom`, `addMember`, `removeMember`, `setManager`, `setRoomMode`, `startStage`, `resumeStage`, `startRun`, `pauseRun`, `resumeRun`, `addBudget`, `cancelRun`, `sendHumanMessage`, `listDecisions`, `resolveDecision`.

## When There Are Many Rooms

- The top only shows the current room selector `{Room name} ▾` + `＋ New`, no longer stacking room chips horizontally.
- Click the selector to expand an inline room list (max height 260, scrollable; a search box appears when there are more than 8 rooms); the current room is highlighted, and clicking a name switches to it.
- Each row can be **archived** (inline confirmation): archiving keeps history/members/tasks/decisions but no further messages can be sent or wakeups made; active runs/pending decisions/tasks are safely canceled. Archived rooms are under "View archived rooms" at the bottom of the list and can be **restored**.
- Archived rooms can be **permanently deleted** (second confirmation; a transactional cascade deletes the room's messages, members, tasks, decisions, and artifact index; shared blobs are not deleted for now). Active rooms must be archived before permanent deletion.

## Data and Configuration

- SQLite: `<dataDir>/rooms.sqlite` (default `~/.local/share/opencode-rooms`, overridable with `options.dataDir` or the environment variable `OPENCODE_ROOMS_DATA`)
- Artifact snapshots: `<dataDir>/artifacts/blobs/<sha256>`
- `OPENCODE_ROOMS_ADMIN_TOKEN`: when set, admin RPCs must include a `token` field; when unset, single-machine local trust mode is used.
- Permissions: `allow` / `ask` / `deny` rules can be configured for the `rooms` action.

## Development and Verification

```bash
npm test            # node:test core tests (36 items)
npm run typecheck   # server-side type check
npm run typecheck:gui
```

Core logic lives in `src/service.ts` (does not depend on the OpenCode API), the OpenCode adapter in `src/index.ts` + `src/adapter-opencode.ts`, and the GUI panel in `gui/init.ts`.

## Changelog and Acceptance Records

- [CHANGELOG.md](./CHANGELOG.md)
- [docs/security.md](./docs/security.md) · [docs/acceptance.md](./docs/acceptance.md)

## Security Boundaries and Known Limitations

- **Human-only RPCs currently use a single-machine local trust model**: processes under the same account can call them; an Agent with shell permission could theoretically bypass room roles to call admin RPCs. For strong isolation, configure `OPENCODE_ROOMS_ADMIN_TOKEN` and restrict Agent permissions.
- The Manager does not automatically switch its host Agent to read-only; whether the Manager only plans is up to you.
- Messages do not grant host permissions: native permission dialogs are still shown by OpenCode itself, and group chat never auto-approves.
- Waiting for tests / decisions consumes no model calls; however, whether the model follows "must submit a test request" still depends on it following the system brief; when it misses, simply remind it to use `room_test_request`.
- Delivery receipts depend on native `session.inbox.delivered` events; in rare cases they may remain at `admitted`.
- GUI auto-refresh polls every 2.5 seconds; the right scrollbar uses the native Desktop scrollbar and cannot be styled.
- Only supports `opencode` sessions within the same OpenCode Server; cross-machine, external Agents (Codex / Gemini), copying files into the workspace (materialize), multi-level management / multiple Managers are not yet implemented (currently only a single Manager + flat Workers).
- Stage auto-relay depends on OpenCode's `session.hook("experimental.idle")`; the plugin validates acceptance structure, evidence reference existence, open tasks/decisions, and version freezing, but cannot prove the AI's test conclusions are actually correct; final acceptance is still confirmed by you. Real multi-session long-running stress testing has not yet been completed.

## License

MIT
