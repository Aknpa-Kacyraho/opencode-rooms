import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { FakeAdapter } from "../src/adapter.ts"
import { evaluateAction } from "../src/policy.ts"
import { RoomService } from "../src/service.ts"
import { RoomStore } from "../src/store.ts"
import { DEFAULT_POLICY } from "../src/types.ts"

async function setup() {
  const dir = mkdtempSync(join(tmpdir(), "opencode-rooms-test-"))
  const store = await RoomStore.open(join(dir, "rooms.sqlite"))
  const adapter = new FakeAdapter()
  let tick = 1000
  const service = new RoomService(store, adapter, {
    artifactsDir: join(dir, "artifacts"),
    now: () => ++tick,
    policy: { maxPendingPerSession: 99, maxConcurrentWakes: 99 },
  })
  const cleanup = () => {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
  return { dir, store, adapter, service, cleanup }
}

test("room state includes only the newest 100 deliveries without truncating the full history", async () => {
  const t = await setup()
  try {
    const { room, workerA } = await managedRoom(t.service)
    for (let i = 1; i <= 105; i++) {
      t.store.run(
        "INSERT INTO deliveries (id, room_id, member_id, target_session_id, reason, state, created_at, updated_at) VALUES (?, ?, ?, ?, 'mention', 'delivered', ?, ?)",
        String(i), room.id, workerA.id, workerA.agent.sessionId, i, i,
      )
    }
    const history = t.service.listDeliveries(room.id)
    assert.ok(history.length >= 105)
    assert.deepEqual(t.service.getRoomState(room.id).deliveries, history.slice(0, 100))
  } finally {
    t.cleanup()
  }
})

test("message windows preserve insertion order at identical timestamps", async () => {
  const t = await setup()
  try {
    const room = await t.service.createRoom({ name: "history", mode: "flat" })
    for (const text of ["first", "second", "third"]) {
      await t.service.sendMessage({ roomId: room.id, senderKind: "human", text, passive: true })
    }
    t.store.run("UPDATE messages SET created_at = 42 WHERE room_id = ?", room.id)
    const window = (since?: number) => t.service.listMessages(room.id, { since, limit: 2 }).map(m => m.text)
    assert.deepEqual(window(), ["second", "third"])
    assert.deepEqual(window(0), ["first", "second"])
    assert.deepEqual(window(42), [])
  } finally {
    t.cleanup()
  }
})

async function managedRoom(service: RoomService) {
  const room = await service.createRoom({ name: "project", mode: "managed", objective: "ship it" })
  const manager = await service.addMember(room.id, { runtime: "opencode", sessionId: "ses_manager" }, { role: "manager", name: "manager" })
  const workerA = await service.addMember(room.id, { runtime: "opencode", sessionId: "ses_a" }, { role: "worker", name: "artist" })
  const workerB = await service.addMember(room.id, { runtime: "opencode", sessionId: "ses_b" }, { role: "worker", name: "designer" })
  const run = service.startRun(room.id, "v1")
  return { room, manager, workerA, workerB, run }
}

async function stagedRoom(
  t: Awaited<ReturnType<typeof setup>>,
  criteria: Array<{ id?: string; description: string; required?: boolean }> = [{ id: "c1", description: "playable demo", required: true }],
  maxIterations = 5,
) {
  const base = await managedRoom(t.service)
  const planned = await t.service.stagePlan({
    roomId: base.room.id,
    managerMemberId: base.manager.id,
    goal: "complete phase 1 demo",
    criteria,
    maxIterations,
  })
  return { ...base, stage: planned.stage }
}

test("flat room: only targeted members are woken; agent cannot @all", async () => {
  const t = await setup()
  try {
    const room = await t.service.createRoom({ name: "free", mode: "flat" })
    const a = await t.service.addMember(room.id, { runtime: "opencode", sessionId: "ses_a" }, { name: "A" })
    const b = await t.service.addMember(room.id, { runtime: "opencode", sessionId: "ses_b" }, { name: "B" })
    const c = await t.service.addMember(room.id, { runtime: "opencode", sessionId: "ses_c" }, { name: "C" })
    t.service.startRun(room.id, "chat")

    const post = await t.service.sendMessage({ roomId: room.id, senderKind: "member", senderMemberId: a.id, text: "hello room" })
    assert.equal(post.deliveries.queued, 0)
    assert.equal(t.adapter.delivered.length, 0)

    const mention = await t.service.sendMessage({ roomId: room.id, senderKind: "member", senderMemberId: a.id, text: "please check", targets: [b.id] })
    assert.equal(mention.deliveries.queued, 1)
    assert.equal(t.adapter.delivered.length, 1)
    assert.equal(t.adapter.delivered[0].member.id, b.id)
    assert.equal(t.adapter.delivered[0].delivery, "queue")
    assert.equal(t.adapter.delivered[0].metadata.roomId, room.id)

    await assert.rejects(
      () => t.service.sendMessage({ roomId: room.id, senderKind: "member", senderMemberId: a.id, text: "all", targets: [b.id, c.id] }),
      /mention_all_forbidden/,
    )

    // Human can mention everyone; human wakes do not consume the auto-wake budget.
    const runBefore = t.service.getActiveRun(room.id)!
    const human = await t.service.sendMessage({ roomId: room.id, senderKind: "human", text: "all hands", targets: [a.id, b.id, c.id] })
    assert.equal(human.deliveries.queued, 3)
    assert.equal(t.service.getActiveRun(room.id)!.usedWakes, runBefore.usedWakes)

    // A human speaking without picking targets defaults to @all: everyone hears it.
    const broadcast = await t.service.sendMessage({ roomId: room.id, senderKind: "human", text: "everyone please note this", allowMentionAll: true })
    assert.equal(broadcast.deliveries.queued, 3)
    assert.deepEqual([...broadcast.message.targets].sort(), [a.id, b.id, c.id].sort())
    assert.equal(t.adapter.delivered.length, 7)

    // ...unless it is explicitly a passive note (recorded, wakes nobody).
    const silent = await t.service.sendMessage({ roomId: room.id, senderKind: "human", text: "fyi only", allowMentionAll: true, passive: true })
    assert.equal(silent.deliveries.queued, 0)
    assert.equal(t.adapter.delivered.length, 7)
  } finally {
    t.cleanup()
  }
})

test("auto-wake has no budget pause: legacy maxAutoWakes never blocks, pause/resume always works", async () => {
  const t = await setup()
  try {
    const { room, manager, workerA } = await managedRoom(t.service)
    const run = t.service.getActiveRun(room.id)!
    // Emulate a legacy low budget value; it must no longer cap or pause auto wakes.
    t.store.run("UPDATE runs SET max_auto_wakes = 1, reserved_wakes = 0, max_chain_wakes = 10 WHERE id = ?", run.id)
    for (let i = 0; i < 5; i++) {
      const sent = await t.service.sendMessage({
        roomId: room.id,
        senderKind: "member",
        senderMemberId: manager.id,
        text: `ping ${i}`,
        targets: [workerA.id],
      })
      assert.equal(sent.deliveries.queued, 1)
    }
    const active = t.service.getActiveRun(room.id)!
    assert.equal(active.state, "running")
    assert.equal(active.usedWakes, 5)
    assert.equal(t.service.listDecisions({ roomId: room.id, state: "pending" }).some((d) => d.title === "自动唤醒预算耗尽"), false)
    t.service.pauseRun(run.id)
    assert.equal(t.service.resumeRun(run.id).state, "running")
  } finally {
    t.cleanup()
  }
})

test("managed room: task reports wake manager only when needed; decisions pause without model calls", async () => {
  const t = await setup()
  try {
    const { room, manager, workerA, workerB } = await managedRoom(t.service)
    const assigned = await t.service.assignTask({
      roomId: room.id,
      managerMemberId: manager.id,
      workerMemberId: workerA.id,
      objective: "paint vista",
      acceptanceCriteria: ["4 screenshots"],
      completionMode: "passive",
    })
    const wakeCountAfterAssign = t.adapter.delivered.length
    assert.equal(wakeCountAfterAssign, 1)

    const p = await t.service.reportTask({ taskId: assigned.task.id, workerMemberId: workerA.id, type: "progress", text: "halfway" })
    assert.equal(p.deliveries.queued, 0)
    assert.equal(t.adapter.delivered.length, wakeCountAfterAssign)

    const blocked = await t.service.reportTask({ taskId: assigned.task.id, workerMemberId: workerA.id, type: "blocked", text: "need wider area" })
    assert.equal(blocked.deliveries.queued, 1)
    assert.equal(blocked.task.state, "blocked")
    assert.equal(t.adapter.delivered.at(-1)!.member.id, manager.id)

    const c = await t.service.reportTask({ taskId: assigned.task.id, workerMemberId: workerA.id, type: "completed", text: "done" })
    assert.equal(c.deliveries.queued, 0) // passive completion
    assert.equal(c.task.state, "review")
    // Reporting again while in review is rejected.
    await assert.rejects(
      () => t.service.reportTask({ taskId: assigned.task.id, workerMemberId: workerA.id, type: "progress", text: "oops" }),
      /task_in_review/,
    )

    // Worker cannot issue a human decision request.
    await assert.rejects(
      () =>
        t.service.requestDecision({
          roomId: room.id,
          managerMemberId: workerA.id,
          category: "scope_change",
          title: "x",
          summary: "y",
          reasonForEscalation: "z",
          options: [{ id: "a", label: "A", description: "a" }],
        }),
      /forbidden/,
    )

    const callsBeforeDecision = t.adapter.delivered.length
    const decision = await t.service.requestDecision({
      roomId: room.id,
      managerMemberId: manager.id,
      category: "scope_change",
      title: "Expand the vista area?",
      summary: "Artist wants a larger validation area.",
      reasonForEscalation: "Current approved scope is limited to vista_high.",
      impactIfDeferred: "Art work waits.",
      options: [
        { id: "keep", label: "Keep scope", description: "Continue within current scope", recommended: true },
        { id: "expand", label: "Expand area", description: "Requires new scope approval" },
      ],
      taskIds: [assigned.task.id],
      blockingScope: "task",
    })
    assert.equal(decision.state, "pending")
    assert.equal(decision.recommendedOptionId, "keep")
    assert.equal(t.service.getTask(assigned.task.id).state, "waiting_decision")
    assert.equal(t.adapter.delivered.length, callsBeforeDecision, "waiting for a human must not call any model")

    const resolved = await t.service.resolveDecision({
      decisionId: decision.id,
      kind: "select_option",
      selectedOptionId: "keep",
      idempotencyKey: "click-1",
    })
    assert.equal(resolved.duplicate, false)
    assert.equal(resolved.decision.state, "approved")
    assert.equal(resolved.deliveries.queued, 2, "manager and the unblocked worker are both woken")
    assert.deepEqual(
      [t.adapter.delivered.at(-2)!.member.id, t.adapter.delivered.at(-1)!.member.id].sort(),
      [manager.id, workerA.id].sort(),
    )
    assert.equal(t.service.getTask(assigned.task.id).state, "assigned")

    // Double click / retry with the same idempotency key does not wake again.
    const dup = await t.service.resolveDecision({
      decisionId: decision.id,
      kind: "select_option",
      selectedOptionId: "keep",
      idempotencyKey: "click-1",
    })
    assert.equal(dup.duplicate, true)
    assert.equal(dup.deliveries.queued, 0)
    assert.equal(t.adapter.delivered.filter((d) => d.metadata.messageId === dup.resolution.id).length, 0)
    void workerB
  } finally {
    t.cleanup()
  }
})

test("decision resolution wakes manager even with legacy low max_auto_wakes", async () => {
  const t = await setup()
  try {
    const { room, manager, workerA } = await managedRoom(t.service)
    const run = t.service.getActiveRun(room.id)!
    t.store.run("UPDATE runs SET max_auto_wakes = 2, reserved_wakes = 1 WHERE id = ?", run.id)
    await t.service.assignTask({ roomId: room.id, managerMemberId: manager.id, workerMemberId: workerA.id, objective: "x" })
    await t.service.reportTask({ taskId: t.service.listTasks(room.id)[0].id, workerMemberId: workerA.id, type: "blocked", text: "stuck" })
    assert.equal(t.service.getActiveRun(room.id)!.usedWakes, 2)
    assert.equal(t.service.getActiveRun(room.id)!.state, "running")
    const decision = await t.service.requestDecision({
      roomId: room.id,
      managerMemberId: manager.id,
      category: "direction",
      title: "Which route?",
      summary: "s",
      reasonForEscalation: "r",
      options: [{ id: "a", label: "A", description: "a" }],
      blockingScope: "room",
    })
    const before = t.adapter.delivered.length
    const res = await t.service.resolveDecision({ decisionId: decision.id, kind: "continue", idempotencyKey: "k" })
    assert.equal(res.deliveries.queued, 1)
    assert.equal(t.adapter.delivered.length, before + 1)
    assert.equal(res.decision.state, "approved")
  } finally {
    t.cleanup()
  }
})

test("removing a member cancels pending deliveries and revokes future access", async () => {
  const t = await setup()
  try {
    const { room, workerA, manager, workerB } = await managedRoom(t.service)
    t.store.run("UPDATE runs SET max_concurrent_wakes = 10 WHERE room_id = ?", room.id)
    const artifact = await t.service.publishArtifact({ roomId: room.id, publisherMemberId: workerA.id, name: "report.md", mimeType: "text/markdown", content: "# hello" })
    const readOk = t.service.readArtifact({ artifactId: artifact.artifact.id, memberId: workerB.id })
    assert.equal(readOk.text, "# hello")

    const sent = await t.service.sendMessage({ roomId: room.id, senderKind: "member", senderMemberId: manager.id, text: "pie", targets: [workerA.id] })
    assert.equal(sent.deliveries.queued, 1)
    const removed = await t.service.removeMember(room.id, workerA.id)
    assert.equal(removed.member.leftAt !== null, true)
    assert.ok(removed.cancelledDeliveries >= 1)
    assert.throws(() => t.service.readArtifact({ artifactId: artifact.artifact.id, memberId: workerA.id }), /member_inactive/)
    await assert.rejects(
      () => t.service.sendMessage({ roomId: room.id, senderKind: "member", senderMemberId: manager.id, text: "still there?", targets: [workerA.id] }),
      /member_inactive/,
    )
    // Re-joining creates a new membership epoch; old messages cannot target the old id.
    const rejoined = await t.service.addMember(room.id, workerA.agent, { name: "artist" })
    assert.ok(rejoined.membershipEpoch > removed.member.membershipEpoch)
    assert.notEqual(rejoined.id, workerA.id)
  } finally {
    t.cleanup()
  }
})

test("setManager transfers role and revokes the old manager's ability to assign", async () => {
  const t = await setup()
  try {
    const { room, manager, workerA } = await managedRoom(t.service)
    const { manager: newManager, room: updated } = await t.service.setManager(room.id, workerA.id)
    assert.equal(newManager.role, "manager")
    assert.equal(updated.rootManagerMemberId, workerA.id)
    assert.ok(updated.hierarchyVersion >= 2)
    assert.equal(t.service.listMembers(room.id).find((m) => m.id === manager.id)!.role, "worker")
    await assert.rejects(
      () => t.service.assignTask({ roomId: room.id, managerMemberId: manager.id, workerMemberId: workerA.id, objective: "nope" }),
      /forbidden/,
    )
    // A decision submitted by the old Manager wakes the current Manager when resolved.
    const decision = await t.service.requestDecision({
      roomId: room.id,
      managerMemberId: workerA.id,
      category: "direction",
      title: "New manager asks",
      summary: "s",
      reasonForEscalation: "r",
      options: [{ id: "a", label: "A", description: "a" }],
    })
    const before = t.adapter.delivered.length
    const resolved = await t.service.resolveDecision({ decisionId: decision.id, kind: "continue", idempotencyKey: "new-mgr" })
    assert.equal(resolved.deliveries.queued, 1)
    assert.equal(t.adapter.delivered.length, before + 1)
    assert.equal(t.adapter.delivered.at(-1)!.member.id, workerA.id)
  } finally {
    t.cleanup()
  }
})

test("artifacts: publish stores a snapshot and never wakes members; read is member-only", async () => {
  const t = await setup()
  try {
    const { room, workerA, workerB } = await managedRoom(t.service)
    const before = t.adapter.delivered.length
    const content = "x".repeat(10000)
    const pub = await t.service.publishArtifact({ roomId: room.id, publisherMemberId: workerA.id, name: "test.log", mimeType: "text/plain", content, description: "integration log" })
    assert.equal(t.adapter.delivered.length, before)
    assert.equal(pub.artifact.sizeBytes, 10000)
    assert.match(pub.artifact.sha256, /^[0-9a-f]{64}$/)
    assert.equal(pub.message.artifactRefs[0], pub.artifact.id)
    const list = t.service.listArtifacts(room.id, workerB.id)
    assert.equal(list.length, 1)
    const chunk = t.service.readArtifact({ artifactId: pub.artifact.id, memberId: workerB.id, offset: 0, limit: 100 })
    assert.equal(chunk.text.length, 100)
    assert.equal(chunk.totalBytes, 10000)
    assert.throws(() => t.service.readArtifact({ artifactId: pub.artifact.id, memberId: "mem_stranger" }), /member_not_found/)
  } finally {
    t.cleanup()
  }
})

test("notify_manager completion wakes manager; chain depth and chain budget are enforced", async () => {
  const t = await setup()
  try {
    const { room, manager, workerA } = await managedRoom(t.service)
    const assigned = await t.service.assignTask({
      roomId: room.id,
      managerMemberId: manager.id,
      workerMemberId: workerA.id,
      objective: "deliver",
    })
    assert.equal(assigned.task.completionMode, "notify_manager", "completion notifies the manager by default")
    const before = t.adapter.delivered.length
    const done = await t.service.reportTask({ taskId: assigned.task.id, workerMemberId: workerA.id, type: "completed", text: "finished" })
    assert.equal(done.deliveries.queued, 1)
    assert.equal(t.adapter.delivered.length, before + 1)
    assert.equal(t.adapter.delivered.at(-1)!.member.id, manager.id)
    assert.equal(done.task.state, "review")

    // Build a chain deeper than maxChainDepth=3; the 4th hop must be skipped.
    const run = t.service.getActiveRun(room.id)!
    t.store.run("UPDATE runs SET max_chain_wakes = 2 WHERE id = ?", run.id)
    const c = await t.service.sendMessage({ roomId: room.id, senderKind: "member", senderMemberId: workerA.id, text: "hop 0", targets: [manager.id], expectsReply: "yes", chainId: "chain_test" })
    assert.equal(c.deliveries.queued, 1)
    const c2 = await t.service.sendMessage({
      roomId: room.id,
      senderKind: "member",
      senderMemberId: manager.id,
      text: "hop 1",
      targets: [workerA.id],
      expectsReply: "yes",
      parentMessageId: c.message.id,
    })
    assert.equal(c2.deliveries.queued, 1)
    const c3 = await t.service.sendMessage({
      roomId: room.id,
      senderKind: "member",
      senderMemberId: workerA.id,
      text: "hop 2",
      targets: [manager.id],
      expectsReply: "yes",
      parentMessageId: c2.message.id,
    })
    assert.equal(c3.deliveries.queued, 0)
    assert.equal(c3.deliveries.skipped[0].reason, "chain_budget_exhausted")
  } finally {
    t.cleanup()
  }
})

test("delivery receipt: admitted until the exact native inbox item is delivered", async () => {
  const t = await setup()
  try {
    const { room, workerA } = await managedRoom(t.service)
    const sent = await t.service.sendMessage({ roomId: room.id, senderKind: "human", text: "ping", targets: [workerA.id] })
    assert.equal(sent.deliveries.queued, 1)
    const delivery = t.service.listDeliveries(room.id)[0]
    assert.equal(delivery.state, "admitted")
    assert.equal(delivery.reason, "human_manual")
    assert.ok(delivery.externalMessageId)
    // A different inbox item must not mark this delivery.
    assert.equal(t.service.markDeliveredByInbox(workerA.agent.sessionId, "fake_other"), 0)
    assert.equal(t.service.listDeliveries(room.id)[0].state, "admitted")
    assert.equal(t.service.markDeliveredByInbox(workerA.agent.sessionId, delivery.externalMessageId!), 1)
    assert.equal(t.service.listDeliveries(room.id)[0].state, "delivered")
    // Marking again is a no-op.
    assert.equal(t.service.markDeliveredByInbox(workerA.agent.sessionId, delivery.externalMessageId!), 0)
  } finally {
    t.cleanup()
  }
})

test("paused room: resolving a decision wakes the manager but does not resume automatic worker scheduling", async () => {
  const t = await setup()
  try {
    const { room, manager, workerA } = await managedRoom(t.service)
    const assigned = await t.service.assignTask({ roomId: room.id, managerMemberId: manager.id, workerMemberId: workerA.id, objective: "x" })
    t.store.run("UPDATE tasks SET state = 'done' WHERE id = ?", assigned.task.id)
    const decision = await t.service.requestDecision({
      roomId: room.id,
      managerMemberId: manager.id,
      category: "direction",
      title: "Which route?",
      summary: "s",
      reasonForEscalation: "r",
      options: [{ id: "a", label: "A", description: "a" }],
      blockingScope: "room",
    })
    const run = t.service.getActiveRun(room.id)!
    assert.equal(run.state, "waiting_decision")
    t.service.pauseRun(run.id)
    const res = await t.service.resolveDecision({ decisionId: decision.id, kind: "continue", idempotencyKey: "pause-1" })
    assert.equal(res.deliveries.queued, 1)
    assert.equal(t.service.listDeliveries(room.id)[0].reason, "human_decision")
    assert.equal(t.service.getRun(run.id).state, "paused", "approving a decision must not unpause the run")
    await assert.rejects(
      () => t.service.assignTask({ roomId: room.id, managerMemberId: manager.id, workerMemberId: workerA.id, objective: "should fail while paused" }),
      /run_not_running/,
    )
    // A new room-blocking decision in a paused room must not overwrite paused with waiting_decision.
    const d2 = await t.service.requestDecision({
      roomId: room.id,
      managerMemberId: manager.id,
      category: "budget",
      title: "More budget?",
      summary: "s",
      reasonForEscalation: "r",
      options: [{ id: "no", label: "No", description: "no" }],
      blockingScope: "room",
    })
    assert.equal(t.service.getRun(run.id).state, "paused")
    await t.service.resolveDecision({ decisionId: d2.id, kind: "select_option", selectedOptionId: "no", idempotencyKey: "pause-2" })
    assert.equal(t.service.getRun(run.id).state, "paused")
  } finally {
    t.cleanup()
  }
})

test("concurrent assignments competing for the concurrency limit: only one is queued", async () => {
  const t = await setup()
  try {
    const { room, manager, workerA, workerB } = await managedRoom(t.service)
    const run = t.service.getActiveRun(room.id)!
    t.store.run("UPDATE runs SET max_concurrent_wakes = 1, max_chain_wakes = 10 WHERE id = ?", run.id)
    const results = await Promise.allSettled([
      t.service.assignTask({ roomId: room.id, managerMemberId: manager.id, workerMemberId: workerA.id, objective: "A" }),
      t.service.assignTask({ roomId: room.id, managerMemberId: manager.id, workerMemberId: workerB.id, objective: "B" }),
    ])
    const fulfilled = results.filter((r) => r.status === "fulfilled") as PromiseFulfilledResult<Awaited<ReturnType<typeof t.service.assignTask>>>[]
    const rejected = results.filter((r) => r.status === "rejected")
    assert.equal(fulfilled.length, 1)
    assert.equal(rejected.length, 1)
    assert.equal(fulfilled[0].value.deliveries.queued, 1)
    assert.match(String((rejected[0] as PromiseRejectedResult).reason), /concurrency_limit/)
    assert.equal(t.adapter.delivered.length, 1)
    assert.equal(t.service.getActiveRun(room.id)!.usedWakes, 1)
  } finally {
    t.cleanup()
  }
})

test("decisions: flat room without a Manager lets any member submit; once a Manager exists, only the Manager may", async () => {
  const t = await setup()
  try {
    const room = await t.service.createRoom({ name: "flat decisions", mode: "flat" })
    const a = await t.service.addMember(room.id, { runtime: "opencode", sessionId: "ses_fa" }, { name: "A" })
    const b = await t.service.addMember(room.id, { runtime: "opencode", sessionId: "ses_fb" }, { name: "B" })
    t.service.startRun(room.id, "flat work")

    const d1 = await t.service.requestDecision({
      roomId: room.id,
      managerMemberId: a.id,
      category: "direction",
      title: "A asks the human",
      summary: "s",
      reasonForEscalation: "r",
      options: [
        { id: "x", label: "X", description: "x", recommended: true },
        { id: "y", label: "Y", description: "y" },
      ],
    })
    assert.equal(d1.state, "pending")
    assert.equal(d1.submittedByManagerId, a.id)
    const before = t.adapter.delivered.length
    const res = await t.service.resolveDecision({ decisionId: d1.id, kind: "continue", idempotencyKey: "flat-1" })
    assert.equal(res.deliveries.queued, 1)
    assert.equal(t.adapter.delivered.length, before + 1)
    assert.equal(t.adapter.delivered.at(-1)!.member.id, a.id)

    // Promoting B to Manager turns the room managed; A can no longer submit directly.
    await t.service.setManager(room.id, b.id)
    await assert.rejects(
      () =>
        t.service.requestDecision({
          roomId: room.id,
          managerMemberId: a.id,
          category: "direction",
          title: "A must not bypass the Manager",
          summary: "s",
          reasonForEscalation: "r",
          options: [{ id: "x", label: "X", description: "x" }],
        }),
      /forbidden/,
    )
    const d2 = await t.service.requestDecision({
      roomId: room.id,
      managerMemberId: b.id,
      category: "direction",
      title: "B as Manager asks the human",
      summary: "s",
      reasonForEscalation: "r",
      options: [{ id: "x", label: "X", description: "x" }],
    })
    assert.equal(d2.state, "pending")
  } finally {
    t.cleanup()
  }
})

test("resolveDecision: idempotency key cannot be reused for another decision; a departed submitter does not broadcast", async () => {
  const t = await setup()
  try {
    const room = await t.service.createRoom({ name: "edge cases", mode: "flat" })
    const a = await t.service.addMember(room.id, { runtime: "opencode", sessionId: "ses_ea" }, { name: "A" })
    const b = await t.service.addMember(room.id, { runtime: "opencode", sessionId: "ses_eb" }, { name: "B" })
    t.service.startRun(room.id, "work")
    const d1 = await t.service.requestDecision({
      roomId: room.id,
      managerMemberId: a.id,
      category: "direction",
      title: "D1",
      summary: "s",
      reasonForEscalation: "r",
      options: [{ id: "x", label: "X", description: "x" }],
    })
    await t.service.resolveDecision({ decisionId: d1.id, kind: "continue", idempotencyKey: "same-key" })
    const d2 = await t.service.requestDecision({
      roomId: room.id,
      managerMemberId: a.id,
      category: "direction",
      title: "D2",
      summary: "s",
      reasonForEscalation: "r",
      options: [{ id: "x", label: "X", description: "x" }],
    })
    await assert.rejects(
      () => t.service.resolveDecision({ decisionId: d2.id, kind: "continue", idempotencyKey: "same-key" }),
      /idempotency_conflict/,
    )
    await t.service.removeMember(room.id, a.id)
    const deliveredBefore = t.adapter.delivered.length
    const res = await t.service.resolveDecision({ decisionId: d2.id, kind: "continue", idempotencyKey: "d2-key" })
    assert.equal(res.decision.state, "approved")
    assert.equal(res.deliveries.queued, 0)
    assert.equal(t.adapter.delivered.length, deliveredBefore, "must not fall back to @all when the submitter left")
    void b
  } finally {
    t.cleanup()
  }
})

test("managed review flow: completed wakes manager, approve frees the worker, rework wakes the worker", async () => {
  const t = await setup()
  try {
    const { room, manager, workerA } = await managedRoom(t.service)
    const first = await t.service.assignTask({ roomId: room.id, managerMemberId: manager.id, workerMemberId: workerA.id, objective: "first" })
    const doneReport = await t.service.reportTask({ taskId: first.task.id, workerMemberId: workerA.id, type: "completed", text: "done" })
    assert.equal(doneReport.deliveries.queued, 1)
    assert.equal(doneReport.task.state, "review")
    // A task in review still occupies the worker until the manager reviews it.
    await assert.rejects(
      () => t.service.assignTask({ roomId: room.id, managerMemberId: manager.id, workerMemberId: workerA.id, objective: "second too early" }),
      /worker_busy/,
    )
    const approved = await t.service.reviewTask({ taskId: first.task.id, managerMemberId: manager.id, decision: "approve" })
    assert.equal(approved.task.state, "done")
    assert.equal(approved.message, null)
    assert.equal(approved.deliveries.queued, 0)

    const second = await t.service.assignTask({ roomId: room.id, managerMemberId: manager.id, workerMemberId: workerA.id, objective: "second" })
    await t.service.reportTask({ taskId: second.task.id, workerMemberId: workerA.id, type: "completed", text: "done again" })
    const before = t.adapter.delivered.length
    const rework = await t.service.reviewTask({ taskId: second.task.id, managerMemberId: manager.id, decision: "rework", note: "fix the edges" })
    assert.equal(rework.task.state, "assigned")
    assert.equal(rework.task.reviewRound, 1)
    assert.equal(rework.task.attemptCount, 2)
    assert.equal(rework.deliveries.queued, 1)
    assert.equal(t.adapter.delivered.length, before + 1)
    assert.equal(t.adapter.delivered.at(-1)!.member.id, workerA.id)
    // Workers cannot review tasks.
    await assert.rejects(() => t.service.reviewTask({ taskId: second.task.id, managerMemberId: workerA.id, decision: "approve" }), /forbidden/)
  } finally {
    t.cleanup()
  }
})

test("player_test: a managed Worker can submit a test request directly; resolution wakes it once and stores test payload", async () => {
  const t = await setup()
  try {
    const { room, manager, workerA } = await managedRoom(t.service)
    const task = await t.service.assignTask({ roomId: room.id, managerMemberId: manager.id, workerMemberId: workerA.id, objective: "visual check" })
    const d = await t.service.requestDecision({
      roomId: room.id,
      managerMemberId: workerA.id,
      category: "player_test",
      title: "请测试新场景",
      summary: "检查草地与远山",
      reasonForEscalation: "需要玩家亲自测试",
      options: [
        { id: "pass", label: "测试通过", description: "ok", recommended: true },
        { id: "fail", label: "有问题", description: "needs fix" },
      ],
      recommendedOptionId: "pass",
      taskIds: [task.task.id],
      blockingScope: "task",
      test: {
        objective: "检查草地与远山",
        preparation: ["先启动游戏"],
        steps: ["进入场景", "沿道路驾驶 60 秒"],
        expected: ["无明显闪烁"],
        launch: { kind: "command", value: "godot --path .", cwd: "D:/proj" },
      },
    })
    assert.equal(d.category, "player_test")
    assert.equal(d.test?.launch?.value, "godot --path .")
    assert.equal(d.test?.steps.length, 2)
    assert.equal(t.service.getTask(task.task.id).state, "waiting_decision")
    await assert.rejects(
      () => t.service.reportTask({ taskId: task.task.id, workerMemberId: workerA.id, type: "progress", text: "still working" }),
      /task_waiting_decision/,
    )
    const deliveredBefore = t.adapter.delivered.length
    const res = await t.service.resolveDecision({ decisionId: d.id, kind: "select_option", selectedOptionId: "pass", idempotencyKey: "test-pass" })
    assert.equal(res.deliveries.queued, 1, "submitter and resumed assignee are the same worker: only one wake")
    assert.equal(t.adapter.delivered.length, deliveredBefore + 1)
    assert.equal(t.adapter.delivered.at(-1)!.member.id, workerA.id)
    assert.ok(t.service.listDeliveries(room.id).some((x) => x.reason === "human_decision" && x.memberId === workerA.id))
    assert.equal(t.service.getTask(task.task.id).state, "assigned")
  } finally {
    t.cleanup()
  }
})

test("deleteRoom removes the room and all its collaboration data without touching other rooms", async () => {
  const t = await setup()
  try {
    const a = await managedRoom(t.service)
    const b = await t.service.createRoom({ name: "keep me", mode: "flat" })
    await t.service.addMember(b.id, { runtime: "opencode", sessionId: "ses_keep" }, { name: "keep" })
    await t.service.sendMessage({ roomId: b.id, senderKind: "human", text: "hello", passive: true })
    const assigned = await t.service.assignTask({ roomId: a.room.id, managerMemberId: a.manager.id, workerMemberId: a.workerA.id, objective: "x" })
    await t.service.reportTask({ taskId: assigned.task.id, workerMemberId: a.workerA.id, type: "blocked", text: "b" })
    const art = await t.service.publishArtifact({ roomId: a.room.id, publisherMemberId: a.workerA.id, name: "f.txt", content: "hi" })
    // Active rooms must be archived before permanent deletion.
    await assert.rejects(() => t.service.deleteRoom(a.room.id), /room_not_archived/)
    const archived = await t.service.archiveRoom(a.room.id)
    assert.ok(archived.archivedAt !== null)
    assert.equal(t.service.listRooms().some((r) => r.id === a.room.id), false)
    assert.ok(t.service.listArchivedRooms().some((r) => r.id === a.room.id))
    await assert.rejects(() => t.service.sendMessage({ roomId: a.room.id, senderKind: "human", text: "hi" }), /room_archived/)
    assert.equal(t.service.listMessages(a.room.id).length > 0, true, "archive keeps history")
    const res = await t.service.deleteRoom(a.room.id)
    assert.equal(res.deleted, true)
    assert.deepEqual(t.service.listRooms().map((r) => r.id), [b.id])
    assert.equal(t.service.listMessages(a.room.id).length, 0)
    assert.equal(t.service.listMembers(a.room.id).length, 0)
    assert.equal(t.service.listTasks(a.room.id).length, 0)
    assert.equal(t.service.listDecisions({ roomId: a.room.id }).length, 0)
    assert.throws(() => t.service.getArtifact(art.artifact.id), /artifact_not_found/)
    // other room untouched
    assert.equal(t.service.listMessages(b.id).length, 1)
    assert.equal(t.service.listMembers(b.id).length, 1)
    await assert.rejects(() => t.service.deleteRoom(a.room.id), /room_not_found/)
  } finally {
    t.cleanup()
  }
})

test("setRoomMode('flat') revokes all manager permissions; stalled blocked/review tasks auto-escalate once", async () => {
  const t = await setup()
  try {
    const { room, manager, workerA } = await managedRoom(t.service)
    const task = await t.service.assignTask({ roomId: room.id, managerMemberId: manager.id, workerMemberId: workerA.id, objective: "stall me" })
    await t.service.reportTask({ taskId: task.task.id, workerMemberId: workerA.id, type: "blocked", text: "blocked on manager" })
    // Simulate the Manager's wake having been delivered, then force the task to look stale.
    const old = 1000
    t.store.run(
      "UPDATE deliveries SET state = 'delivered', updated_at = ? WHERE member_id = ? AND state IN ('queued','admitted','unknown')",
      old,
      manager.id,
    )
    t.store.run("UPDATE tasks SET updated_at = ? WHERE id = ?", old, task.task.id)
    const created1 = t.service.escalateStalledTasks(60000, 100000)
    assert.equal(created1, 1)
    const incidents = t.service.listDecisions({ roomId: room.id, state: "pending" })
    assert.equal(incidents.length, 1)
    assert.equal(incidents[0].category, "incident")
    assert.equal(incidents[0].blockingScope, "task")
    // Dedupe: a second watchdog pass does not create another pending decision for the same task.
    assert.equal(t.service.escalateStalledTasks(60000, 200000), 0)
    const before = t.adapter.delivered.length
    const wake = await t.service.resolveDecision({ decisionId: incidents[0].id, kind: "select_option", selectedOptionId: "wake", idempotencyKey: "inc-wake" })
    assert.equal(wake.deliveries.queued, 1)
    assert.equal(t.adapter.delivered.at(-1)!.member.id, manager.id)
    assert.ok(t.adapter.delivered.length > before)
    // Resolving with wake resets the stalled timer so the watchdog waits for the Manager again.
    assert.ok(t.service.getTask(task.task.id).updatedAt > old)

    // Back to flat: manager loses role, reports_to cleared, cannot assign; old pending incident ack doesn't wake.
    const flat = await t.service.setRoomMode(room.id, "flat")
    assert.equal(flat.room.mode, "flat")
    assert.equal(flat.room.rootManagerMemberId, null)
    assert.equal(flat.revokedManagers, 1)
    assert.equal(t.service.listMembers(room.id).find((m) => m.id === manager.id)?.role, "worker")
    assert.equal(t.service.listMembers(room.id).every((m) => m.reportsTo === null), true)
    await assert.rejects(
      () => t.service.assignTask({ roomId: room.id, managerMemberId: manager.id, workerMemberId: workerA.id, objective: "no" }),
      /forbidden/,
    )
  } finally {
    t.cleanup()
  }
})

test("stalled-task incident ack silences escalation until the task changes again", async () => {
  const t = await setup()
  try {
    const { room, manager, workerA } = await managedRoom(t.service)
    const task = await t.service.assignTask({ roomId: room.id, managerMemberId: manager.id, workerMemberId: workerA.id, objective: "ack stall" })
    await t.service.reportTask({ taskId: task.task.id, workerMemberId: workerA.id, type: "blocked", text: "blocked" })
    t.store.run(
      "UPDATE deliveries SET state = 'delivered', updated_at = ? WHERE member_id = ? AND state IN ('queued','admitted','unknown')",
      1000,
      manager.id,
    )
    t.store.run("UPDATE tasks SET updated_at = ? WHERE id = ?", 1000, task.task.id)
    assert.equal(t.service.escalateStalledTasks(60000, 100000), 1)
    const [incident] = t.service.listDecisions({ roomId: room.id, state: "pending" })
    assert.equal(incident.category, "incident")
    const ack = await t.service.resolveDecision({
      decisionId: incident.id,
      kind: "select_option",
      selectedOptionId: "ack",
      idempotencyKey: "inc-ack",
    })
    assert.equal(ack.deliveries.queued, 0)
    assert.equal(t.service.escalateStalledTasks(60000, 999999), 0)
    // A later task update (someone acted) re-arms the watchdog.
    t.store.run("UPDATE tasks SET updated_at = ? WHERE id = ?", incident.createdAt + 50, task.task.id)
    assert.equal(t.service.escalateStalledTasks(60000, 999999), 1)
  } finally {
    t.cleanup()
  }
})

test("stalled watchdog waits for pending/recent Manager deliveries before firing", async () => {
  const t = await setup()
  try {
    const { room, manager, workerA } = await managedRoom(t.service)
    const task = await t.service.assignTask({ roomId: room.id, managerMemberId: manager.id, workerMemberId: workerA.id, objective: "queued" })
    await t.service.reportTask({ taskId: task.task.id, workerMemberId: workerA.id, type: "blocked", text: "blocked" })
    t.store.run("UPDATE tasks SET updated_at = ? WHERE id = ?", 1000, task.task.id)
    // The Manager wake is still queued/admitted: not stalled yet.
    assert.equal(t.service.escalateStalledTasks(60000, 100000), 0)
    // Delivered recently (inside the timeout window): still wait for the Manager.
    t.store.run(
      "UPDATE deliveries SET state = 'delivered', updated_at = ? WHERE member_id = ? AND state IN ('queued','admitted','unknown')",
      50000,
      manager.id,
    )
    assert.equal(t.service.escalateStalledTasks(60000, 100000), 0)
    // Delivered long ago and still no action: escalate.
    t.store.run("UPDATE deliveries SET updated_at = ? WHERE member_id = ? AND state = 'delivered'", 1000, manager.id)
    assert.equal(t.service.escalateStalledTasks(60000, 100000), 1)
    assert.equal(t.service.listDecisions({ roomId: room.id, state: "pending" }).length, 1)
  } finally {
    t.cleanup()
  }
})

test("legacy budget_exhausted runs and pending budget incidents are revived/cleared on store reopen", async () => {
  const dir = mkdtempSync(join(tmpdir(), "opencode-rooms-budget-"))
  try {
    const store = await RoomStore.open(join(dir, "rooms.sqlite"))
    const service = new RoomService(store, new FakeAdapter(), { artifactsDir: join(dir, "artifacts") })
    const room = await service.createRoom({ name: "legacy", mode: "managed" })
    const manager = await service.addMember(room.id, { runtime: "opencode", sessionId: "ses_legacy_m" }, { role: "manager", name: "m" })
    const run = service.startRun(room.id, "legacy run")
    store.run("UPDATE runs SET state = 'budget_exhausted', max_auto_wakes = 8, reserved_wakes = 1 WHERE id = ?", run.id)
    store.run(
      `INSERT INTO decisions (id, room_id, run_id, source_member_id, submitted_by_manager_id, task_ids, category, title, summary, reason_for_escalation, impact_if_deferred, options, recommended_option_id, blocking_scope, state, revision, created_at)
       VALUES (?, ?, ?, ?, ?, '[]', 'incident', '自动唤醒预算耗尽', '', '', '', '[]', 'add', 'none', 'pending', 1, 1000)`,
      "dec_legacy_budget",
      room.id,
      run.id,
      manager.id,
      manager.id,
    )
    store.close()
    const store2 = await RoomStore.open(join(dir, "rooms.sqlite"))
    const runRow = store2.get("SELECT state, max_auto_wakes FROM runs WHERE id = ?", run.id) as any
    assert.equal(runRow.state, "running")
    assert.equal(runRow.max_auto_wakes, 30)
    const dec = store2.get("SELECT state FROM decisions WHERE id = ?", "dec_legacy_budget") as any
    assert.equal(dec.state, "cancelled")
    store2.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("leaving managed mode cancels open tasks and ordinary decisions but keeps player tests", async () => {
  const t = await setup()
  try {
    const { room, manager, workerA } = await managedRoom(t.service)
    const task = await t.service.assignTask({ roomId: room.id, managerMemberId: manager.id, workerMemberId: workerA.id, objective: "open" })
    const ordinary = await t.service.requestDecision({
      roomId: room.id,
      managerMemberId: manager.id,
      category: "direction",
      title: "pick one",
      summary: "s",
      reasonForEscalation: "r",
      options: [{ id: "a", label: "A", description: "a" }],
    })
    const testRequest = await t.service.requestDecision({
      roomId: room.id,
      managerMemberId: manager.id,
      category: "player_test",
      title: "play it",
      summary: "s",
      reasonForEscalation: "r",
      options: [
        { id: "pass", label: "通过", description: "ok", recommended: true },
        { id: "fail", label: "有问题", description: "fix" },
      ],
      test: { steps: ["launch", "play"] },
    })
    const flat = await t.service.setRoomMode(room.id, "flat")
    assert.equal(flat.room.mode, "flat")
    assert.equal(flat.cancelledTasks, 1)
    assert.equal(flat.cancelledDecisions, 1)
    assert.equal(t.service.getTask(task.task.id).state, "cancelled")
    const remaining = t.service.listDecisions({ roomId: room.id, state: "pending" })
    assert.deepEqual(remaining.map((d) => d.id), [testRequest.id])
    assert.notEqual(remaining[0].id, ordinary.id)
  } finally {
    t.cleanup()
  }
})

test("removing the last Manager returns the room to flat mode and cancels open tasks", async () => {
  const t = await setup()
  try {
    const { room, manager, workerA } = await managedRoom(t.service)
    const task = await t.service.assignTask({ roomId: room.id, managerMemberId: manager.id, workerMemberId: workerA.id, objective: "orphan" })
    await t.service.removeMember(room.id, manager.id)
    const after = t.service.getRoom(room.id)
    assert.equal(after.mode, "flat")
    assert.equal(after.rootManagerMemberId, null)
    assert.equal(t.service.getTask(task.task.id).state, "cancelled")
    assert.equal(t.service.listMembers(room.id).find((m) => m.id === workerA.id)!.role, "worker")
    assert.equal(t.service.listMembers(room.id).every((m) => m.reportsTo === null), true)
    await assert.rejects(
      () => t.service.assignTask({ roomId: room.id, managerMemberId: workerA.id, workerMemberId: workerA.id, objective: "no" }),
      /forbidden/,
    )
  } finally {
    t.cleanup()
  }
})

test("stage workflow: plan -> tasks -> review -> verify -> pass submits an acceptance decision", async () => {
  const t = await setup()
  try {
    const { room, manager, workerA, stage } = await stagedRoom(t, [
      { id: "c1", description: "playable demo boots", required: true },
      { id: "c2", description: "extra docs", required: false },
    ])
    assert.equal(stage.state, "executing")
    assert.equal(stage.iteration, 1)
    assert.equal(t.service.getActiveRun(room.id)!.stageId, stage.id)
    assert.equal(t.service.getStageObligation(room.id).action, "PLAN_NEXT_ITERATION")

    const assigned = await t.service.assignTask({
      roomId: room.id,
      managerMemberId: manager.id,
      workerMemberId: workerA.id,
      objective: "build demo",
      completionMode: "notify_manager",
    })
    assert.equal(assigned.task.stageId, stage.id)
    assert.equal(assigned.task.iteration, 1)
    assert.equal(t.service.getStageObligation(room.id).action, "WAIT_WORKERS")

    const report = await t.service.reportTask({
      taskId: assigned.task.id,
      workerMemberId: workerA.id,
      type: "completed",
      text: "built and tested",
    })
    assert.equal(report.task.state, "review")
    assert.equal(t.service.getStageObligation(room.id).action, "REVIEW_TASKS")
    await t.service.scheduleReconcile(room.id, "test_flush")

    const reviewed = await t.service.reviewTask({ taskId: assigned.task.id, managerMemberId: manager.id, decision: "approve" })
    assert.equal(reviewed.task.state, "done")
    assert.equal(t.service.getActiveStage(room.id)!.state, "verifying")
    assert.equal(t.service.getStageObligation(room.id).action, "VERIFY_STAGE")

    const art = await t.service.publishArtifact({
      roomId: room.id,
      publisherMemberId: manager.id,
      name: "phase1.md",
      mimeType: "text/markdown",
      content: "evidence",
    })
    const check = await t.service.stageCheck({
      roomId: room.id,
      managerMemberId: manager.id,
      stageRevision: t.service.getActiveStage(room.id)!.revision,
      verdict: "pass",
      criteriaResults: [
        {
          criterionId: "c1",
          result: "pass",
          evidenceRefs: [assigned.task.id, art.artifact.id],
          explanation: "demo built and verified",
        },
      ],
      integrationSummary: "merged and tested against shared workspace",
      testedRevision: "v1",
    })
    assert.equal(check.check.verdict, "pass")
    assert.equal(check.stage.state, "awaiting_acceptance")
    assert.ok(check.decision)
    assert.equal(check.decision!.category, "stage_acceptance")
    assert.equal(check.decision!.blockingScope, "room")
    assert.equal(check.decision!.recommendedOptionId, "accept")
    assert.equal(check.decision!.stageId, stage.id)
    assert.equal(t.service.getActiveRun(room.id)!.state, "waiting_decision")
    assert.equal(t.service.getStageObligation(room.id).action, "WAIT_HUMAN")

    const before = t.adapter.delivered.length
    const resolved = await t.service.resolveDecision({ decisionId: check.decision!.id, kind: "continue", idempotencyKey: "accept-1" })
    assert.equal(resolved.decision.state, "approved")
    assert.equal(resolved.deliveries.queued, 0)
    assert.equal(t.adapter.delivered.length, before)
    const accepted = t.service.getStage(stage.id)
    assert.equal(accepted.state, "accepted")
    assert.ok(accepted.acceptedAt !== null)
    assert.equal(t.service.getActiveRun(room.id), undefined)
    assert.equal(t.service.getStageObligation(room.id).action, "NONE")
  } finally {
    t.cleanup()
  }
})

test("stage_check validation: evidence, open tasks, pending decisions, frozen acceptance and stale resolution", async () => {
  const t = await setup()
  try {
    const { room, manager, workerA, stage } = await stagedRoom(t, [
      { id: "c1", description: "playable demo boots", required: true },
      { id: "c2", description: "extra docs", required: false },
    ])
    await assert.rejects(
      () => t.service.stageCheck({ roomId: room.id, managerMemberId: manager.id, stageRevision: t.service.getActiveStage(room.id)!.revision, verdict: "pass", criteriaResults: [], integrationSummary: "x" }),
      /required_criteria_not_passed/,
    )
    await assert.rejects(
      () =>
        t.service.stageCheck({
          roomId: room.id,
          managerMemberId: manager.id,
          verdict: "fail",
          criteriaResults: [{ criterionId: "c1", result: "fail", explanation: "x" }],
          integrationSummary: "x",
          remainingIssues: ["x"],
        }),
      /stage_revision_required/,
    )
    await assert.rejects(
      () =>
        t.service.stageCheck({
          roomId: room.id,
          managerMemberId: manager.id,
          stageRevision: t.service.getActiveStage(room.id)!.revision,
          verdict: "pass",
          criteriaResults: [{ criterionId: "c1", result: "pass", evidenceRefs: ["missing_ref"], explanation: "ok" }],
          integrationSummary: "x",
        }),
      /invalid_evidence_ref/,
    )
    const art = await t.service.publishArtifact({
      roomId: room.id,
      publisherMemberId: manager.id,
      name: "proof.txt",
      content: "ok",
    })
    await assert.rejects(
      () =>
        t.service.stageCheck({
          roomId: room.id,
          managerMemberId: manager.id,
          stageRevision: t.service.getActiveStage(room.id)!.revision,
          verdict: "pass",
          criteriaResults: [{ criterionId: "c1", result: "pass", evidenceRefs: [art.artifact.id], explanation: "" }],
          integrationSummary: "x",
        }),
      /criterion_evidence_required/,
    )
    const task = await t.service.assignTask({ roomId: room.id, managerMemberId: manager.id, workerMemberId: workerA.id, objective: "build" })
    await t.service.reportTask({ taskId: task.task.id, workerMemberId: workerA.id, type: "completed", text: "done" })
    const validPass = () =>
      t.service.stageCheck({
        roomId: room.id,
        managerMemberId: manager.id,
        stageRevision: t.service.getActiveStage(room.id)!.revision,
        verdict: "pass",
        criteriaResults: [{ criterionId: "c1", result: "pass", evidenceRefs: [art.artifact.id, task.task.id], explanation: "verified" }],
        integrationSummary: "all good",
      })
    await assert.rejects(validPass, /stage_tasks_open/)
    await t.service.reviewTask({ taskId: task.task.id, managerMemberId: manager.id, decision: "approve" })

    const pending = await t.service.requestDecision({
      roomId: room.id,
      managerMemberId: manager.id,
      category: "direction",
      title: "choose",
      summary: "s",
      reasonForEscalation: "r",
      options: [{ id: "a", label: "A", description: "a" }],
    })
    await assert.rejects(validPass, /pending_decisions/)
    await t.service.resolveDecision({ decisionId: pending.id, kind: "select_option", selectedOptionId: "a", idempotencyKey: "ans" })

    const ok = await validPass()
    assert.equal(ok.stage.state, "awaiting_acceptance")
    assert.equal(ok.check.iteration, 1)
    assert.equal(ok.check.stageRevision, ok.stage.revision)

    // Frozen while awaiting acceptance.
    await assert.rejects(
      () => t.service.assignTask({ roomId: room.id, managerMemberId: manager.id, workerMemberId: workerA.id, objective: "late" }),
      /stage_awaiting_acceptance/,
    )
    await assert.rejects(
      () => t.service.stagePlan({ roomId: room.id, managerMemberId: manager.id, criteria: [{ description: "changed" }] }),
      /stage_active/,
    )
    await assert.rejects(
      () => t.service.publishArtifact({ roomId: room.id, publisherMemberId: manager.id, name: "late.txt", content: "late" }),
      /stage_awaiting_acceptance/,
    )
    await assert.rejects(
      () =>
        t.service.stageCheck({
          roomId: room.id,
          managerMemberId: manager.id,
          stageRevision: t.service.getActiveStage(room.id)!.revision,
          verdict: "fail",
          criteriaResults: [{ criterionId: "c1", result: "fail", explanation: "late" }],
          integrationSummary: "late check",
          remainingIssues: ["late"],
        }),
      /stage_awaiting_acceptance/,
    )
    // A stale acceptance decision is cancelled instead of accepting changed state.
    t.store.run("UPDATE stages SET revision = revision + 1 WHERE id = ?", stage.id)
    await assert.rejects(
      () => t.service.resolveDecision({ decisionId: ok.decision!.id, kind: "continue", idempotencyKey: "stale" }),
      /stage_stale/,
    )
    assert.equal(t.service.getDecision(ok.decision!.id).state, "cancelled")
  } finally {
    t.cleanup()
  }
})

test("stage_check fail advances iterations; cap creates an incident; ack pauses and resume relays", async () => {
  const t = await setup()
  try {
    const { room, manager, workerA, stage } = await stagedRoom(t, [{ id: "c1", description: "boots", required: true }], 2)
    const failed1 = await t.service.stageCheck({
      roomId: room.id,
      managerMemberId: manager.id,
      stageRevision: t.service.getActiveStage(room.id)!.revision,
      verdict: "fail",
      criteriaResults: [{ criterionId: "c1", result: "fail", explanation: "crashes" }],
      integrationSummary: "integration failed",
      remainingIssues: ["crashes on boot"],
    })
    assert.equal(failed1.stage.iteration, 2)
    assert.equal(failed1.stage.state, "executing")
    assert.equal(failed1.decision, null)
    assert.equal(t.service.getStageObligation(room.id).action, "PLAN_NEXT_ITERATION")

    // blocked does not consume an iteration and asks the Manager to resolve blockers
    const blocked = await t.service.stageCheck({
      roomId: room.id,
      managerMemberId: manager.id,
      stageRevision: t.service.getActiveStage(room.id)!.revision,
      verdict: "blocked",
      criteriaResults: [{ criterionId: "c1", result: "unverified", explanation: "missing build" }],
      integrationSummary: "blocked on build",
      remainingIssues: ["need a fresh build"],
    })
    assert.equal(blocked.stage.iteration, 2)
    assert.equal(blocked.stage.revision, failed1.stage.revision)
    assert.equal(t.service.getStageObligation(room.id).action, "HANDLE_BLOCKERS")

    const failed2 = await t.service.stageCheck({
      roomId: room.id,
      managerMemberId: manager.id,
      stageRevision: t.service.getActiveStage(room.id)!.revision,
      verdict: "fail",
      criteriaResults: [{ criterionId: "c1", result: "fail", explanation: "still crashes" }],
      integrationSummary: "failed again",
      remainingIssues: ["still crashes"],
    })
    assert.equal(failed2.stage.iteration, 3)
    assert.equal(failed2.stage.maxIterations, 2)
    assert.ok(failed2.decision)
    assert.equal(failed2.decision!.title, "阶段迭代达到上限")
    assert.equal(failed2.decision!.recommendedOptionId, "continue")
    assert.equal(t.service.getStageObligation(room.id).action, "WAIT_HUMAN")

    // continue must explicitly increase the iteration quota
    const continued = await t.service.resolveDecision({ decisionId: failed2.decision!.id, kind: "continue", idempotencyKey: "iter-cont" })
    assert.equal(continued.decision.state, "approved")
    const afterContinue = t.service.getStage(stage.id)
    assert.equal(afterContinue.maxIterations, 3)
    assert.equal(afterContinue.iteration, 3)
    assert.equal(afterContinue.autoPaused, false)

    // fail again at the new cap -> incident; ack pauses auto progression
    const failed3 = await t.service.stageCheck({
      roomId: room.id,
      managerMemberId: manager.id,
      stageRevision: t.service.getActiveStage(room.id)!.revision,
      verdict: "fail",
      criteriaResults: [{ criterionId: "c1", result: "fail", explanation: "third fail" }],
      integrationSummary: "failed third",
      remainingIssues: ["third failure"],
    })
    assert.ok(failed3.decision)
    const acked = await t.service.resolveDecision({ decisionId: failed3.decision!.id, kind: "select_option", selectedOptionId: "ack", idempotencyKey: "iter-ack" })
    assert.equal(acked.deliveries.queued, 0)
    assert.equal(t.service.getStage(stage.id).autoPaused, true)
    assert.equal(t.service.getStageObligation(room.id).action, "NONE")

    // human resume clears autoPaused and relays the next obligation
    await assert.rejects(
      () => t.service.assignTask({ roomId: room.id, managerMemberId: manager.id, workerMemberId: workerA.id, objective: "while paused" }),
      /stage_auto_paused/,
    )
    t.store.run(
      "UPDATE deliveries SET state = 'delivered', updated_at = ? WHERE member_id = ? AND state IN ('queued','admitted','unknown')",
      6000,
      manager.id,
    )
    const resumed = await t.service.resumeStage(room.id)
    assert.equal(resumed.stage.autoPaused, false)
    assert.equal(resumed.relayed, true)
    assert.equal(resumed.action, "PLAN_NEXT_ITERATION")
    assert.equal(t.adapter.delivered.at(-1)!.member.id, manager.id)
  } finally {
    t.cleanup()
  }
})

test("stage relay consumes budget, blocks duplicate wakes, and stops after two no-progress relays", async () => {
  const t = await setup()
  try {
    const { room, manager, stage } = await stagedRoom(t)
    const runBefore = t.service.getActiveRun(room.id)!
    assert.equal(t.service.getStageObligation(room.id).action, "PLAN_NEXT_ITERATION")

    const first = await t.service.scheduleReconcile(room.id, "manager_idle")
    assert.equal(first.action, "PLAN_NEXT_ITERATION")
    assert.equal(first.queued, true)
    assert.equal(t.adapter.delivered.at(-1)!.member.id, manager.id)
    assert.equal(t.service.getActiveRun(room.id)!.usedWakes, runBefore.usedWakes + 1)
    let s = t.service.getStage(stage.id)
    assert.equal(s.noProgressCount, 1)
    assert.ok(s.lastRelayFingerprint)

    // Pending Manager wake blocks a duplicate relay without consuming budget.
    const duplicate = await t.service.scheduleReconcile(room.id, "manager_idle")
    assert.equal(duplicate.queued, false)
    assert.equal(duplicate.reason, "manager_wake_pending")
    assert.equal(t.service.getActiveRun(room.id)!.usedWakes, runBefore.usedWakes + 1)

    // Delivered but still no progress -> second relay.
    t.store.run(
      "UPDATE deliveries SET state = 'delivered', updated_at = ? WHERE member_id = ? AND state IN ('queued','admitted','unknown')",
      5000,
      manager.id,
    )
    const second = await t.service.scheduleReconcile(room.id, "manager_idle")
    assert.equal(second.queued, true)
    assert.equal(t.service.getStage(stage.id).noProgressCount, 2)
    assert.equal(t.service.getActiveRun(room.id)!.usedWakes, runBefore.usedWakes + 2)

    // Third pass with same fingerprint stops and creates one incident.
    t.store.run(
      "UPDATE deliveries SET state = 'delivered', updated_at = ? WHERE member_id = ? AND state IN ('queued','admitted','unknown')",
      5001,
      manager.id,
    )
    const beforeDelivered = t.adapter.delivered.length
    const third = await t.service.scheduleReconcile(room.id, "manager_idle")
    assert.equal(third.queued, false)
    assert.equal(third.reason, "no_progress_incident")
    assert.ok(third.decisionId)
    assert.equal(t.adapter.delivered.length, beforeDelivered)
    const incident = t.service.getDecision(third.decisionId!)
    assert.equal(incident.title, "Manager 连续无进展")
    assert.equal(incident.recommendedOptionId, "retry")
    assert.equal(t.service.getStageObligation(room.id).action, "WAIT_HUMAN")

    const retry = await t.service.resolveDecision({ decisionId: incident.id, kind: "continue", idempotencyKey: "retry-1" })
    assert.equal(retry.decision.state, "approved")
    assert.equal(retry.deliveries.queued, 1)
    s = t.service.getStage(stage.id)
    assert.equal(s.noProgressCount, 0)
    assert.equal(s.lastRelayFingerprint, null)
    assert.equal(s.autoPaused, false)
  } finally {
    t.cleanup()
  }
})

test("zero-task or all-cancelled stage can still pass with evidence; cancelled work is not auto-verified", async () => {
  const t = await setup()
  try {
    const a = await stagedRoom(t)
    assert.equal(t.service.getStageObligation(a.room.id).action, "PLAN_NEXT_ITERATION")
    const artA = await t.service.publishArtifact({
      roomId: a.room.id,
      publisherMemberId: a.manager.id,
      name: "demo.md",
      content: "demo",
    })
    const checkA = await t.service.stageCheck({
      roomId: a.room.id,
      managerMemberId: a.manager.id,
      stageRevision: t.service.getActiveStage(a.room.id)!.revision,
      verdict: "pass",
      criteriaResults: [{ criterionId: "c1", result: "pass", evidenceRefs: [artA.artifact.id], explanation: "Manager self-verified" }],
      integrationSummary: "zero-task pass",
    })
    assert.equal(checkA.stage.state, "awaiting_acceptance")

    const b = await stagedRoom(t)
    const task = await t.service.assignTask({ roomId: b.room.id, managerMemberId: b.manager.id, workerMemberId: b.workerA.id, objective: "cancel me" })
    await t.service.reviewTask({ taskId: task.task.id, managerMemberId: b.manager.id, decision: "cancel" })
    assert.equal(t.service.getTask(task.task.id).state, "cancelled")
    assert.equal(t.service.getStageObligation(b.room.id).action, "PLAN_NEXT_ITERATION")
    const artB = await t.service.publishArtifact({
      roomId: b.room.id,
      publisherMemberId: b.manager.id,
      name: "proof.txt",
      content: "proof",
    })
    const checkB = await t.service.stageCheck({
      roomId: b.room.id,
      managerMemberId: b.manager.id,
      stageRevision: t.service.getActiveStage(b.room.id)!.revision,
      verdict: "pass",
      criteriaResults: [{ criterionId: "c1", result: "pass", evidenceRefs: [artB.artifact.id, task.task.id], explanation: "verified separately" }],
      integrationSummary: "all tasks cancelled; verified manually",
    })
    assert.equal(checkB.stage.state, "awaiting_acceptance")
  } finally {
    t.cleanup()
  }
})

test("human startStage creates a planning stage; rework returns to executing and wakes the Manager", async () => {
  const t = await setup()
  try {
    const { room, manager, workerA } = await managedRoom(t.service)
    const started = await t.service.startStage({ roomId: room.id, goal: "phase 1", maxIterations: 3 })
    assert.equal(started.stage.state, "planning")
    assert.equal(started.stage.criteria.length, 0)
    assert.equal(t.adapter.delivered.at(-1)!.member.id, manager.id)
    t.store.run(
      "UPDATE deliveries SET state = 'delivered', updated_at = ? WHERE member_id = ? AND state IN ('queued','admitted','unknown')",
      1000,
      manager.id,
    )
    assert.equal(t.service.getStageObligation(room.id).action, "PLAN_STAGE")

    const planned = await t.service.stagePlan({
      roomId: room.id,
      managerMemberId: manager.id,
      criteria: [{ id: "c1", description: "playable", required: true }],
      maxIterations: 5,
    })
    assert.equal(planned.stage.state, "executing")
    assert.equal(planned.stage.iteration, 1)
    await assert.rejects(
      () => t.service.stagePlan({ roomId: room.id, managerMemberId: manager.id, criteria: [{ description: "other" }] }),
      /stage_active/,
    )

    const task = await t.service.assignTask({ roomId: room.id, managerMemberId: manager.id, workerMemberId: workerA.id, objective: "build" })
    await t.service.reportTask({ taskId: task.task.id, workerMemberId: workerA.id, type: "completed", text: "done" })
    await t.service.reviewTask({ taskId: task.task.id, managerMemberId: manager.id, decision: "approve" })
    const pass = await t.service.stageCheck({
      roomId: room.id,
      managerMemberId: manager.id,
      stageRevision: t.service.getActiveStage(room.id)!.revision,
      verdict: "pass",
      criteriaResults: [{ criterionId: "c1", result: "pass", evidenceRefs: [task.task.id], explanation: "verified" }],
      integrationSummary: "phase 1 verified",
    })
    assert.equal(pass.stage.state, "awaiting_acceptance")

    const before = t.adapter.delivered.length
    const rework = await t.service.resolveDecision({
      decisionId: pass.decision!.id,
      kind: "select_option",
      selectedOptionId: "rework",
      idempotencyKey: "rework-1",
    })
    assert.equal(rework.decision.state, "approved")
    assert.equal(rework.deliveries.queued, 1)
    assert.equal(t.adapter.delivered.at(-1)!.member.id, manager.id)
    assert.ok(t.adapter.delivered.length > before)
    const after = t.service.getStage(pass.stage.id)
    assert.equal(after.state, "executing")
    assert.equal(after.iteration, 2)
    assert.equal(after.autoPaused, false)
    assert.equal(t.service.getActiveRun(room.id)!.state, "running")
  } finally {
    t.cleanup()
  }
})

test("archiving, leaving managed mode or cancelling the run cancels the active stage", async () => {
  const t = await setup()
  try {
    const a = await stagedRoom(t)
    await t.service.setRoomMode(a.room.id, "flat")
    assert.equal(t.service.getActiveStage(a.room.id), undefined)
    assert.equal(t.service.getStage(a.stage.id).state, "cancelled")

    const b = await stagedRoom(t)
    await t.service.archiveRoom(b.room.id)
    assert.equal(t.service.getStage(b.stage.id).state, "cancelled")
    await t.service.deleteRoom(b.room.id)
    assert.equal(t.store.get("SELECT COUNT(*) AS c FROM stages WHERE room_id = ?", b.room.id)!.c, 0)
    assert.equal(t.store.get("SELECT COUNT(*) AS c FROM stage_checks WHERE room_id = ?", b.room.id)!.c, 0)

    const c = await stagedRoom(t)
    const task = await t.service.assignTask({ roomId: c.room.id, managerMemberId: c.manager.id, workerMemberId: c.workerA.id, objective: "open" })
    t.service.cancelRun(c.run.id, "human")
    assert.equal(t.service.getStage(c.stage.id).state, "cancelled")
    assert.equal(t.service.getActiveStage(c.room.id), undefined)
    assert.equal(t.service.getTask(task.task.id).state, "cancelled")
  } finally {
    t.cleanup()
  }
})

test("stage relay: concurrent triggers wake once; failed dispatch refunds budget and does not count progress", async () => {
  const t = await setup()
  try {
    const { room, manager, stage } = await stagedRoom(t)
    const runBefore = t.service.getActiveRun(room.id)!
    const results = await Promise.all([
      t.service.scheduleReconcile(room.id, "manager_idle"),
      t.service.scheduleReconcile(room.id, "task_report"),
    ])
    assert.equal(results.filter((r) => r.queued).length, 1)
    assert.equal(t.service.getActiveRun(room.id)!.usedWakes, runBefore.usedWakes + 1)
    assert.equal(t.store.get("SELECT COUNT(*) AS c FROM deliveries WHERE member_id = ?", manager.id)!.c, 1)
    // Incident path does not duplicate while the no-progress incident is pending.
    t.store.run(
      "UPDATE deliveries SET state = 'delivered', updated_at = ? WHERE member_id = ? AND state IN ('queued','admitted','unknown')",
      5100,
      manager.id,
    )
    await t.service.scheduleReconcile(room.id, "manager_idle")
    t.store.run(
      "UPDATE deliveries SET state = 'delivered', updated_at = ? WHERE member_id = ? AND state IN ('queued','admitted','unknown')",
      5101,
      manager.id,
    )
    const blocked = await t.service.scheduleReconcile(room.id, "manager_idle")
    assert.equal(blocked.reason, "no_progress_incident")
    const again = await t.service.scheduleReconcile(room.id, "manager_idle")
    assert.equal(again.queued, false)
    assert.equal(again.action, "WAIT_HUMAN")
    assert.equal(t.service.listDecisions({ roomId: room.id, state: "pending" }).length, 1)
    void stage

    // Transport failure: budget refunded, fingerprint/counter rolled back so a retry is one wake.
    const b = await stagedRoom(t)
    const runB = t.service.getActiveRun(b.room.id)!
    t.adapter.deliver = async () => {
      throw new Error("transport down")
    }
    const failed = await t.service.scheduleReconcile(b.room.id, "manager_idle")
    assert.equal(failed.queued, false)
    assert.equal(failed.reason, "delivery_failed")
    assert.equal(t.service.getActiveRun(b.room.id)!.usedWakes, runB.usedWakes)
    const stageB = t.service.getStage(b.stage.id)
    assert.equal(stageB.lastRelayFingerprint, null)
    assert.equal(stageB.noProgressCount, 0)
  } finally {
    t.cleanup()
  }
})

test("acceptance rework at the iteration cap raises the quota explicitly; replacing Manager cancels old relays", async () => {
  const t = await setup()
  try {
    const { room, manager, workerA, stage } = await stagedRoom(t, [{ id: "c1", description: "boots", required: true }], 1)
    const task = await t.service.assignTask({ roomId: room.id, managerMemberId: manager.id, workerMemberId: workerA.id, objective: "build" })
    await t.service.reportTask({ taskId: task.task.id, workerMemberId: workerA.id, type: "completed", text: "done" })
    await t.service.reviewTask({ taskId: task.task.id, managerMemberId: manager.id, decision: "approve" })
    const art = await t.service.publishArtifact({ roomId: room.id, publisherMemberId: manager.id, name: "a.txt", content: "a" })
    const pass = await t.service.stageCheck({
      roomId: room.id,
      managerMemberId: manager.id,
      stageRevision: t.service.getActiveStage(room.id)!.revision,
      verdict: "pass",
      criteriaResults: [{ criterionId: "c1", result: "pass", evidenceRefs: [art.artifact.id], explanation: "ok" }],
      integrationSummary: "phase 1 verified",
    })
    await t.service.resolveDecision({
      decisionId: pass.decision!.id,
      kind: "select_option",
      selectedOptionId: "rework",
      idempotencyKey: "rework-cap",
    })
    const after = t.service.getStage(stage.id)
    assert.equal(after.iteration, 2)
    assert.equal(after.maxIterations, 2, "human rework at the cap must explicitly raise the quota instead of bypassing it")

    // Manager replacement cancels old pending relay deliveries and hands obligations to the new Manager.
    t.store.run(
      "UPDATE deliveries SET state = 'delivered', updated_at = ? WHERE state IN ('queued','admitted','unknown')",
      7000,
    )
    const relay = await t.service.scheduleReconcile(room.id, "manager_idle")
    assert.equal(relay.queued, true)
    assert.equal(t.adapter.delivered.at(-1)!.member.id, manager.id)
    await t.service.setManager(room.id, workerA.id)
    const oldPending = t.store.get(
      "SELECT COUNT(*) AS c FROM deliveries WHERE member_id = ? AND state IN ('queued','admitted','unknown')",
      manager.id,
    )!
    assert.equal(oldPending.c, 0)
    await t.service.scheduleReconcile(room.id, "manager_changed")
    const newManagerDeliveries = t.store.get(
      "SELECT COUNT(*) AS c FROM deliveries WHERE member_id = ? AND state IN ('queued','admitted','unknown')",
      workerA.id,
    )!
    assert.ok(Number(newManagerDeliveries.c) >= 1)
    assert.equal(t.adapter.delivered.at(-1)!.member.id, workerA.id)
    assert.equal(t.service.getStage(stage.id).noProgressCount, 2, "changing Manager must not reset the stage no-progress counter")
  } finally {
    t.cleanup()
  }
})

test("two Service instances sharing one DB do not double-relay the same obligation", async () => {
  const t = await setup()
  const store2 = await RoomStore.open(join(t.dir, "rooms.sqlite"))
  const adapter2 = new FakeAdapter()
  const service2 = new RoomService(store2, adapter2, { artifactsDir: join(t.dir, "artifacts") })
  try {
    const { room } = await stagedRoom(t)
    const [r1, r2] = await Promise.all([
      t.service.scheduleReconcile(room.id, "instance_1"),
      service2.scheduleReconcile(room.id, "instance_2"),
    ])
    assert.equal([r1, r2].filter((r) => r.queued).length, 1)
    assert.equal(t.service.listDeliveries(room.id).length, 1)
    assert.equal(t.service.getStageObligation(room.id).action, "PLAN_NEXT_ITERATION")
    assert.equal(t.service.getActiveRun(room.id)!.usedWakes, 1)
  } finally {
    store2.close()
    t.cleanup()
  }
})

test("stage planning binds pre-existing active tasks; mixed review+blocked routes to TRIAGE_TASKS; pass blocks any unbound active task", async () => {
  const t = await setup()
  try {
    const { room, manager, workerA, workerB } = await managedRoom(t.service)
    const pre = await t.service.assignTask({ roomId: room.id, managerMemberId: manager.id, workerMemberId: workerA.id, objective: "pre-stage task" })
    assert.equal(pre.task.stageId, null)
    const planned = await t.service.stagePlan({
      roomId: room.id,
      managerMemberId: manager.id,
      goal: "phase 1",
      criteria: [{ id: "c1", description: "boots", required: true }],
    })
    assert.equal(t.service.getTask(pre.task.id).stageId, planned.stage.id)
    const taskB = await t.service.assignTask({ roomId: room.id, managerMemberId: manager.id, workerMemberId: workerB.id, objective: "blocked work" })
    await t.service.reportTask({ taskId: pre.task.id, workerMemberId: workerA.id, type: "completed", text: "done" })
    await t.service.reportTask({ taskId: taskB.task.id, workerMemberId: workerB.id, type: "blocked", text: "stuck" })
    assert.equal(t.service.getStageObligation(room.id).action, "TRIAGE_TASKS")

    // Even if a task escapes stage binding, the room-wide pass check must still block.
    t.store.run("UPDATE tasks SET stage_id = NULL WHERE id = ?", pre.task.id)
    const art = await t.service.publishArtifact({ roomId: room.id, publisherMemberId: manager.id, name: "proof.txt", content: "proof" })
    await assert.rejects(
      () =>
        t.service.stageCheck({
          roomId: room.id,
          managerMemberId: manager.id,
          stageRevision: t.service.getActiveStage(room.id)!.revision,
          verdict: "pass",
          criteriaResults: [{ criterionId: "c1", result: "pass", evidenceRefs: [art.artifact.id], explanation: "verified" }],
          integrationSummary: "x",
        }),
      /stage_tasks_open/,
    )
    // The unbound review task escapes the stage task list, so only the blocked stage task remains visible.
    assert.equal(t.service.getStageObligation(room.id).action, "HANDLE_BLOCKERS")
  } finally {
    t.cleanup()
  }
})

test("autoPaused stage suppresses stall watchdog and task review; resume restores relay", async () => {
  const t = await setup()
  try {
    const { room, manager, workerA, stage } = await stagedRoom(t)
    const task = await t.service.assignTask({ roomId: room.id, managerMemberId: manager.id, workerMemberId: workerA.id, objective: "freeze" })
    await t.service.reportTask({ taskId: task.task.id, workerMemberId: workerA.id, type: "completed", text: "done" })
    t.store.run(
      "UPDATE deliveries SET state = 'delivered', updated_at = ? WHERE member_id = ? AND state IN ('queued','admitted','unknown')",
      1000,
      manager.id,
    )
    t.store.run("UPDATE tasks SET updated_at = ? WHERE id = ?", 1000, task.task.id)
    // Human paused automatic stage progression (as after acking a stage incident).
    t.store.run("UPDATE stages SET auto_paused = 1 WHERE id = ?", stage.id)
    // paused: reviewer and watchdog must both stay quiet
    await assert.rejects(
      () => t.service.reviewTask({ taskId: task.task.id, managerMemberId: manager.id, decision: "approve" }),
      /stage_auto_paused/,
    )
    assert.equal(t.service.escalateStalledTasks(60000, 100000), 0)
    // resume clears pause; the open review task is actionable and relayed again
    const resumed = await t.service.resumeStage(room.id)
    assert.equal(resumed.stage.autoPaused, false)
    assert.equal(resumed.relayed, true)
    assert.equal(resumed.action, "REVIEW_TASKS")
    assert.equal(t.adapter.delivered.at(-1)!.member.id, manager.id)
  } finally {
    t.cleanup()
  }
})

test("removing a Worker cancels their active stage task and re-arms the stage obligation", async () => {
  const t = await setup()
  try {
    const { room, manager, workerA, workerB, stage } = await stagedRoom(t)
    const task = await t.service.assignTask({ roomId: room.id, managerMemberId: manager.id, workerMemberId: workerA.id, objective: "orphan task" })
    assert.equal(t.service.getTask(task.task.id).state, "assigned")
    await t.service.removeMember(room.id, workerA.id)
    assert.equal(t.service.getTask(task.task.id).state, "cancelled")
    assert.equal(t.service.getStageObligation(room.id).action, "PLAN_NEXT_ITERATION")
    assert.ok(t.service.getStage(stage.id).revision > 1)
    // manager still can assign to the remaining worker
    const next = await t.service.assignTask({ roomId: room.id, managerMemberId: manager.id, workerMemberId: workerB.id, objective: "replacement" })
    assert.equal(next.task.stageId, stage.id)
    assert.equal(t.service.getStageObligation(room.id).action, "WAIT_WORKERS")
  } finally {
    t.cleanup()
  }
})

test("default run policy dispatches to 7 workers concurrently; old default run limits upgrade on reopen", async () => {
  assert.ok(DEFAULT_POLICY.maxConcurrentWakes >= 12)
  assert.ok(DEFAULT_POLICY.maxAutoWakes >= 30)
  assert.ok(DEFAULT_POLICY.maxPendingPerSession >= 12)
  const t = await setup()
  try {
    const room = await t.service.createRoom({ name: "many", mode: "managed" })
    const manager = await t.service.addMember(room.id, { runtime: "opencode", sessionId: "ses_many_mgr" }, { role: "manager", name: "mgr" })
    const workers = []
    for (let i = 0; i < 7; i++) {
      workers.push(await t.service.addMember(room.id, { runtime: "opencode", sessionId: `ses_many_${i}` }, { role: "worker", name: `w${i}` }))
    }
    t.service.startRun(room.id, "dispatch all", {
      maxAutoWakes: DEFAULT_POLICY.maxAutoWakes,
      reservedWakes: DEFAULT_POLICY.reservedWakes,
      maxConcurrentWakes: DEFAULT_POLICY.maxConcurrentWakes,
    })
    for (const w of workers) {
      const res = await t.service.assignTask({
        roomId: room.id,
        managerMemberId: manager.id,
        workerMemberId: w.id,
        objective: `task ${w.name}`,
      })
      assert.equal(res.task.state, "assigned")
      assert.equal(res.deliveries.queued, 1)
    }
    assert.equal(t.service.listTasks(room.id).filter((task) => task.state === "assigned").length, 7)

    // Simulate an old run with the previous restrictive defaults and reopen the store.
    t.store.run("UPDATE runs SET max_auto_wakes = 8, used_wakes = 2, max_concurrent_wakes = 2, max_pending_per_session = 3 WHERE room_id = ?", room.id)
  } finally {
    t.cleanup()
  }
  const dir = mkdtempSync(join(tmpdir(), "opencode-rooms-migrate-"))
  try {
    const store = await RoomStore.open(join(dir, "rooms.sqlite"))
    const service = new RoomService(store, new FakeAdapter(), { artifactsDir: join(dir, "artifacts") })
    const room = await service.createRoom({ name: "old", mode: "managed" })
    await service.addMember(room.id, { runtime: "opencode", sessionId: "ses_old_m" }, { role: "manager", name: "m" })
    const run = service.startRun(room.id, "old run")
    store.run("UPDATE runs SET max_auto_wakes = 8, used_wakes = 2, max_concurrent_wakes = 2, max_pending_per_session = 3 WHERE id = ?", run.id)
    store.close()
    const store2 = await RoomStore.open(join(dir, "rooms.sqlite"))
    const row = store2.get("SELECT max_auto_wakes, max_concurrent_wakes, max_pending_per_session FROM runs WHERE id = ?", run.id) as any
    assert.equal(row.max_auto_wakes, 30)
    assert.equal(row.max_concurrent_wakes, 12)
    assert.equal(row.max_pending_per_session, 12)
    store2.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("decision resolution keeps selected option + instruction; getRoomState exposes resolution for handled cards", async (ctx) => {
  const t = await setup()
  try {
    const { room, manager, workerA } = await managedRoom(t.service)
    const task = await t.service.assignTask({ roomId: room.id, managerMemberId: manager.id, workerMemberId: workerA.id, objective: "test" })
    const testReq = await t.service.requestDecision({
      roomId: room.id,
      managerMemberId: manager.id,
      category: "player_test",
      title: "check visuals",
      summary: "s",
      reasonForEscalation: "r",
      options: [
        { id: "pass", label: "测试通过", description: "ok", recommended: true },
        { id: "fail", label: "有问题", description: "fix" },
      ],
      recommendedOptionId: "pass",
      taskIds: [task.task.id],
      blockingScope: "task",
      test: { steps: ["launch"] },
    })
    const res = await t.service.resolveDecision({
      decisionId: testReq.id,
      kind: "new_instruction",
      selectedOptionId: "fail",
      instruction: "光线太暗，请提高曝光",
      idempotencyKey: "test-fail-note",
    })
    assert.equal(res.decision.state, "approved")
    assert.equal(res.resolution.selectedOptionId, "fail")
    assert.equal(res.resolution.instruction, "光线太暗，请提高曝光")
    assert.equal(res.resolution.kind, "new_instruction")
    assert.equal(t.service.getTask(task.task.id).state, "assigned")

    const roomState = t.service.getRoomState(room.id) as any
    const handled = roomState.decisions.find((d: any) => d.id === testReq.id)
    assert.equal(handled.resolution.selectedOptionId, "fail")
    assert.equal(handled.resolution.instruction, "光线太暗，请提高曝光")

    const d2 = await t.service.requestDecision({
      roomId: room.id,
      managerMemberId: manager.id,
      category: "direction",
      title: "pick",
      summary: "s",
      reasonForEscalation: "r",
      options: [{ id: "a", label: "A", description: "a" }],
    })
    await assert.rejects(
      () =>
        t.service.resolveDecision({
          decisionId: d2.id,
          kind: "new_instruction",
          selectedOptionId: "missing",
          instruction: "x",
          idempotencyKey: "bad-option-note",
        }),
      /invalid_option/,
    )
    const reads = [ctx.mock.method(t.store, "get"), ctx.mock.method(t.store, "all")]
    const snapshot = t.service.getRoomState(room.id) as any
    const resolutionReads = reads.flatMap((read) => read.mock.calls.map((call) => call.arguments[0]))
      .filter((sql) => /\bresolutions\b/i.test(sql))
    assert.equal(resolutionReads.length, 1)
    assert.deepEqual(snapshot.decisions.find((d: any) => d.id === testReq.id).resolution, res.resolution)
    assert.equal(snapshot.decisions.find((d: any) => d.id === d2.id).resolution, null)
  } finally {
    t.cleanup()
  }
})

test("policy gate: directions, budgets, cross-project, and dangerous actions require human or are denied", () => {
  assert.equal(evaluateAction({ actorRole: "manager", action: "task.assign" }), "allow")
  assert.equal(evaluateAction({ actorRole: "manager", action: "budget.increase" }), "deny")
  assert.equal(evaluateAction({ actorRole: "manager", action: "run.addBudget" }), "deny")
  assert.equal(evaluateAction({ actorRole: "human", action: "run.addBudget" }), "allow")
  assert.equal(evaluateAction({ actorRole: "manager", action: "x", scopeChange: true }), "require_human")
  assert.equal(evaluateAction({ actorRole: "manager", action: "x", crossProject: true }), "require_human")
  assert.equal(evaluateAction({ actorRole: "manager", action: "x", mentionAll: true }), "require_human")
  assert.equal(evaluateAction({ actorRole: "manager", action: "x", bypassPermissions: true }), "deny")
  assert.equal(evaluateAction({ actorRole: "manager", action: "task.review" }), "require_manager")
})
