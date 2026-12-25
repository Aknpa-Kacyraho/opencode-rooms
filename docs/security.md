# Security model (v0.2.1)

- **Local trust by default.** Management RPCs (`createRoom`, `addMember`, `setManager`, `addBudget`, ...) have no host-verified human identity. Any process with access to the local OpenCode server can call them. Set `OPENCODE_ROOMS_ADMIN_TOKEN` to require a `token` field on those RPCs.
- **Room messages do not grant host permissions.** A peer message is data, not approval. OpenCode's own permission prompts still apply; this plugin never auto-approves them.
- **Role checks are enforced in the service layer.** Tool schema pruning in `context` is for token saving only, not authorization. Workers cannot assign/review tasks or submit ordinary decisions; players tests (`room_test_request`) are allowed for any member.
- **Player-test launch is user-triggered only.** AI cannot execute the prepared command. The GUI shows the full command and working directory; the embedded terminal runs only after the user clicks 开始测试. Closing/rejecting the card closes that terminal.
- **No secrets in room data.** Artifacts and SQLite live under the configured `dataDir` (default `~/.local/share/opencode-rooms`). Avoid pasting secrets into rooms.
- **Containment.** The plugin is not a sandbox. A Worker that already has shell access can read its own workspace and local files; configure OpenCode permissions/agents accordingly.
