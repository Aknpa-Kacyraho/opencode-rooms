import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { FakeAdapter } from "../src/adapter.ts"
import { evaluateAction } from "../src/policy.ts"
import { RoomService } from "../src/service.ts"
import { RoomStore } from "../src/store.ts"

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

async function managedRoom(service: RoomService) {
  const room = await service.createRoom({ name: "project", mode: "managed", objective: "ship it" })
  const manager = await service.addMember(room.id, { runtime: "opencode", sessionId: "ses_manager" }, { role: "manager", name: "manager" })
  const workerA = await service.addMember(room.id, { runtime: "opencode", sessionId: "ses_a" }, { role: "worker", name: "artist" })
  const workerB = await service.addMember(room.id, { runtime: "opencode", sessionId: "ses_b" }, { role: "worker", name: "designer" })
  const run = service.startRun(room.id, "v1")
  return { room, manager, workerA, workerB, run }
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

test("work run budget: reserved wake, exhaustion, and continue never resets budget", async () => {
  const t = await setup()
  try {
    const { room, manager, workerA, workerB } = await managedRoom(t.service)
    // shrink budgets for a deterministic test
    const run = t.service.getActiveRun(room.id)!
    t.store.run("UPDATE runs SET max_auto_wakes = 3, reserved_wakes = 1, max_chain_wakes = 10 WHERE id = ?", run.id)

    await t.service.assignTask({ roomId: room.id, managerMemberId: manager.id, workerMemberId: workerA.id, objective: "draw tree", completionMode: "passive" })
    assert.equal(t.service.getActiveRun(room.id)!.usedWakes, 1)
    await assert.rejects(
      () => t.service.assignTask({ roomId: room.id, managerMemberId: manager.id, workerMemberId: workerA.id, objective: "second" }),
      /worker_busy/,
    )
    const task2 = await t.service.assignTask({ roomId: room.id, managerMemberId: manager.id, workerMemberId: workerB.id, objective: "tune sound" })
    assert.equal(t.service.getActiveRun(room.id)!.usedWakes, 2)

    // Only the reserved manager wake remains: further worker assignment is skipped.
    const tasks = t.service.listTasks(room.id)
    const taskA = tasks.find((x) => x.assignedToMemberId === workerA.id)!
    await t.service.reportTask({ taskId: taskA.id, workerMemberId: workerA.id, type: "completed", text: "done" })
    // complete taskA to free workerA, then try assigning again
    t.store.run("UPDATE tasks SET state = 'done' WHERE id = ?", taskA.id)
    await assert.rejects(
      () => t.service.assignTask({ roomId: room.id, managerMemberId: manager.id, workerMemberId: workerA.id, objective: "third" }),
      /wake_failed.*budget_reserved_for_manager/,
    )
    assert.equal(t.service.listTasks(room.id).find((x) => x.objective === "third")?.state, "cancelled")
    assert.equal(t.service.getActiveRun(room.id)!.usedWakes, 2)

    // Manager's own wake still works using the reserved slot.
    const managerWake = await t.service.sendMessage({ roomId: room.id, senderKind: "member", senderMemberId: workerB.id, text: "blocked", targets: [manager.id] })
    assert.equal(managerWake.deliveries.queued, 1)
    assert.equal(t.service.getActiveRun(room.id)!.usedWakes, 3)
    assert.equal(t.service.getActiveRun(room.id)!.state, "budget_exhausted")

    assert.throws(() => t.service.resumeRun(run.id), /budget_exhausted/)
    t.service.addBudget(run.id, 2)
    assert.equal(t.service.getRun(run.id).state, "running")
    t.service.pauseRun(run.id)
    const resumed = t.service.resumeRun(run.id)
    assert.equal(resumed.usedWakes, 3)
    assert.equal(resumed.maxAutoWakes, 5)
    void task2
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

test("decision resolution still wakes manager after auto budget is exhausted", async () => {
  const t = await setup()
  try {
    const { room, manager, workerA } = await managedRoom(t.service)
    const run = t.service.getActiveRun(room.id)!
    t.store.run("UPDATE runs SET max_auto_wakes = 2, reserved_wakes = 1 WHERE id = ?", run.id)
    await t.service.assignTask({ roomId: room.id, managerMemberId: manager.id, workerMemberId: workerA.id, objective: "x" })
    await t.service.reportTask({ taskId: t.service.listTasks(room.id)[0].id, workerMemberId: workerA.id, type: "blocked", text: "stuck" })
    assert.equal(t.service.getActiveRun(room.id)!.usedWakes, 2)
    assert.equal(t.service.getActiveRun(room.id)!.state, "budget_exhausted")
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

test("concurrent assignments competing for the last auto wake: only one is queued", async () => {
  const t = await setup()
  try {
    const { room, manager, workerA, workerB } = await managedRoom(t.service)
    const run = t.service.getActiveRun(room.id)!
    t.store.run("UPDATE runs SET max_auto_wakes = 1, reserved_wakes = 0, max_chain_wakes = 10 WHERE id = ?", run.id)
    const results = await Promise.allSettled([
      t.service.assignTask({ roomId: room.id, managerMemberId: manager.id, workerMemberId: workerA.id, objective: "A" }),
      t.service.assignTask({ roomId: room.id, managerMemberId: manager.id, workerMemberId: workerB.id, objective: "B" }),
    ])
    const fulfilled = results.filter((r) => r.status === "fulfilled") as PromiseFulfilledResult<Awaited<ReturnType<typeof t.service.assignTask>>>[]
    const rejected = results.filter((r) => r.status === "rejected")
    assert.equal(fulfilled.length, 1)
    assert.equal(rejected.length, 1)
    assert.equal(fulfilled[0].value.deliveries.queued, 1)
    assert.match(String((rejected[0] as PromiseRejectedResult).reason), /budget_exhausted|run_not_running/)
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

test("budget exhaustion creates an actionable incident; resolving 'add' resumes the run", async () => {
  const t = await setup()
  try {
    const { room, run, manager, workerA } = await managedRoom(t.service)
    t.store.run("UPDATE runs SET max_auto_wakes = 1, reserved_wakes = 0 WHERE id = ?", run.id)
    await t.service.assignTask({ roomId: room.id, managerMemberId: manager.id, workerMemberId: workerA.id, objective: "exhaust" })
    assert.equal(t.service.getActiveRun(room.id)!.state, "budget_exhausted")
    const budget = t.service
      .listDecisions({ roomId: room.id, state: "pending" })
      .find((d) => d.title === "自动唤醒预算耗尽")
    assert.ok(budget, "expected a pending budget-exhausted incident")
    assert.equal(budget!.category, "incident")
    assert.equal(budget!.recommendedOptionId, "add")
    assert.equal(budget!.options.map((o) => o.id).join(","), "add,ack")
    const before = t.adapter.delivered.length
    const res = await t.service.resolveDecision({ decisionId: budget!.id, kind: "continue", idempotencyKey: "budget-add-1" })
    assert.equal(res.decision.state, "approved")
    assert.equal(t.service.getActiveRun(room.id)!.state, "running")
    assert.equal(t.service.getActiveRun(room.id)!.maxAutoWakes, 1 + 50)
    assert.equal(t.adapter.delivered.at(-1)!.member.id, manager.id)
    assert.ok(t.adapter.delivered.length > before)
  } finally {
    t.cleanup()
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
