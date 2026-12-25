# Acceptance status (v0.2.1)

## Verified

- 16 core unit tests (`npm test`): targeted wake, budget/reservation, chain depth/limit, task reports, review flow, decisions (flat/managed rules, idempotency, departed submitter), player_test payload and single wake, player_test auto-blocking, artifact snapshots, paused-room semantics, concurrent last-wake assignment, policy gate.
- Type checks: server (`npm run typecheck`) and Desktop GUI (`npm run typecheck:gui`).
- Real OpenCode 2.6.7 standalone server (earlier M0): plugin load, RPC, `session.synthetic` wake of a real worker session, worker calling `room_list`/`room_send`, and `session.inbox.delivered` marking the exact delivery.

## Not yet verified in a real Desktop session

- Managed flow end-to-end with three real AI sessions (assign → report → review/rework → done).
- Player-test card with embedded terminal launch and desktop notification on the real Desktop build.
- 30-minute multi-session stress run measuring tokens/model requests before/after pruning.
- Persistence/recovery of an in-flight delivery across a full OpenCode restart.

## Known limitations

- Only OpenCode sessions on the same OpenCode server; no external agents, no cross-machine.
- Human messages default to wake all room members (deliberate product choice; use specific @ targets or 仅记录 to reduce token use).
- Tool schema pruning uses `ctx.session.hook("context")` `event.tools`; confirm it on the installed Desktop build.
- Right-side scrollbar is the host's native scrollbar; not customizable.
