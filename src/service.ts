import { createHash, randomUUID } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { AgentAdapter, DeliveryEnvelope } from "./adapter.ts"
import { evaluateAction, type ActionContext, type PolicyResult } from "./policy.ts"
import type { RoomStore } from "./store.ts"
import {
  DEFAULT_POLICY,
  type AgentRef,
  type Artifact,
  type DecisionCategory,
  type DecisionOption,
  type DecisionRequest,
  type DecisionResolution,
  type Delivery,
  type ExpectsReply,
  type ID,
  type MemberRole,
  type MessageKind,
  type PlayerTestPayload,
  type ReportType,
  type ResolutionKind,
  type Room,
  type RoomMember,
  type RoomMessage,
  type RoomPolicy,
  type RunState,
  type TaskState,
  type WorkOrder,
  type WorkReport,
  type WorkRun,
} from "./types.ts"

export class RoomError extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(`${code}: ${message}`)
    this.code = code
    this.name = "RoomError"
  }
}

export interface RoomServiceOptions {
  artifactsDir?: string
  now?: () => number
  id?: (prefix: string) => string
  policy?: Partial<RoomPolicy>
  adapter?: AgentAdapter
}

interface WakeOutcome {
  memberId: ID
  deliveryId: ID | null
  queued: boolean
  reason: string
}

const TERMINAL_RUN_STATES: RunState[] = ["completed", "cancelled"]
const ACTIVE_TASK_STATES: TaskState[] = ["assigned", "running", "blocked", "waiting_decision", "review"]
const BUDGET_EXHAUSTED_TITLE = "自动唤醒预算耗尽"
const BUDGET_EXHAUSTED_EXTRA_WAKES = 50

export class RoomService {
  private readonly now: () => number
  private readonly id: (prefix: string) => string
  private readonly policy: RoomPolicy
  private readonly artifactsDir: string
  private disposed = false
  readonly store: RoomStore
  readonly adapter: AgentAdapter

  /** Stop async dispatch from writing through a store that is about to be closed. */
  dispose(): void {
    this.disposed = true
  }

  constructor(store: RoomStore, adapter: AgentAdapter, options: RoomServiceOptions = {}) {
    this.store = store
    this.adapter = adapter
    this.now = options.now ?? (() => Date.now())
    this.id = options.id ?? ((prefix) => `${prefix}_${randomUUID().replaceAll("-", "").slice(0, 16)}`)
    this.policy = { ...DEFAULT_POLICY, ...(options.policy ?? {}) }
    this.artifactsDir = options.artifactsDir ?? join(process.cwd(), ".opencode-rooms-data")
  }

  // ---------- primitives ----------

  private audit(roomId: ID, actor: string, action: string, detail: unknown = {}): void {
    this.store.run(
      "INSERT INTO management_audit (room_id, actor, action, detail, created_at) VALUES (?, ?, ?, ?, ?)",
      roomId,
      actor,
      action,
      JSON.stringify(detail),
      this.now(),
    )
  }

  private mapRoom(r: any): Room {
    return {
      id: r.id,
      name: r.name,
      mode: r.mode,
      objective: r.objective,
      rootManagerMemberId: r.root_manager_member_id ?? null,
      hierarchyVersion: r.hierarchy_version,
      policyVersion: r.policy_version,
      maxHierarchyDepth: r.max_hierarchy_depth,
      createdAt: r.created_at,
      archivedAt: r.archived_at ?? null,
    }
  }

  private mapMember(r: any): RoomMember {
    return {
      id: r.id,
      roomId: r.room_id,
      agent: {
        runtime: r.runtime,
        sessionId: r.session_id,
        directory: r.directory ?? undefined,
        projectId: r.project_id ?? undefined,
        workspaceId: r.workspace_id ?? undefined,
      },
      name: r.name,
      role: r.role,
      reportsTo: r.reports_to ?? null,
      membershipEpoch: r.membership_epoch,
      roleEpoch: r.role_epoch,
      capabilities: JSON.parse(r.capabilities ?? "[]"),
      joinedAt: r.joined_at,
      leftAt: r.left_at ?? null,
    }
  }

  private mapMessage(r: any): RoomMessage {
    return {
      id: r.id,
      roomId: r.room_id,
      senderKind: r.sender_kind,
      senderMemberId: r.sender_member_id ?? null,
      kind: r.kind,
      text: r.text,
      targets: JSON.parse(r.targets ?? "[]"),
      expectsReply: r.expects_reply,
      chainId: r.chain_id ?? null,
      parentMessageId: r.parent_message_id ?? null,
      depth: r.depth,
      artifactRefs: JSON.parse(r.artifact_refs ?? "[]"),
      createdAt: r.created_at,
    }
  }

  private mapRun(r: any): WorkRun {
    return {
      id: r.id,
      roomId: r.room_id,
      objective: r.objective,
      state: r.state,
      maxAutoWakes: r.max_auto_wakes,
      usedWakes: r.used_wakes,
      reservedWakes: r.reserved_wakes,
      maxChainDepth: r.max_chain_depth,
      maxChainWakes: r.max_chain_wakes,
      maxConcurrentWakes: r.max_concurrent_wakes,
      maxPendingPerSession: r.max_pending_per_session,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }
  }

  private mapTask(r: any): WorkOrder {
    return {
      id: r.id,
      roomId: r.room_id,
      runId: r.run_id,
      assignedByMemberId: r.assigned_by_member_id,
      assignedToMemberId: r.assigned_to_member_id,
      objective: r.objective,
      acceptanceCriteria: JSON.parse(r.acceptance_criteria ?? "[]"),
      allowedScope: JSON.parse(r.allowed_scope ?? "[]"),
      forbiddenActions: JSON.parse(r.forbidden_actions ?? "[]"),
      state: r.state,
      completionMode: r.completion_mode,
      reviewRound: r.review_round,
      attemptCount: r.attempt_count,
      chainId: r.chain_id,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }
  }

  private mapReport(r: any): WorkReport {
    return {
      id: r.id,
      roomId: r.room_id,
      taskId: r.task_id,
      workerMemberId: r.worker_member_id,
      managerMemberId: r.manager_member_id ?? null,
      type: r.type,
      text: r.text,
      createdAt: r.created_at,
    }
  }

  private mapDecision(r: any): DecisionRequest {
    return {
      id: r.id,
      roomId: r.room_id,
      runId: r.run_id,
      sourceMemberId: r.source_member_id,
      submittedByManagerId: r.submitted_by_manager_id,
      taskIds: JSON.parse(r.task_ids ?? "[]"),
      category: r.category,
      title: r.title,
      summary: r.summary,
      reasonForEscalation: r.reason_for_escalation,
      impactIfDeferred: r.impact_if_deferred,
      options: JSON.parse(r.options ?? "[]"),
      test: r.test_payload ? JSON.parse(r.test_payload) : null,
      recommendedOptionId: r.recommended_option_id ?? null,
      blockingScope: r.blocking_scope,
      state: r.state,
      revision: r.revision,
      createdAt: r.created_at,
      resolvedAt: r.resolved_at ?? null,
    }
  }

  private mapResolution(r: any): DecisionResolution {
    return {
      id: r.id,
      requestId: r.request_id,
      requestRevision: r.request_revision,
      kind: r.kind,
      selectedOptionId: r.selected_option_id ?? null,
      instruction: r.instruction ?? null,
      resolvedBy: r.resolved_by,
      idempotencyKey: r.idempotency_key,
      createdAt: r.created_at,
    }
  }

  private mapArtifact(r: any): Artifact {
    return {
      id: r.id,
      roomId: r.room_id,
      publisherMemberId: r.publisher_member_id,
      name: r.name,
      mimeType: r.mime_type,
      sizeBytes: r.size_bytes,
      sha256: r.sha256,
      description: r.description,
      version: r.version,
      createdAt: r.created_at,
    }
  }

  private mapDelivery(r: any): Delivery {
    return {
      id: r.id,
      roomId: r.room_id,
      messageId: r.message_id ?? null,
      memberId: r.member_id,
      targetSessionId: r.target_session_id,
      reason: r.reason,
      state: r.state,
      externalMessageId: r.external_message_id ?? null,
      chainId: r.chain_id ?? null,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }
  }

  private getRoomRow(roomId: ID): Room {
    const row = this.store.get("SELECT * FROM rooms WHERE id = ?", roomId)
    if (!row) throw new RoomError("room_not_found", `Room not found: ${roomId}`)
    return this.mapRoom(row)
  }

  private getMemberRow(memberId: ID): RoomMember {
    const row = this.store.get("SELECT * FROM members WHERE id = ?", memberId)
    if (!row) throw new RoomError("member_not_found", `Member not found: ${memberId}`)
    return this.mapMember(row)
  }

  private requireActiveMember(roomId: ID, memberId: ID): RoomMember {
    const m = this.getMemberRow(memberId)
    if (m.roomId !== roomId || m.leftAt !== null) throw new RoomError("member_inactive", `Member ${memberId} is not active in room ${roomId}`)
    return m
  }

  private requireRole(roomId: ID, memberId: ID, roles: MemberRole[]): RoomMember {
    const m = this.requireActiveMember(roomId, memberId)
    if (!roles.includes(m.role)) throw new RoomError("forbidden", `Member ${m.name} (${m.role}) is not allowed to do this`)
    return m
  }

  private getRunRow(runId: ID): WorkRun {
    const row = this.store.get("SELECT * FROM runs WHERE id = ?", runId)
    if (!row) throw new RoomError("run_not_found", `Run not found: ${runId}`)
    return this.mapRun(row)
  }

  private getTaskRow(taskId: ID): WorkOrder {
    const row = this.store.get("SELECT * FROM tasks WHERE id = ?", taskId)
    if (!row) throw new RoomError("task_not_found", `Task not found: ${taskId}`)
    return this.mapTask(row)
  }

  private getDecisionRow(decisionId: ID): DecisionRequest {
    const row = this.store.get("SELECT * FROM decisions WHERE id = ?", decisionId)
    if (!row) throw new RoomError("decision_not_found", `Decision not found: ${decisionId}`)
    return this.mapDecision(row)
  }

  /**
   * Mark in-flight deliveries cancelled and refund the auto-wake budget they reserved.
   * Must run inside the caller's transaction. Restores runs that were budget_exhausted
   * only because of the refunded wakes.
   */
  private cancelDeliveryRows(
    rows: Array<{ id: ID; room_id: ID; chain_id: ID; run_id: ID | null; reason: string }>,
    now: number,
  ): number {
    let cancelled = 0
    const touchedRuns = new Set<ID>()
    for (const row of rows) {
      const changed = this.store.run(
        "UPDATE deliveries SET state = 'cancelled', updated_at = ? WHERE id = ? AND state IN ('queued','admitted','unknown')",
        now,
        row.id,
      ).changes
      if (changed <= 0) continue
      cancelled += changed
      if (row.run_id && !String(row.reason).startsWith("human")) {
        this.store.run("UPDATE runs SET used_wakes = MAX(used_wakes - 1, 0), updated_at = ? WHERE id = ?", now, row.run_id)
        this.store.run(
          "UPDATE chain_wakes SET wake_count = MAX(wake_count - 1, 0) WHERE chain_id = ? AND room_id = ?",
          row.chain_id,
          row.room_id,
        )
        touchedRuns.add(row.run_id)
      }
    }
    for (const runId of touchedRuns) {
      const pendingRoom = this.store.get(
        "SELECT COUNT(*) AS c FROM decisions WHERE run_id = ? AND state = 'pending' AND blocking_scope = 'room'",
        runId,
      ) as any
      this.store.run(
        `UPDATE runs SET state = CASE
           WHEN state = 'budget_exhausted' AND used_wakes < max_auto_wakes
             THEN CASE WHEN ? > 0 THEN 'waiting_decision' ELSE 'running' END
           ELSE state
         END, updated_at = ? WHERE id = ?`,
        Number(pendingRoom?.c ?? 0),
        now,
        runId,
      )
    }
    return cancelled
  }

  private cancelMemberDeliveries(memberId: ID, now: number): number {
    const rows = this.store.all(
      "SELECT id, room_id, chain_id, run_id, reason FROM deliveries WHERE member_id = ? AND state IN ('queued','admitted','unknown')",
      memberId,
    ) as Array<{ id: ID; room_id: ID; chain_id: ID; run_id: ID | null; reason: string }>
    return this.cancelDeliveryRows(rows, now)
  }

  private cancelRoomAutoDeliveries(roomId: ID, now: number): number {
    const rows = this.store.all(
      "SELECT id, room_id, chain_id, run_id, reason FROM deliveries WHERE room_id = ? AND state IN ('queued','admitted','unknown') AND reason LIKE 'auto:%'",
      roomId,
    ) as Array<{ id: ID; room_id: ID; chain_id: ID; run_id: ID | null; reason: string }>
    return this.cancelDeliveryRows(rows, now)
  }

  /**
   * End the managed workflow for a room: revoke every manager role, detach reporting
   * lines, cancel auto deliveries (refunding budgets), cancel open tasks and ordinary
   * pending decisions (player tests are preserved), and switch the room to flat mode.
   * Must run inside the caller's transaction.
   */
  private flattenManagedRoom(
    roomId: ID,
    actor: string,
    action: string,
    now: number,
    extraDetail: Record<string, unknown> = {},
  ): { revokedManagers: number; cancelledTasks: number; cancelledDecisions: number; cancelledDeliveries: number } {
    const managers = this.store.all(
      "SELECT id FROM members WHERE room_id = ? AND left_at IS NULL AND role = 'manager'",
      roomId,
    ) as Array<{ id: ID }>
    for (const row of managers) {
      this.store.run("UPDATE members SET role = 'worker', reports_to = NULL, role_epoch = role_epoch + 1 WHERE id = ?", row.id)
    }
    const cancelledDeliveries = this.cancelRoomAutoDeliveries(roomId, now)
    this.store.run("UPDATE members SET reports_to = NULL WHERE room_id = ? AND left_at IS NULL", roomId)
    const cancelledTasks = this.store.run(
      "UPDATE tasks SET state = 'cancelled', updated_at = ? WHERE room_id = ? AND state NOT IN ('done','failed','cancelled')",
      now,
      roomId,
    ).changes
    const cancelledDecisions = this.store.run(
      "UPDATE decisions SET state = 'cancelled', resolved_at = ? WHERE room_id = ? AND state = 'pending' AND category != 'player_test'",
      now,
      roomId,
    ).changes
    this.store.run(
      `UPDATE runs SET state = 'running', updated_at = ?
       WHERE room_id = ? AND state = 'waiting_decision'
         AND NOT EXISTS (SELECT 1 FROM decisions d WHERE d.run_id = runs.id AND d.state = 'pending' AND d.blocking_scope = 'room')`,
      now,
      roomId,
    )
    this.store.run(
      "UPDATE rooms SET mode = 'flat', root_manager_member_id = NULL, hierarchy_version = hierarchy_version + 1 WHERE id = ?",
      roomId,
    )
    this.audit(roomId, actor, action, {
      ...extraDetail,
      revokedManagers: managers.length,
      cancelledTasks,
      cancelledDecisions,
      cancelledDeliveries,
    })
    return { revokedManagers: managers.length, cancelledTasks, cancelledDecisions, cancelledDeliveries }
  }

  // ---------- rooms & membership (human administration) ----------

  async createRoom(input: { name: string; mode?: "flat" | "managed"; objective?: string; maxHierarchyDepth?: number; actor?: string }): Promise<Room> {
    if (input.mode !== undefined && input.mode !== "flat" && input.mode !== "managed") throw new RoomError("invalid_mode", "Room mode must be flat or managed")
    const id = this.id("room")
    const now = this.now()
    const mode = input.mode ?? "flat"
    this.store.run(
      `INSERT INTO rooms (id, name, mode, objective, root_manager_member_id, hierarchy_version, policy_version, max_hierarchy_depth, created_at)
       VALUES (?, ?, ?, ?, NULL, 1, 1, ?, ?)`,
      id,
      input.name,
      mode,
      input.objective ?? "",
      input.maxHierarchyDepth ?? 1,
      now,
    )
    this.audit(id, input.actor ?? "human", "room.create", { name: input.name, mode })
    return this.getRoomRow(id)
  }

  listRooms(): Room[] {
    return this.store.all("SELECT * FROM rooms WHERE archived_at IS NULL ORDER BY created_at DESC").map((r) => this.mapRoom(r))
  }

  listArchivedRooms(): Room[] {
    return this.store.all("SELECT * FROM rooms WHERE archived_at IS NOT NULL ORDER BY archived_at DESC").map((r) => this.mapRoom(r))
  }

  private requireWritableRoom(roomId: ID): Room {
    const room = this.getRoomRow(roomId)
    if (room.archivedAt !== null) throw new RoomError("room_archived", "This room is archived; restore it before making changes")
    return room
  }

  /** Archive a room: hide it from the active list, stop its run and queued deliveries, keep all history. */
  async archiveRoom(roomId: ID, actor = "human"): Promise<Room> {
    this.getRoomRow(roomId)
    const now = this.now()
    this.store.transaction(() => {
      this.store.run("UPDATE rooms SET archived_at = ? WHERE id = ? AND archived_at IS NULL", now, roomId)
      this.store.run("UPDATE deliveries SET state = 'cancelled', updated_at = ? WHERE room_id = ? AND state IN ('queued','admitted','unknown')", now, roomId)
      this.store.run("UPDATE runs SET state = 'cancelled', updated_at = ? WHERE room_id = ? AND state NOT IN ('completed','cancelled')", now, roomId)
      this.store.run("UPDATE tasks SET state = 'cancelled', updated_at = ? WHERE room_id = ? AND state NOT IN ('done','failed','cancelled')", now, roomId)
      this.store.run("UPDATE decisions SET state = 'cancelled', resolved_at = ? WHERE room_id = ? AND state = 'pending'", now, roomId)
      this.audit(roomId, actor, "room.archive")
    })
    return this.getRoomRow(roomId)
  }

  async unarchiveRoom(roomId: ID, actor = "human"): Promise<Room> {
    const room = this.getRoomRow(roomId)
    if (room.archivedAt === null) return room
    this.store.run("UPDATE rooms SET archived_at = NULL WHERE id = ?", roomId)
    this.audit(roomId, actor, "room.unarchive")
    return this.getRoomRow(roomId)
  }

  /** Permanently delete an archived room and its collaboration data. Shared artifact blobs are left in place. */
  async deleteRoom(roomId: ID, actor = "human"): Promise<{ deleted: true; roomId: ID }> {
    this.getRoomRow(roomId)
    this.store.transaction(() => {
      const room = this.getRoomRow(roomId)
      if (room.archivedAt === null) throw new RoomError("room_not_archived", "Archive the room before permanently deleting it")
      this.store.run("DELETE FROM resolutions WHERE request_id IN (SELECT id FROM decisions WHERE room_id = ?)", roomId)
      this.store.run("DELETE FROM reports WHERE room_id = ?", roomId)
      this.store.run("DELETE FROM tasks WHERE room_id = ?", roomId)
      this.store.run("DELETE FROM decisions WHERE room_id = ?", roomId)
      this.store.run("DELETE FROM deliveries WHERE room_id = ?", roomId)
      this.store.run("DELETE FROM messages WHERE room_id = ?", roomId)
      this.store.run("DELETE FROM artifacts WHERE room_id = ?", roomId)
      this.store.run("DELETE FROM members WHERE room_id = ?", roomId)
      this.store.run("DELETE FROM runs WHERE room_id = ?", roomId)
      this.store.run("DELETE FROM chain_wakes WHERE room_id = ?", roomId)
      this.store.run("DELETE FROM management_audit WHERE room_id = ?", roomId)
      this.store.run("DELETE FROM rooms WHERE id = ?", roomId)
    })
    return { deleted: true, roomId }
  }

  getRoom(roomId: ID): Room {
    return this.getRoomRow(roomId)
  }

  listMembers(roomId: ID, includeLeft = false): RoomMember[] {
    const sql = includeLeft
      ? "SELECT * FROM members WHERE room_id = ? ORDER BY joined_at"
      : "SELECT * FROM members WHERE room_id = ? AND left_at IS NULL ORDER BY joined_at"
    return this.store.all(sql, roomId).map((r) => this.mapMember(r))
  }

  findMemberBySession(roomId: ID, sessionId: string): RoomMember | undefined {
    const row = this.store.get("SELECT * FROM members WHERE room_id = ? AND session_id = ? AND left_at IS NULL ORDER BY joined_at DESC LIMIT 1", roomId, sessionId)
    return row ? this.mapMember(row) : undefined
  }

  findMembersBySession(sessionId: string): RoomMember[] {
    return this.store.all("SELECT * FROM members WHERE session_id = ? AND left_at IS NULL", sessionId).map((r) => this.mapMember(r))
  }

  async addMember(
    roomId: ID,
    ref: AgentRef,
    input: { role?: MemberRole; name?: string; actor?: string } = {},
  ): Promise<RoomMember> {
    const room = this.requireWritableRoom(roomId)
    if (!ref.sessionId) throw new RoomError("invalid_ref", "sessionId is required")
    const existing = this.store.get("SELECT id FROM members WHERE room_id = ? AND session_id = ? AND left_at IS NULL", roomId, ref.sessionId)
    if (existing) throw new RoomError("already_member", `Session ${ref.sessionId} is already in room ${roomId}`)
    const role = input.role ?? "worker"
    if (!["manager", "worker", "observer"].includes(role)) throw new RoomError("invalid_role", `Unsupported member role: ${String(role)}`)
    if (role === "manager" && room.rootManagerMemberId) {
      throw new RoomError("manager_exists", "Room already has a manager; use setManager")
    }
    if (room.mode === "managed" && role === "worker" && !room.rootManagerMemberId) {
      throw new RoomError("manager_required", "Add a manager first for a managed room")
    }
    const id = this.id("mem")
    let name = input.name?.trim() || `session-${ref.sessionId.slice(-4)}`
    // Keep names unique among active members so same-titled sessions from different
    // workspaces remain distinguishable in mentions and reports.
    const nameTaken = (candidate: string) =>
      !!this.store.get("SELECT id FROM members WHERE room_id = ? AND left_at IS NULL AND name = ?", roomId, candidate)
    if (nameTaken(name)) {
      const folder = (ref.directory ?? "").replace(/[\\/]+$/, "").split(/[\\/]/).filter(Boolean).pop()
      const base = folder ? `${name} (${folder})` : name
      name = base
      let n = 2
      while (nameTaken(name)) name = `${base} #${n++}`
    }
    const reportsTo = role === "worker" ? room.rootManagerMemberId : null
    const prev = this.store.get("SELECT MAX(membership_epoch) AS e FROM members WHERE room_id = ? AND session_id = ?", roomId, ref.sessionId) as any
    const epoch = Number(prev?.e ?? 0) + 1
    this.store.run(
      `INSERT INTO members (id, room_id, runtime, session_id, directory, project_id, workspace_id, name, role, reports_to, membership_epoch, role_epoch, capabilities, joined_at, left_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, '[]', ?, NULL)`,
      id,
      roomId,
      ref.runtime ?? "opencode",
      ref.sessionId,
      ref.directory ?? null,
      ref.projectId ?? null,
      ref.workspaceId ?? null,
      name,
      role,
      reportsTo,
      epoch,
      this.now(),
    )
    if (role === "manager") {
      this.store.transaction(() => {
        this.store.run(
          "UPDATE rooms SET root_manager_member_id = ?, hierarchy_version = hierarchy_version + 1, mode = 'managed' WHERE id = ?",
          id,
          roomId,
        )
        this.store.run("UPDATE members SET reports_to = ? WHERE room_id = ? AND left_at IS NULL AND role = 'worker'", id, roomId)
      })
    }
    this.audit(roomId, input.actor ?? "human", "member.add", { memberId: id, sessionId: ref.sessionId, role })
    return this.getMemberRow(id)
  }

  async removeMember(roomId: ID, memberId: ID, actor = "human"): Promise<{ member: RoomMember; cancelledDeliveries: number }> {
    this.requireWritableRoom(roomId)
    const member = this.requireActiveMember(roomId, memberId)
    const now = this.now()
    let cancelled = 0
    this.store.transaction(() => {
      this.store.run("UPDATE members SET left_at = ?, membership_epoch = membership_epoch + 1 WHERE id = ?", now, memberId)
      cancelled = this.cancelMemberDeliveries(memberId, now)
      if (member.role === "manager") {
        const next = this.store.get(
          "SELECT id FROM members WHERE room_id = ? AND left_at IS NULL AND role = 'manager' ORDER BY joined_at LIMIT 1",
          roomId,
        ) as { id?: ID } | undefined
        if (next?.id) {
          this.store.run(
            "UPDATE rooms SET root_manager_member_id = ?, hierarchy_version = hierarchy_version + 1 WHERE id = ?",
            next.id,
            roomId,
          )
          this.store.run(
            "UPDATE members SET reports_to = ? WHERE room_id = ? AND left_at IS NULL AND role = 'worker'",
            next.id,
            roomId,
          )
          this.audit(roomId, actor, "member.remove", { memberId, newManagerId: next.id })
        } else {
          // Removing the last Manager ends the managed workflow: return to flat and close open work.
          this.flattenManagedRoom(roomId, actor, "member.remove", now, { memberId })
        }
      } else {
        this.audit(roomId, actor, "member.remove", { memberId })
      }
    })
    return { member: this.getMemberRow(memberId), cancelledDeliveries: cancelled }
  }

  /**
   * Switch room mode. "flat" ends the managed workflow: every Manager becomes a Worker,
   * reporting lines clear, auto deliveries cancel, open tasks and ordinary pending
   * decisions are cancelled (player tests are kept), and the room becomes flat.
   * "managed" requires an existing manager (use setManager to appoint one first).
   */
  async setRoomMode(
    roomId: ID,
    mode: "flat" | "managed",
    actor = "human",
  ): Promise<{ room: Room; revokedManagers: number; cancelledTasks: number; cancelledDecisions: number }> {
    const room = this.requireWritableRoom(roomId)
    if (mode !== "flat" && mode !== "managed") throw new RoomError("invalid_mode", "Room mode must be flat or managed")
    if (mode === "managed" && !room.rootManagerMemberId) {
      throw new RoomError("manager_required", "Appoint a Manager first; a managed room needs one")
    }
    if (room.mode === mode) return { room, revokedManagers: 0, cancelledTasks: 0, cancelledDecisions: 0 }
    const now = this.now()
    let result = { revokedManagers: 0, cancelledTasks: 0, cancelledDecisions: 0 }
    this.store.transaction(() => {
      if (mode === "flat") {
        const flat = this.flattenManagedRoom(roomId, actor, "management.setMode", now, { from: room.mode, to: mode })
        result = {
          revokedManagers: flat.revokedManagers,
          cancelledTasks: flat.cancelledTasks,
          cancelledDecisions: flat.cancelledDecisions,
        }
      } else {
        this.store.run("UPDATE rooms SET mode = 'managed', hierarchy_version = hierarchy_version + 1 WHERE id = ?", roomId)
        this.audit(roomId, actor, "management.setMode", { from: room.mode, to: mode, revokedManagers: 0 })
      }
    })
    return { room: this.getRoomRow(roomId), ...result }
  }

  async setManager(roomId: ID, memberId: ID, actor = "human"): Promise<{ room: Room; manager: RoomMember }> {
    this.requireWritableRoom(roomId)
    const target = this.requireActiveMember(roomId, memberId)
    const now = this.now()
    this.store.transaction(() => {
      const prev = this.getRoomRow(roomId).rootManagerMemberId
      if (prev && prev !== memberId) {
        this.store.run("UPDATE members SET role = 'worker', reports_to = ?, role_epoch = role_epoch + 1 WHERE id = ?", memberId, prev)
        this.cancelMemberDeliveries(prev, now)
      }
      this.store.run("UPDATE members SET role = 'manager', reports_to = NULL, role_epoch = role_epoch + 1 WHERE id = ?", memberId)
      this.store.run(
        "UPDATE members SET reports_to = ? WHERE room_id = ? AND left_at IS NULL AND id != ? AND role = 'worker'",
        memberId,
        roomId,
        memberId,
      )
      this.store.run(
        "UPDATE rooms SET root_manager_member_id = ?, hierarchy_version = hierarchy_version + 1, mode = CASE WHEN mode = 'flat' THEN 'managed' ELSE mode END WHERE id = ?",
        memberId,
        roomId,
      )
      this.audit(roomId, actor, "management.setManager", { from: prev, to: memberId, targetRole: target.role })
    })
    return { room: this.getRoomRow(roomId), manager: this.getMemberRow(memberId) }
  }

  // ---------- runs & budget ----------

  getActiveRun(roomId: ID): WorkRun | undefined {
    const row = this.store.get(
      "SELECT * FROM runs WHERE room_id = ? AND state NOT IN ('completed','cancelled') ORDER BY created_at DESC LIMIT 1",
      roomId,
    )
    return row ? this.mapRun(row) : undefined
  }

  startRun(roomId: ID, objective: string, overrides: Partial<RoomPolicy> = {}, actor = "human"): WorkRun {
    const room = this.requireWritableRoom(roomId)
    const active = this.getActiveRun(roomId)
    if (active) throw new RoomError("run_active", `Room ${roomId} already has an active run ${active.id}`)
    const p = { ...this.policy, ...overrides }
    const bad = (msg: string) => {
      throw new RoomError("invalid_policy", msg)
    }
    const intIn = (name: string, value: number, min: number, max: number) => {
      if (!Number.isInteger(value) || value < min || value > max) bad(`${name} must be an integer in [${min}, ${max}]`)
    }
    intIn("maxAutoWakes", p.maxAutoWakes, 1, 1000)
    intIn("reservedWakes", p.reservedWakes, 0, p.maxAutoWakes)
    intIn("maxChainDepth", p.maxChainDepth, 0, 20)
    intIn("maxChainWakes", p.maxChainWakes, 1, p.maxAutoWakes)
    intIn("maxConcurrentWakes", p.maxConcurrentWakes, 1, 100)
    intIn("maxPendingPerSession", p.maxPendingPerSession, 1, 100)
    intIn("maxReviewRounds", p.maxReviewRounds, 0, 10)
    intIn("maxActiveTasksPerWorker", p.maxActiveTasksPerWorker, 1, 10)
    const id = this.id("run")
    const now = this.now()
    this.store.run(
      `INSERT INTO runs (id, room_id, objective, state, max_auto_wakes, used_wakes, reserved_wakes, max_chain_depth, max_chain_wakes, max_concurrent_wakes, max_pending_per_session, created_at, updated_at)
       VALUES (?, ?, ?, 'running', ?, 0, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      roomId,
      objective || room.objective,
      p.maxAutoWakes,
      p.reservedWakes,
      p.maxChainDepth,
      p.maxChainWakes,
      p.maxConcurrentWakes,
      p.maxPendingPerSession,
      now,
      now,
    )
    this.audit(roomId, actor, "run.start", { runId: id, objective })
    return this.getRunRow(id)
  }

  private ensureRun(roomId: ID): WorkRun {
    this.requireWritableRoom(roomId)
    const active = this.getActiveRun(roomId)
    if (active) return active
    const anyRun = this.store.get("SELECT id FROM runs WHERE room_id = ? LIMIT 1", roomId)
    if (anyRun) throw new RoomError("run_inactive", "No active run; a human must start a new run")
    return this.startRun(roomId, this.getRoomRow(roomId).objective, {}, "system")
  }

  getRun(runId: ID): WorkRun {
    return this.getRunRow(runId)
  }

  pauseRun(runId: ID, emergency = false, actor = "human"): WorkRun {
    const run = this.getRunRow(runId)
    if (run.state === "cancelled" || run.state === "completed") throw new RoomError("run_closed", `Run is already ${run.state}`)
    const now = this.now()
    this.store.transaction(() => {
      this.store.run("UPDATE runs SET state = 'paused', updated_at = ? WHERE id = ?", now, runId)
      if (emergency) {
        this.store.run(
          "UPDATE deliveries SET state = 'cancelled', updated_at = ? WHERE room_id = ? AND state IN ('queued','admitted','unknown')",
          now,
          run.roomId,
        )
      }
      this.audit(run.roomId, actor, emergency ? "run.emergencyStop" : "run.pause", { runId })
    })
    return this.getRunRow(runId)
  }

  resumeRun(runId: ID, actor = "human"): WorkRun {
    const run = this.getRunRow(runId)
    if (run.state === "cancelled" || run.state === "completed") throw new RoomError("run_closed", `Run is already ${run.state}`)
    if (run.state === "budget_exhausted" || run.usedWakes >= run.maxAutoWakes) {
      throw new RoomError("budget_exhausted", "Add budget before resuming; continuing never resets budget")
    }
    const pending = this.store.get("SELECT COUNT(*) AS c FROM decisions WHERE run_id = ? AND state = 'pending'", runId) as any
    if (run.state === "waiting_decision" || Number(pending?.c ?? 0) > 0) {
      throw new RoomError("pending_decisions", "Resolve pending human decisions before resuming")
    }
    this.store.run("UPDATE runs SET state = 'running', updated_at = ? WHERE id = ?", this.now(), runId)
    this.audit(run.roomId, actor, "run.resume", { runId })
    return this.getRunRow(runId)
  }

  addBudget(runId: ID, extraWakes: number, actor = "human"): WorkRun {
    if (!Number.isInteger(extraWakes) || extraWakes < 1) throw new RoomError("invalid_budget", "extraWakes must be a positive integer")
    const now = this.now()
    this.store.transaction(() => {
      const run = this.getRunRow(runId)
      if (run.state === "cancelled" || run.state === "completed") throw new RoomError("run_closed", `Run is already ${run.state}`)
      const roomBlock = this.store.get("SELECT COUNT(*) AS c FROM decisions WHERE run_id = ? AND state = 'pending' AND blocking_scope = 'room'", runId) as any
      const nextState = Number(roomBlock?.c ?? 0) > 0 ? "waiting_decision" : run.state === "budget_exhausted" ? "running" : run.state
      this.store.run("UPDATE runs SET max_auto_wakes = max_auto_wakes + ?, state = ?, updated_at = ? WHERE id = ?", extraWakes, nextState, now, runId)
      // Adding budget resolves the pending budget alert; stale cards must not block resume.
      this.store.run(
        "UPDATE decisions SET state = 'cancelled', resolved_at = ? WHERE run_id = ? AND state = 'pending' AND category = 'incident' AND title = ?",
        now,
        runId,
        BUDGET_EXHAUSTED_TITLE,
      )
      this.audit(run.roomId, actor, "run.addBudget", { runId, extraWakes })
    })
    return this.getRunRow(runId)
  }

  cancelRun(runId: ID, actor = "human"): WorkRun {
    const run = this.getRunRow(runId)
    const now = this.now()
    this.store.transaction(() => {
      this.store.run("UPDATE runs SET state = 'cancelled', updated_at = ? WHERE id = ?", now, runId)
      this.store.run("UPDATE deliveries SET state = 'cancelled', updated_at = ? WHERE room_id = ? AND state IN ('queued','admitted','unknown')", now, run.roomId)
      this.store.run("UPDATE tasks SET state = 'cancelled', updated_at = ? WHERE run_id = ? AND state NOT IN ('done','failed','cancelled')", now, runId)
      this.store.run("UPDATE decisions SET state = 'cancelled', resolved_at = ? WHERE run_id = ? AND state = 'pending'", now, runId)
      this.audit(run.roomId, actor, "run.cancel", { runId })
    })
    return this.getRunRow(runId)
  }

  evaluatePolicy(ctx: ActionContext): PolicyResult {
    return evaluateAction(ctx)
  }

  // ---------- messages & delivery ----------

  listMessages(roomId: ID, options: { since?: number; limit?: number } = {}): RoomMessage[] {
    const limit = Math.min(Math.max(options.limit ?? 100, 1), 500)
    const rows = options.since
      ? this.store.all("SELECT * FROM messages WHERE room_id = ? AND created_at > ? ORDER BY created_at ASC LIMIT ?", roomId, options.since, limit)
      : this.store.all("SELECT * FROM (SELECT * FROM messages WHERE room_id = ? ORDER BY created_at DESC LIMIT ?) ORDER BY created_at ASC", roomId, limit)
    return rows.map((r) => this.mapMessage(r))
  }

  listDeliveries(roomId?: ID): Delivery[] {
    const rows = roomId
      ? this.store.all("SELECT * FROM deliveries WHERE room_id = ? ORDER BY created_at DESC", roomId)
      : this.store.all("SELECT * FROM deliveries ORDER BY created_at DESC")
    return rows.map((r) => this.mapDelivery(r))
  }

  /** Called from the native session.inbox.delivered event; matches the exact inbox item ID. */
  markDeliveredByInbox(sessionId: string, inboxId: string): number {
    return this.store.run(
      "UPDATE deliveries SET state = 'delivered', updated_at = ? WHERE target_session_id = ? AND external_message_id = ? AND state IN ('admitted','unknown')",
      this.now(),
      sessionId,
      inboxId,
    ).changes
  }

  markCancelledByInbox(sessionId: string, inboxId: string): number {
    const now = this.now()
    let changed = 0
    this.store.transaction(() => {
      const row = this.store.get(
        "SELECT * FROM deliveries WHERE target_session_id = ? AND external_message_id = ? AND state IN ('queued','admitted','unknown') LIMIT 1",
        sessionId,
        inboxId,
      ) as any
      if (!row) return
      changed = this.store.run("UPDATE deliveries SET state = 'cancelled', updated_at = ? WHERE id = ?", now, row.id).changes
      if (changed > 0 && !String(row.reason).startsWith("human")) {
        if (row.run_id) {
          this.store.run("UPDATE runs SET used_wakes = MAX(used_wakes - 1, 0), updated_at = ? WHERE id = ?", now, row.run_id)
          this.store.run("UPDATE runs SET state = 'running' WHERE id = ? AND state = 'budget_exhausted' AND used_wakes < max_auto_wakes", row.run_id)
        }
        this.store.run("UPDATE chain_wakes SET wake_count = MAX(wake_count - 1, 0) WHERE chain_id = ? AND room_id = ?", row.chain_id, row.room_id)
      }
    })
    return changed
  }

  private countChainWakes(roomId: ID, chainId: ID): number {
    const row = this.store.get("SELECT wake_count FROM chain_wakes WHERE chain_id = ? AND room_id = ?", chainId, roomId) as any
    return Number(row?.wake_count ?? 0)
  }

  /**
   * When a managed run first hits budget_exhausted, immediately create ONE actionable
   * human incident instead of waiting for the stall watchdog (which only watches running runs).
   * Returns true when a new decision was inserted. Must run inside a transaction.
   */
  private ensureBudgetExhaustedIncident(runId: ID, now: number): boolean {
    const run = this.getRunRow(runId)
    const room = this.getRoomRow(run.roomId)
    if (room.mode !== "managed" || !room.rootManagerMemberId) return false
    const manager = this.store.get(
      "SELECT id FROM members WHERE id = ? AND room_id = ? AND left_at IS NULL AND role = 'manager'",
      room.rootManagerMemberId,
      run.roomId,
    ) as { id?: ID } | undefined
    if (!manager?.id) return false
    const existing = this.store.get(
      "SELECT id FROM decisions WHERE room_id = ? AND run_id = ? AND state = 'pending' AND category = 'incident' AND title = ? LIMIT 1",
      run.roomId,
      runId,
      BUDGET_EXHAUSTED_TITLE,
    )
    if (existing) return false
    const id = this.id("dec")
    const options: DecisionOption[] = [
      {
        id: "add",
        label: `追加 ${BUDGET_EXHAUSTED_EXTRA_WAKES} 次并继续`,
        description: `增加 ${BUDGET_EXHAUSTED_EXTRA_WAKES} 次自动唤醒预算，并唤醒 Manager 继续推进`,
        recommended: true,
      },
      { id: "ack", label: "先停在这里", description: "保持暂停，不唤醒任何人" },
    ]
    this.store.run(
      `INSERT INTO decisions (id, room_id, run_id, source_member_id, submitted_by_manager_id, task_ids, category, title, summary, reason_for_escalation, impact_if_deferred, options, recommended_option_id, blocking_scope, state, revision, created_at, resolved_at, test_payload)
       VALUES (?, ?, ?, ?, ?, '[]', 'incident', ?, ?, ?, ?, ?, 'add', 'none', 'pending', 1, ?, NULL, NULL)`,
      id,
      run.roomId,
      runId,
      manager.id,
      manager.id,
      BUDGET_EXHAUSTED_TITLE,
      `本轮自动唤醒预算（${run.maxAutoWakes} 次）已用完，Manager 无法继续自动推进。`,
      "自动推进触发预算上限",
      "房间会自动停止，直到追加预算或人工介入",
      JSON.stringify(options),
      now,
    )
    this.audit(run.roomId, "system", "run.budgetExhausted", { runId, decisionId: id })
    return true
  }

  private reserveWake(roomId: ID, member: RoomMember, chainId: ID, depth: number, humanOrigin: string | null = null): { ok: true; run: WorkRun | null; deliveryId: ID } | { ok: false; reason: string } {
    const now = this.now()
    if (humanOrigin) {
      // Human-initiated wake (decision answer, human @mention) is not an automatic agent wake:
      // it does not consume the auto-wake budget and still works while a room is paused.
      const deliveryId = this.id("dlv")
      this.store.run(
        `INSERT INTO deliveries (id, room_id, message_id, member_id, target_session_id, reason, state, external_message_id, chain_id, run_id, created_at, updated_at)
         VALUES (?, ?, NULL, ?, ?, ?, 'queued', NULL, ?, NULL, ?, ?)`,
        deliveryId,
        roomId,
        member.id,
        member.agent.sessionId,
        humanOrigin,
        chainId,
        now,
        now,
      )
      return { ok: true, run: this.getActiveRun(roomId) ?? null, deliveryId }
    }
    const run = this.ensureRun(roomId)
    if (run.state === "paused" || run.state === "cancelled" || run.state === "completed" || run.state === "waiting_decision") return { ok: false, reason: `run_${run.state}` }
    if (run.state === "budget_exhausted") return { ok: false, reason: "budget_exhausted" }
    if (depth > run.maxChainDepth) return { ok: false, reason: "chain_depth_exceeded" }
    const chainUsed = this.countChainWakes(roomId, chainId)
    if (chainUsed >= run.maxChainWakes) return { ok: false, reason: "chain_budget_exhausted" }
    const isManager = member.role === "manager"
    const workerLimit = run.maxAutoWakes - run.reservedWakes
    if (run.usedWakes >= run.maxAutoWakes) return { ok: false, reason: "budget_exhausted" }
    if (!isManager && run.usedWakes >= workerLimit) return { ok: false, reason: "budget_reserved_for_manager" }
    const pending = this.store.get(
      "SELECT COUNT(*) AS c FROM deliveries WHERE member_id = ? AND state IN ('queued','admitted','unknown')",
      member.id,
    ) as any
    if (Number(pending?.c ?? 0) >= run.maxPendingPerSession) return { ok: false, reason: "pending_limit" }
    const inflight = this.store.get(
      "SELECT COUNT(*) AS c FROM deliveries WHERE room_id = ? AND state IN ('queued','admitted','unknown')",
      roomId,
    ) as any
    if (Number(inflight?.c ?? 0) >= run.maxConcurrentWakes) return { ok: false, reason: "concurrency_limit" }
    const deliveryId = this.id("dlv")
    this.store.run(
      `INSERT INTO deliveries (id, room_id, message_id, member_id, target_session_id, reason, state, external_message_id, chain_id, run_id, created_at, updated_at)
       VALUES (?, ?, NULL, ?, ?, ?, 'queued', NULL, ?, ?, ?, ?)`,
      deliveryId,
      roomId,
      member.id,
      member.agent.sessionId,
      `auto:${member.role}`,
      chainId,
      run.id,
      now,
      now,
    )
    this.store.run("UPDATE runs SET used_wakes = used_wakes + 1, updated_at = ? WHERE id = ?", now, run.id)
    this.store.run(
      `INSERT INTO chain_wakes (chain_id, room_id, wake_count) VALUES (?, ?, 1)
       ON CONFLICT(chain_id, room_id) DO UPDATE SET wake_count = wake_count + 1`,
      chainId,
      roomId,
    )
    if (this.getRunRow(run.id).usedWakes >= run.maxAutoWakes) {
      const exhausted = this.store.run(
        "UPDATE runs SET state = 'budget_exhausted', updated_at = ? WHERE id = ? AND state != 'budget_exhausted'",
        now,
        run.id,
      ).changes
      if (exhausted > 0) this.ensureBudgetExhaustedIncident(run.id, now)
    }
    return { ok: true, run: this.getRunRow(run.id), deliveryId }
  }

  private async dispatch(deliveryId: ID, envelopeBase: Omit<DeliveryEnvelope, "deliveryId">): Promise<Delivery> {
    const row = this.store.get("SELECT * FROM deliveries WHERE id = ?", deliveryId) as any
    try {
      const receipt = await this.adapter.deliver({ ...envelopeBase, deliveryId })
      if (this.disposed) return this.mapDelivery(row ?? { id: deliveryId, room_id: envelopeBase.roomId, member_id: envelopeBase.member.id, target_session_id: envelopeBase.member.agent.sessionId, reason: "", state: "cancelled", created_at: this.now(), updated_at: this.now() })
      const nextState = receipt.state === "unknown" ? "unknown" : "admitted"
      // Conditional write: if the delivery was cancelled while we awaited the transport,
      // never revive it as admitted/unknown.
      this.store.run(
        "UPDATE deliveries SET state = ?, external_message_id = ?, updated_at = ? WHERE id = ? AND state = 'queued'",
        nextState,
        receipt.externalMessageId ?? null,
        this.now(),
        deliveryId,
      )
    } catch (error) {
      if (this.disposed) return this.mapDelivery(row ?? { id: deliveryId, room_id: envelopeBase.roomId, member_id: envelopeBase.member.id, target_session_id: envelopeBase.member.agent.sessionId, reason: "", state: "cancelled", created_at: this.now(), updated_at: this.now() })
      const now = this.now()
      const marked = this.store.run("UPDATE deliveries SET state = 'failed', updated_at = ? WHERE id = ? AND state = 'queued'", now, deliveryId).changes
      // Refund the reserved wake so a transport failure does not silently burn budget.
      if (marked > 0 && row && !String(row.reason).startsWith("human")) {
        const runId = row.run_id ?? null
        if (runId) {
          this.store.run("UPDATE runs SET used_wakes = MAX(used_wakes - 1, 0), updated_at = ? WHERE id = ?", now, runId)
          this.store.run("UPDATE runs SET state = 'running' WHERE id = ? AND state = 'budget_exhausted' AND used_wakes < max_auto_wakes", runId)
        }
        this.store.run("UPDATE chain_wakes SET wake_count = MAX(wake_count - 1, 0) WHERE chain_id = ? AND room_id = ?", row.chain_id, row.room_id)
      }
    }
    return this.mapDelivery(this.store.get("SELECT * FROM deliveries WHERE id = ?", deliveryId))
  }

  private async wakeMembers(
    roomId: ID,
    members: RoomMember[],
    message: RoomMessage,
    chainId: ID,
    depth: number,
    reason: string,
    render: (member: RoomMember) => string,
    humanOrigin: string | null = null,
  ): Promise<{ queued: number; skipped: Array<{ memberId: ID; reason: string }> }> {
    const skipped: Array<{ memberId: ID; reason: string }> = []
    const planned: Array<{ deliveryId: ID; member: RoomMember }> = []
    const humanInitiated = message.senderKind === "human" ? (humanOrigin ?? "human_manual") : null
    this.store.transaction(() => {
      for (const member of members) {
        if (member.leftAt !== null) {
          skipped.push({ memberId: member.id, reason: "member_inactive" })
          continue
        }
        const res = this.reserveWake(roomId, member, chainId, depth, humanInitiated)
        if (!res.ok) {
          skipped.push({ memberId: member.id, reason: res.reason })
          continue
        }
        this.store.run("UPDATE deliveries SET message_id = ? WHERE id = ?", message.id, res.deliveryId)
        planned.push({ deliveryId: res.deliveryId, member })
      }
    })
    if (skipped.length > 0) {
      this.store.run(
        "INSERT INTO messages (id, room_id, sender_kind, sender_member_id, kind, text, targets, expects_reply, chain_id, parent_message_id, depth, artifact_refs, created_at) VALUES (?, ?, 'system', NULL, 'system', ?, '[]', 'no', ?, ?, ?, '[]', ?)",
        this.id("msg"),
        roomId,
        `wake skipped: ${skipped.map((s) => `${s.memberId}=${s.reason}`).join(", ")}`,
        chainId,
        message.id,
        depth,
        this.now(),
      )
    }
    let queued = 0
    for (const p of planned) {
      // Re-check right before dispatch: a pause / cancel that happened while we were
      // dispatching an earlier target must stop remaining automatic deliveries.
      if (!humanInitiated) {
        const run = this.getActiveRun(roomId)
        if (!run || run.state === "paused" || run.state === "cancelled" || run.state === "completed" || run.state === "waiting_decision") {
          const now = this.now()
          const row = this.store.get("SELECT * FROM deliveries WHERE id = ?", p.deliveryId) as any
          this.store.run("UPDATE deliveries SET state = 'cancelled', updated_at = ? WHERE id = ? AND state = 'queued'", now, p.deliveryId)
          if (row?.state === "queued") {
            this.store.run("UPDATE runs SET used_wakes = MAX(used_wakes - 1, 0), updated_at = ? WHERE id = ?", now, run?.id ?? "")
            this.store.run("UPDATE chain_wakes SET wake_count = MAX(wake_count - 1, 0) WHERE chain_id = ? AND room_id = ?", chainId, roomId)
          }
          skipped.push({ memberId: p.member.id, reason: `run_${run?.state ?? "missing"}` })
          continue
        }
      }
      const text = render(p.member)
      const delivery = await this.dispatch(p.deliveryId, {
        roomId,
        member: p.member,
        text,
        description: `[rooms] ${message.kind} in ${roomId}`,
        metadata: {
          source: "opencode-rooms",
          roomId,
          messageId: message.id,
          senderMemberId: message.senderMemberId,
          chainId,
        },
        delivery: "queue",
      })
      if (delivery.state === "admitted" || delivery.state === "unknown") queued++
      else skipped.push({ memberId: p.member.id, reason: "delivery_failed" })
    }
    return { queued, skipped }
  }

  async sendMessage(input: {
    roomId: ID
    senderKind: "human" | "member" | "system"
    senderMemberId?: ID | null
    kind?: MessageKind
    text: string
    targets?: ID[]
    expectsReply?: ExpectsReply
    parentMessageId?: ID | null
    chainId?: ID | null
    depth?: number
    artifactRefs?: ID[]
    allowMentionAll?: boolean
    origin?: string
    passive?: boolean
  }): Promise<{ message: RoomMessage; deliveries: { queued: number; skipped: Array<{ memberId: ID; reason: string }> } }> {
    const room = this.requireWritableRoom(input.roomId)
    const text = input.text?.trim()
    if (!text) throw new RoomError("empty_message", "Message text is required")
    let sender: RoomMember | null = null
    if (input.senderKind === "member") {
      if (!input.senderMemberId) throw new RoomError("sender_required", "senderMemberId is required")
      sender = this.requireActiveMember(input.roomId, input.senderMemberId)
    }
    let parent: RoomMessage | undefined
    if (input.parentMessageId) {
      const r = this.store.get("SELECT * FROM messages WHERE id = ?", input.parentMessageId)
      if (!r) throw new RoomError("parent_not_found", "Parent message not found")
      parent = this.mapMessage(r)
      if (parent.roomId !== input.roomId) throw new RoomError("parent_room_mismatch", "Parent message is in another room")
    }
    let targets = [...new Set(input.targets ?? [])]
    // A human speaking in the room defaults to "@all": everyone hears it and is woken.
    // Only an explicit passive note skips waking members.
    if (input.senderKind === "human" && targets.length === 0 && !input.passive) {
      targets = this.listMembers(input.roomId).filter((m) => m.id !== input.senderMemberId).map((m) => m.id)
    }
    const members: RoomMember[] = []
    for (const id of targets) {
      const m = this.requireActiveMember(input.roomId, id)
      members.push(m)
    }
    if (input.senderMemberId && targets.includes(input.senderMemberId)) {
      throw new RoomError("self_target", "A member cannot wake itself")
    }
    if (input.senderKind === "member" && sender && targets.length > 1 && !input.allowMentionAll) {
      throw new RoomError("mention_all_forbidden", "Agents cannot @all; mention members individually or ask a human")
    }
    let inheritedChain: string | null = null
    let inheritedDepth = 0
    if (!parent && !input.chainId && input.senderKind === "member" && input.senderMemberId) {
      // Agents cannot reset a causal chain by omitting parentMessageId: inherit the chain
      // that woke this member most recently so chain depth/budget still binds.
      const last = this.store.get(
        "SELECT chain_id FROM deliveries WHERE room_id = ? AND member_id = ? AND chain_id IS NOT NULL ORDER BY created_at DESC LIMIT 1",
        input.roomId,
        input.senderMemberId,
      ) as any
      if (last?.chain_id) {
        inheritedChain = last.chain_id
        const maxRow = this.store.get("SELECT MAX(depth) AS d FROM messages WHERE room_id = ? AND chain_id = ?", input.roomId, last.chain_id) as any
        inheritedDepth = Number(maxRow?.d ?? 0) + 1
      }
    }
    const chainId = parent?.chainId ?? input.chainId ?? inheritedChain ?? this.id("chain")
    const depth = parent ? parent.depth + 1 : (input.depth ?? inheritedDepth)
    const kind: MessageKind = input.kind ?? (targets.length > 0 ? "mention" : "post")
    const id = this.id("msg")
    const now = this.now()
    this.store.run(
      `INSERT INTO messages (id, room_id, sender_kind, sender_member_id, kind, text, targets, expects_reply, chain_id, parent_message_id, depth, artifact_refs, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      input.roomId,
      input.senderKind,
      input.senderMemberId ?? null,
      kind,
      text,
      JSON.stringify(targets),
      input.expectsReply ?? "if_useful",
      chainId,
      input.parentMessageId ?? null,
      depth,
      JSON.stringify(input.artifactRefs ?? []),
      now,
    )
    const message = this.mapMessage(this.store.get("SELECT * FROM messages WHERE id = ?", id))
    let deliveries: { queued: number; skipped: Array<{ memberId: ID; reason: string }> } = { queued: 0, skipped: [] }
    if (members.length > 0) {
      const senderName = sender?.name ?? (input.senderKind === "human" ? "human" : "system")
      deliveries = await this.wakeMembers(
        input.roomId,
        members,
        message,
        chainId,
        depth,
        kind,
        (m) =>
          `[Room "${room.name}" | ${senderName} -> @${m.name}${kind === "reply" ? " (reply)" : ""}]\n${text}\n` +
          `expects_reply: ${message.expectsReply}. Reply with the room tools (room_send / room_task_report); do not send acknowledgements.`,
        input.senderKind === "human" ? (input.origin ?? "human_manual") : null,
      )
    }
    return { message, deliveries }
  }

  async postStatus(memberId: ID, roomId: ID, text: string): Promise<RoomMessage> {
    this.requireActiveMember(roomId, memberId)
    const res = await this.sendMessage({ roomId, senderKind: "member", senderMemberId: memberId, kind: "status", text, expectsReply: "no" })
    return res.message
  }

  // ---------- tasks & reports ----------

  listTasks(roomId: ID, runId?: ID): WorkOrder[] {
    const rows = runId
      ? this.store.all("SELECT * FROM tasks WHERE room_id = ? AND run_id = ? ORDER BY created_at", roomId, runId)
      : this.store.all("SELECT * FROM tasks WHERE room_id = ? ORDER BY created_at", roomId)
    return rows.map((r) => this.mapTask(r))
  }

  getTask(taskId: ID): WorkOrder {
    return this.getTaskRow(taskId)
  }

  async assignTask(input: {
    roomId: ID
    managerMemberId: ID
    workerMemberId: ID
    objective: string
    acceptanceCriteria?: string[]
    allowedScope?: string[]
    forbiddenActions?: string[]
    completionMode?: "passive" | "notify_manager"
  }): Promise<{ task: WorkOrder; message: RoomMessage; deliveries: { queued: number; skipped: Array<{ memberId: ID; reason: string }> } }> {
    const manager = this.requireRole(input.roomId, input.managerMemberId, ["manager"])
    const worker = this.requireActiveMember(input.roomId, input.workerMemberId)
    if (worker.role !== "worker") throw new RoomError("invalid_worker", "Tasks can only be assigned to workers")
    if (worker.reportsTo !== manager.id) throw new RoomError("not_report", "Worker does not report to this manager")
    const run = this.ensureRun(input.roomId)
    if (run.state !== "running") throw new RoomError("run_not_running", `Run state is ${run.state}`)
    const activeTasks = this.store.get(
      `SELECT COUNT(*) AS c FROM tasks WHERE assigned_to_member_id = ? AND state IN ('assigned','running','blocked','waiting_decision','review')`,
      worker.id,
    ) as any
    if (Number(activeTasks?.c ?? 0) >= this.policy.maxActiveTasksPerWorker) {
      throw new RoomError("worker_busy", "Worker already has an active task")
    }
    const objective = input.objective?.trim()
    if (!objective) throw new RoomError("empty_objective", "Task objective is required")
    const id = this.id("task")
    const chainId = this.id("chain")
    const now = this.now()
    const task: WorkOrder = {
      id,
      roomId: input.roomId,
      runId: run.id,
      assignedByMemberId: manager.id,
      assignedToMemberId: worker.id,
      objective,
      acceptanceCriteria: input.acceptanceCriteria ?? [],
      allowedScope: input.allowedScope ?? [],
      forbiddenActions: input.forbiddenActions ?? [],
      state: "assigned",
      completionMode: input.completionMode ?? "notify_manager",
      reviewRound: 0,
      attemptCount: 1,
      chainId,
      createdAt: now,
      updatedAt: now,
    }
    this.store.run(
      `INSERT INTO tasks (id, room_id, run_id, assigned_by_member_id, assigned_to_member_id, objective, acceptance_criteria, allowed_scope, forbidden_actions, state, completion_mode, review_round, attempt_count, chain_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'assigned', ?, 0, 1, ?, ?, ?)`,
      id,
      input.roomId,
      run.id,
      manager.id,
      worker.id,
      objective,
      JSON.stringify(task.acceptanceCriteria),
      JSON.stringify(task.allowedScope),
      JSON.stringify(task.forbiddenActions),
      task.completionMode,
      chainId,
      now,
      now,
    )
    const text =
      `Task ${id} assigned to ${worker.name}.\nObjective: ${objective}\n` +
      `Acceptance: ${task.acceptanceCriteria.join("; ") || "(none provided)"}\n` +
      `Allowed scope: ${task.allowedScope.join("; ") || "(task objective only)"}\n` +
      `Forbidden: ${task.forbiddenActions.join("; ") || "(none stated)"}\n` +
      `Completion report mode: ${task.completionMode}.\n` +
      `Report with room_task_report (progress / checkpoint / completed / blocked / decision_needed). Do not send acknowledgements.`
    const sent = await this.sendMessage({
      roomId: input.roomId,
      senderKind: "member",
      senderMemberId: manager.id,
      kind: "mention",
      text,
      targets: [worker.id],
      expectsReply: "yes",
      chainId,
      depth: 0,
    })
    if (sent.deliveries.queued === 0) {
      const reason = sent.deliveries.skipped[0]?.reason ?? "wake_skipped"
      this.store.run("UPDATE tasks SET state = 'cancelled', updated_at = ? WHERE id = ?", this.now(), id)
      throw new RoomError("wake_failed", `Worker was not woken (${reason}); task was not assigned`)
    }
    return { task, message: sent.message, deliveries: sent.deliveries }
  }

  async reportTask(input: { taskId: ID; workerMemberId: ID; type: ReportType; text: string }): Promise<{ report: WorkReport; task: WorkOrder; deliveries: { queued: number; skipped: Array<{ memberId: ID; reason: string }> } }> {
    const task = this.getTaskRow(input.taskId)
    this.requireWritableRoom(task.roomId)
    const worker = this.requireActiveMember(task.roomId, input.workerMemberId)
    if (task.assignedToMemberId !== worker.id) throw new RoomError("not_assignee", "Only the assigned worker can report this task")
    if (["done", "failed", "cancelled"].includes(task.state)) throw new RoomError("task_closed", `Task is already ${task.state}`)
    if (task.state === "waiting_decision") throw new RoomError("task_waiting_decision", "Task is waiting for a human decision; wait for the resolution before reporting again")
    if (task.state === "review") throw new RoomError("task_in_review", "Task is waiting for the manager's review; do not report again until it is approved or sent back")
    const text = input.text?.trim()
    if (!text) throw new RoomError("empty_report", "Report text is required")
    const now = this.now()
    const manager = this.findManagerOf(worker)
    let nextState: TaskState = task.state
    let wakeManager = false
    switch (input.type) {
      case "progress":
        nextState = "running"
        break
      case "checkpoint":
        nextState = "running"
        break
      case "completed":
        nextState = "review"
        wakeManager = task.completionMode === "notify_manager"
        break
      case "blocked":
        nextState = "blocked"
        wakeManager = true
        break
      case "decision_needed":
        nextState = "blocked"
        wakeManager = true
        break
      case "critical_incident":
        wakeManager = true
        break
    }
    const reportId = this.id("rep")
    this.store.run(
      "INSERT INTO reports (id, room_id, task_id, worker_member_id, manager_member_id, type, text, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      reportId,
      task.roomId,
      task.id,
      worker.id,
      manager?.id ?? null,
      input.type,
      text,
      now,
    )
    this.store.run("UPDATE tasks SET state = ?, updated_at = ? WHERE id = ?", nextState, now, task.id)
    let deliveries: { queued: number; skipped: Array<{ memberId: ID; reason: string }> } = { queued: 0, skipped: [] }
    if (wakeManager && manager) {
      const sent = await this.sendMessage({
        roomId: task.roomId,
        senderKind: "member",
        senderMemberId: worker.id,
        kind: "mention",
        text: `[Task report | ${input.type}] Task ${task.id}: ${text}`,
        targets: [manager.id],
        expectsReply: "yes",
        chainId: task.chainId,
        depth: 1,
      })
      deliveries = sent.deliveries
    }
    return {
      report: this.mapReport(this.store.get("SELECT * FROM reports WHERE id = ?", reportId)),
      task: this.getTaskRow(task.id),
      deliveries,
    }
  }

  private findManagerOf(worker: RoomMember): RoomMember | null {
    if (!worker.reportsTo) return null
    const row = this.store.get("SELECT * FROM members WHERE id = ?", worker.reportsTo)
    if (!row) return null
    const m = this.mapMember(row)
    return m.leftAt === null ? m : null
  }

  async reviewTask(input: {
    taskId: ID
    managerMemberId: ID
    decision: "approve" | "rework" | "cancel"
    note?: string
  }): Promise<{ task: WorkOrder; message: RoomMessage | null; deliveries: { queued: number; skipped: Array<{ memberId: ID; reason: string }> } }> {
    const task = this.getTaskRow(input.taskId)
    this.requireWritableRoom(task.roomId)
    const manager = this.requireRole(task.roomId, input.managerMemberId, ["manager"])
    if (["done", "failed", "cancelled"].includes(task.state)) throw new RoomError("task_closed", `Task is already ${task.state}`)
    const now = this.now()
    const note = input.note?.trim() ?? ""
    if (input.decision === "approve") {
      if (task.state !== "review") throw new RoomError("task_not_in_review", "Only a task in review can be approved")
      this.store.run("UPDATE tasks SET state = 'done', updated_at = ? WHERE id = ?", now, task.id)
      return { task: this.getTaskRow(task.id), message: null, deliveries: { queued: 0, skipped: [] } }
    }
    if (input.decision === "cancel") {
      this.store.run("UPDATE tasks SET state = 'cancelled', updated_at = ? WHERE id = ?", now, task.id)
      return { task: this.getTaskRow(task.id), message: null, deliveries: { queued: 0, skipped: [] } }
    }
    // rework
    if (task.state !== "review" && task.state !== "blocked") throw new RoomError("task_not_reviewable", "Only a completed or blocked task can be sent back for rework")
    if (task.reviewRound >= this.policy.maxReviewRounds) {
      throw new RoomError("review_limit", "Automatic rework limit reached; escalate to the human with room_decision_request")
    }
    const previousState = task.state
    this.store.run(
      "UPDATE tasks SET state = 'assigned', review_round = review_round + 1, attempt_count = attempt_count + 1, updated_at = ? WHERE id = ?",
      now,
      task.id,
    )
    const worker = this.getMemberRow(task.assignedToMemberId)
    const sent = await this.sendMessage({
      roomId: task.roomId,
      senderKind: "member",
      senderMemberId: manager.id,
      kind: "mention",
      text: `[Task rework #${task.reviewRound + 1}] Task ${task.id} sent back by ${manager.name}: ${note || "please address the review feedback and re-report"}`,
      targets: worker.leftAt === null ? [worker.id] : [],
      expectsReply: "yes",
      chainId: task.chainId,
      depth: 1,
      passive: worker.leftAt !== null,
    })
    if (sent.deliveries.queued === 0) {
      this.store.run(
        "UPDATE tasks SET state = ?, review_round = MAX(review_round - 1, 0), attempt_count = MAX(attempt_count - 1, 1), updated_at = ? WHERE id = ?",
        previousState,
        this.now(),
        task.id,
      )
      const reason = sent.deliveries.skipped[0]?.reason ?? "wake_skipped"
      throw new RoomError("wake_failed", `Worker was not woken (${reason}); rework was not sent`)
    }
    return { task: this.getTaskRow(task.id), message: sent.message, deliveries: sent.deliveries }
  }

  listReports(taskId: ID): WorkReport[] {
    return this.store.all("SELECT * FROM reports WHERE task_id = ? ORDER BY created_at", taskId).map((r) => this.mapReport(r))
  }

  // ---------- decisions ----------

  /**
   * Safety net for stalled management: a Worker reported blocked/completed (review) but the
   * Manager did not act within `timeoutMs` (e.g. ignored its wake or is stuck). Create ONE
   * pending human decision (incident) so the room does not silently sleep. Returns count created.
   */
  escalateStalledTasks(timeoutMs = 180000, now = this.now()): number {
    const cutoff = now - timeoutMs
    let created = 0
    this.store.transaction(() => {
      const rows = this.store.all(
        `SELECT t.id AS task_id, t.room_id, t.objective, t.state, t.assigned_by_member_id, t.updated_at AS task_updated_at,
                r.name AS room_name, r.root_manager_member_id, m.name AS worker_name
         FROM tasks t
         JOIN rooms r ON r.id = t.room_id
         JOIN runs rn ON rn.id = t.run_id AND rn.room_id = t.room_id
         LEFT JOIN members m ON m.id = t.assigned_to_member_id
         WHERE t.state IN ('blocked', 'review')
           AND t.updated_at <= ?
           AND r.archived_at IS NULL
           AND r.root_manager_member_id IS NOT NULL
           AND rn.state = 'running'`,
        cutoff,
      ) as Array<Record<string, any>>
      for (const row of rows) {
        // Skip if the task already has a pending decision, or if the human acknowledged
        // ("ack") a stalled incident after the task was last updated. A later task update
        // (manager/worker action) re-arms escalation.
        const covered = this.store.get(
          `SELECT d.id FROM decisions d
           LEFT JOIN resolutions res ON res.request_id = d.id
           WHERE d.room_id = ? AND d.task_ids LIKE ?
             AND (d.state = 'pending'
                  OR (d.state = 'approved' AND res.selected_option_id = 'ack' AND d.created_at >= ?))
           LIMIT 1`,
          row.room_id,
          `%\"${row.task_id}\"%`,
          row.task_updated_at,
        )
        if (covered) continue
        const room = this.getRoomRow(row.room_id)
        const manager = room.rootManagerMemberId ? this.getMemberRow(room.rootManagerMemberId) : null
        if (manager && manager.leftAt === null) {
          // A queued/admitted wake means the Manager has not had a chance to process it yet.
          // Unknown/stuck deliveries longer than 3x the timeout stop suppressing the alert.
          const inFlight = this.store.get(
            "SELECT MAX(updated_at) AS latest FROM deliveries WHERE member_id = ? AND state IN ('queued','admitted','unknown')",
            manager.id,
          ) as any
          if (inFlight?.latest != null && Number(inFlight.latest) > now - timeoutMs * 3) continue
          // If the Manager received a wake after this task update (the report itself or any
          // other activity), start the stall clock from that delivery time instead.
          const recentDelivery = this.store.get(
            "SELECT MAX(updated_at) AS latest FROM deliveries WHERE member_id = ? AND state = 'delivered' AND updated_at > ?",
            manager.id,
            row.task_updated_at,
          ) as any
          if (recentDelivery?.latest != null && Number(recentDelivery.latest) > cutoff) continue
        }
        const submitter =
          manager && manager.leftAt === null
            ? manager
            : this.store.get("SELECT id FROM members WHERE id = ? AND left_at IS NULL", row.assigned_by_member_id)
              ? this.getMemberRow(row.assigned_by_member_id)
              : null
        if (!submitter) continue
        const id = this.id("dec")
        const stateLabel = row.state === "review" ? "完成待审核" : "阻塞"
        this.store.run(
          `INSERT INTO decisions (id, room_id, run_id, source_member_id, submitted_by_manager_id, task_ids, category, title, summary, reason_for_escalation, impact_if_deferred, options, recommended_option_id, blocking_scope, state, revision, created_at, resolved_at, test_payload)
           VALUES (?, ?, ?, ?, ?, ?, 'incident', ?, ?, ?, ?, ?, 'wake', 'task', 'pending', 1, ?, NULL, NULL)`,
          id,
          row.room_id,
          this.getActiveRun(row.room_id)?.id ?? "stalled",
          row.assigned_by_member_id,
          submitter.id,
          JSON.stringify([row.task_id]),
          `任务停滞：${row.worker_name ?? "Worker"} 的汇报未被 Manager 处理`,
          `任务 ${row.task_id}「${row.objective}」当前为「${stateLabel}」，超过 ${Math.round(timeoutMs / 60000)} 分钟没有 Manager 动作。`,
          "自动升级：Manager 没有处理 Worker 的 blocked/completed 汇报，房间可能全员空闲",
          "任务停住，不会继续推进",
          JSON.stringify([
            { id: "wake", label: "唤醒 Manager 继续处理", description: "重新唤醒当前 Manager 接手这个任务", recommended: true },
            { id: "ack", label: "我知道了，稍后处理", description: "仅标记已处理，不再唤醒 Manager（任务保持原状态）" },
          ]),
          now,
        )
        // Put the task in waiting_decision only for review/blocked? Keep its state stable so Manager can still review.
        this.audit(row.room_id, "system", "task.stalled", { taskId: row.task_id, decisionId: id })
        created++
      }
    })
    return created
  }

  async requestDecision(input: {
    roomId: ID
    managerMemberId: ID
    category: DecisionCategory
    title: string
    summary: string
    reasonForEscalation: string
    impactIfDeferred?: string
    options: DecisionOption[]
    recommendedOptionId?: string | null
    taskIds?: ID[]
    blockingScope?: "none" | "task" | "dependency_group" | "room"
    sourceMemberId?: ID
    test?: PlayerTestPayload | null
  }): Promise<DecisionRequest> {
    const member = this.requireActiveMember(input.roomId, input.managerMemberId)
    const roomRow = this.requireWritableRoom(input.roomId)
    const hasManager = !!roomRow.rootManagerMemberId
    const isPlayerTest = input.category === "player_test"
    // In a managed room only the Manager may escalate ordinary decisions, but any member
    // (including a Worker) may submit a player_test request directly: the user must see it.
    if (hasManager && !isPlayerTest && (member.id !== roomRow.rootManagerMemberId || member.role !== "manager")) {
      throw new RoomError("forbidden", "This room has a Manager; raise decisions through the Manager instead of submitting them directly")
    }
    // Flat room without a Manager (or a managed room whose Manager left): any active member may escalate.
    const manager = member
    const run = this.ensureRun(input.roomId)
    if (isPlayerTest) {
      if (!input.test || !Array.isArray(input.test.steps) || input.test.steps.length === 0) {
        throw new RoomError("invalid_test", "player_test requires a test payload with at least one step")
      }
      if (input.test.launch && !["url", "command", "file"].includes(input.test.launch.kind)) {
        throw new RoomError("invalid_test", "launch.kind must be url, command or file")
      }
      if (input.test.launch && !input.test.launch.value?.trim()) {
        throw new RoomError("invalid_test", "launch.value is required when launch is provided")
      }
    }
    if (!input.title?.trim()) throw new RoomError("invalid_decision", "Decision title is required")
    if (!Array.isArray(input.options) || input.options.length === 0) throw new RoomError("invalid_decision", "At least one option is required")
    const optionIds = new Set<string>()
    for (const o of input.options) {
      if (!o.id || !o.label) throw new RoomError("invalid_option", "Each option needs id and label")
      if (optionIds.has(o.id)) throw new RoomError("invalid_option", "Duplicate option id")
      optionIds.add(o.id)
    }
    const recommended = input.recommendedOptionId ?? input.options.find((o) => o.recommended)?.id ?? null
    if (recommended && !optionIds.has(recommended)) throw new RoomError("invalid_option", "recommendedOptionId must match an option")
    const taskIds = input.taskIds ?? []
    for (const tid of taskIds) {
      const t = this.getTaskRow(tid)
      if (t.roomId !== input.roomId) throw new RoomError("task_room_mismatch", "Decision references a task in another room")
      if (["done", "failed", "cancelled"].includes(t.state)) throw new RoomError("task_closed", `Decision cannot reference a task that is already ${t.state}`)
    }
    const blockingScope = input.blockingScope ?? (isPlayerTest && taskIds.length > 0 ? "task" : "none")
    const id = this.id("dec")
    const now = this.now()
    this.store.transaction(() => {
      this.store.run(
        `INSERT INTO decisions (id, room_id, run_id, source_member_id, submitted_by_manager_id, task_ids, category, title, summary, reason_for_escalation, impact_if_deferred, options, recommended_option_id, blocking_scope, state, revision, created_at, resolved_at, test_payload)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', 1, ?, NULL, ?)`,
        id,
        input.roomId,
        run.id,
        input.sourceMemberId ?? manager.id,
        manager.id,
        JSON.stringify(taskIds),
        input.category,
        input.title.trim(),
        input.summary ?? "",
        input.reasonForEscalation ?? "",
        input.impactIfDeferred ?? "",
        JSON.stringify(input.options),
        recommended,
        blockingScope,
        now,
        input.test ? JSON.stringify(input.test) : null,
      )
      if (blockingScope !== "none") {
        for (const tid of taskIds) {
          this.store.run("UPDATE tasks SET state = 'waiting_decision', updated_at = ? WHERE id = ?", now, tid)
        }
        if (blockingScope === "room" && run.state === "running") {
          this.store.run("UPDATE runs SET state = 'waiting_decision', updated_at = ? WHERE id = ?", now, run.id)
        }
      }
    })
    // Record a passive room message; no model wake.
    await this.sendMessage({
      roomId: input.roomId,
      senderKind: "member",
      senderMemberId: manager.id,
      kind: "post",
      text: `[Decision needed] ${input.title.trim()} (${id}) — waiting for human`,
      expectsReply: "no",
      chainId: run.id,
    })
    return this.getDecisionRow(id)
  }

  listDecisions(filter: { roomId?: ID; state?: string } = {}): DecisionRequest[] {
    const clauses: string[] = []
    const params: unknown[] = []
    if (filter.roomId) {
      clauses.push("room_id = ?")
      params.push(filter.roomId)
    }
    if (filter.state) {
      clauses.push("state = ?")
      params.push(filter.state)
    }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : ""
    return this.store.all(`SELECT * FROM decisions ${where} ORDER BY created_at DESC`, ...params).map((r) => this.mapDecision(r))
  }

  getDecision(decisionId: ID): DecisionRequest {
    return this.getDecisionRow(decisionId)
  }

  getResolutionForRequest(requestId: ID): DecisionResolution | undefined {
    const row = this.store.get("SELECT * FROM resolutions WHERE request_id = ? ORDER BY created_at DESC LIMIT 1", requestId)
    return row ? this.mapResolution(row) : undefined
  }

  async resolveDecision(input: {
    decisionId: ID
    kind: ResolutionKind
    selectedOptionId?: string | null
    instruction?: string | null
    idempotencyKey: string
    resolvedBy?: string
  }): Promise<{ decision: DecisionRequest; resolution: DecisionResolution; duplicate: boolean; deliveries: { queued: number; skipped: Array<{ memberId: ID; reason: string }> } }> {
    if (!input.idempotencyKey) throw new RoomError("idempotency_required", "idempotencyKey is required")
    if (!["select_option", "reject", "new_instruction", "continue"].includes(input.kind)) {
      throw new RoomError("invalid_resolution_kind", `Unsupported resolution kind: ${String(input.kind)}`)
    }
    const existing = this.store.get("SELECT * FROM resolutions WHERE idempotency_key = ?", input.idempotencyKey)
    if (existing) {
      const resolution = this.mapResolution(existing)
      if (resolution.requestId !== input.decisionId) {
        throw new RoomError("idempotency_conflict", "idempotencyKey was already used for a different decision")
      }
      return {
        decision: this.getDecisionRow(resolution.requestId),
        resolution,
        duplicate: true,
        deliveries: { queued: 0, skipped: [] },
      }
    }
    const decision = this.getDecisionRow(input.decisionId)
    if (decision.state !== "pending") throw new RoomError("decision_not_pending", `Decision is already ${decision.state}`)
    let selected = input.selectedOptionId ?? null
    if (input.kind === "select_option") {
      if (!selected || !decision.options.some((o) => o.id === selected)) throw new RoomError("invalid_option", "selectedOptionId must match an option")
    } else if (input.kind === "continue") {
      selected = decision.recommendedOptionId ?? null
    } else if (input.kind === "new_instruction") {
      if (!input.instruction?.trim()) throw new RoomError("instruction_required", "instruction is required for new_instruction")
    }
    const resolutionId = this.id("res")
    const now = this.now()
    const nextState = input.kind === "reject" ? "rejected" : "approved"
    const resumed: Array<{ taskId: ID; workerId: ID }> = []
    this.store.transaction(() => {
      this.store.run(
        "INSERT INTO resolutions (id, request_id, request_revision, kind, selected_option_id, instruction, resolved_by, idempotency_key, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        resolutionId,
        decision.id,
        decision.revision,
        input.kind,
        selected,
        input.instruction ?? null,
        input.resolvedBy ?? "human",
        input.idempotencyKey,
        now,
      )
      this.store.run("UPDATE decisions SET state = ?, revision = revision + 1, resolved_at = ? WHERE id = ?", nextState, now, decision.id)
      // Budget-exhausted incident: "add" raises the run budget and resumes before waking the Manager.
      if (decision.category === "incident" && decision.title === BUDGET_EXHAUSTED_TITLE && selected === "add") {
        const runRow = this.store.get("SELECT * FROM runs WHERE id = ?", decision.runId) as any
        if (runRow && runRow.state !== "cancelled" && runRow.state !== "completed") {
          const roomBlock = this.store.get(
            "SELECT COUNT(*) AS c FROM decisions WHERE run_id = ? AND state = 'pending' AND blocking_scope = 'room'",
            decision.runId,
          ) as any
          const nextRunState =
            Number(roomBlock?.c ?? 0) > 0 ? "waiting_decision" : runRow.state === "budget_exhausted" ? "running" : runRow.state
          this.store.run(
            "UPDATE runs SET max_auto_wakes = max_auto_wakes + ?, state = ?, updated_at = ? WHERE id = ?",
            BUDGET_EXHAUSTED_EXTRA_WAKES,
            nextRunState,
            now,
            decision.runId,
          )
          this.store.run(
            "UPDATE decisions SET state = 'cancelled', resolved_at = ? WHERE run_id = ? AND state = 'pending' AND category = 'incident' AND title = ?",
            now,
            decision.runId,
            BUDGET_EXHAUSTED_TITLE,
          )
        }
      }
      const newTaskState: TaskState | null = nextState === "rejected" ? "cancelled" : "assigned"
      for (const tid of decision.taskIds) {
        const t = this.getTaskRow(tid)
        if (t.state === "waiting_decision" && newTaskState) {
          const otherPending = this.store.get(
            "SELECT COUNT(*) AS c FROM decisions WHERE run_id = ? AND state = 'pending' AND task_ids LIKE ?",
            decision.runId,
            `%"${t.id}"%`,
          ) as any
          if (Number(otherPending?.c ?? 0) > 0) continue
          this.store.run("UPDATE tasks SET state = ?, updated_at = ? WHERE id = ?", newTaskState, now, t.id)
          if (newTaskState === "assigned") resumed.push({ taskId: t.id, workerId: t.assignedToMemberId })
        }
      }
      // Recompute room-level blocking uniformly: only resume when no pending decisions remain.
      const pendingElsewhere = this.store.get(
        "SELECT COUNT(*) AS c FROM decisions WHERE run_id = ? AND state = 'pending' AND blocking_scope = 'room'",
        decision.runId,
      ) as any
      if (Number(pendingElsewhere?.c ?? 0) === 0) {
        this.store.run("UPDATE runs SET state = 'running', updated_at = ? WHERE id = ? AND state = 'waiting_decision'", now, decision.runId)
      }
      // Acting on a stalled-task incident (wake / new instruction / reject) restarts the
      // watchdog cooldown so it does not immediately re-escalate before the Manager acts.
      if (decision.category === "incident" && selected !== "ack") {
        for (const tid of decision.taskIds) {
          this.store.run("UPDATE tasks SET updated_at = ? WHERE id = ? AND room_id = ?", now, tid, decision.roomId)
        }
      }
    })
    const chosen = decision.options.find((o) => o.id === selected)
    if (decision.category === "incident" && selected === "ack") {
      return {
        decision: this.getDecisionRow(decision.id),
        resolution: this.mapResolution(this.store.get("SELECT * FROM resolutions WHERE id = ?", resolutionId)),
        duplicate: false,
        deliveries: { queued: 0, skipped: [] },
      }
    }
    const incidentNote =
      decision.category === "incident" && decision.taskIds.length > 0
        ? `\nStalled task alert: task(s) ${decision.taskIds.join(", ")} had no Manager action. Take over now: reply to the worker, review the task with room_task_review, or raise room_decision_request if the human must choose. Do not just acknowledge.`
        : ""
    const resolutionText =
      `[Decision ${decision.id} resolved by human]\nKind: ${input.kind}\n` +
      (selected ? `Selected: ${selected}${chosen ? ` (${chosen.label})` : ""}\n` : "") +
      (input.instruction ? `Instruction: ${input.instruction}\n` : "") +
      `State: ${nextState}. Continue coordinating within the existing scope and budget.` +
      incidentNote
    // Human decision wakes the current Manager (if the submitter was replaced) as a human-initiated chain.
    let manager = this.getMemberRow(decision.submittedByManagerId)
    const roomNow = this.getRoomRow(decision.roomId)
    if (decision.category !== "player_test" && roomNow.rootManagerMemberId && roomNow.rootManagerMemberId !== manager.id) {
      const current = this.getMemberRow(roomNow.rootManagerMemberId)
      if (current.leftAt === null) manager = current
    }
    const msg = await this.sendMessage({
      roomId: decision.roomId,
      senderKind: "human",
      kind: "mention",
      text: resolutionText,
      targets: manager.leftAt === null ? [manager.id] : [],
      expectsReply: "yes",
      chainId: this.id("chain"),
      depth: 0,
      origin: "human_decision",
      // If the submitter has left the room, keep the resolution as a passive record
      // instead of letting the human-sender default broadcast wake every member.
      passive: manager.leftAt !== null,
    })
    const deliveries = { queued: msg.deliveries.queued, skipped: [...msg.deliveries.skipped] }
    const woken = new Set<ID>()
    if (manager.leftAt === null) woken.add(manager.id)
    // Unblocked tasks: wake their assignees with the human's decision so work actually resumes.
    for (const r of resumed) {
      if (woken.has(r.workerId)) continue
      const worker = this.getMemberRow(r.workerId)
      if (worker.leftAt !== null) continue
      woken.add(worker.id)
      const wmsg = await this.sendMessage({
        roomId: decision.roomId,
        senderKind: "human",
        kind: "mention",
        text: `[Decision ${decision.id} resolved by human] Task ${r.taskId} is unblocked.\n${resolutionText}`,
        targets: [worker.id],
        expectsReply: "yes",
        chainId: this.id("chain"),
        depth: 0,
        origin: "human_decision",
      })
      deliveries.queued += wmsg.deliveries.queued
      deliveries.skipped.push(...wmsg.deliveries.skipped)
    }
    return {
      decision: this.getDecisionRow(decision.id),
      resolution: this.mapResolution(this.store.get("SELECT * FROM resolutions WHERE id = ?", resolutionId)),
      duplicate: false,
      deliveries,
    }
  }

  // ---------- artifacts ----------

  async publishArtifact(input: { roomId: ID; publisherMemberId: ID; name: string; mimeType?: string; content: string | Uint8Array; description?: string }): Promise<{ artifact: Artifact; message: RoomMessage }> {
    this.requireWritableRoom(input.roomId)
    this.requireActiveMember(input.roomId, input.publisherMemberId)
    if (!input.name?.trim()) throw new RoomError("invalid_artifact", "Artifact name is required")
    const bytes = typeof input.content === "string" ? Buffer.from(input.content, "utf8") : Buffer.from(input.content)
    if (bytes.length > 16 * 1024 * 1024) throw new RoomError("artifact_too_large", "Artifacts are limited to 16 MiB in v0.1")
    const sha256 = createHash("sha256").update(bytes).digest("hex")
    const blobDir = join(this.artifactsDir, "blobs")
    mkdirSync(blobDir, { recursive: true })
    const blobPath = join(blobDir, sha256)
    if (!existsSync(blobPath)) writeFileSync(blobPath, bytes)
    const versionRow = this.store.get("SELECT MAX(version) AS v FROM artifacts WHERE room_id = ? AND name = ?", input.roomId, input.name) as any
    const version = Number(versionRow?.v ?? 0) + 1
    const id = this.id("art")
    const now = this.now()
    this.store.run(
      `INSERT INTO artifacts (id, room_id, publisher_member_id, name, mime_type, size_bytes, sha256, description, version, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      input.roomId,
      input.publisherMemberId,
      input.name,
      input.mimeType ?? "application/octet-stream",
      bytes.length,
      sha256,
      input.description ?? "",
      version,
      now,
    )
    const artifact = this.mapArtifact(this.store.get("SELECT * FROM artifacts WHERE id = ?", id))
    const sent = await this.sendMessage({
      roomId: input.roomId,
      senderKind: "member",
      senderMemberId: input.publisherMemberId,
      kind: "artifact",
      text: `Artifact ${artifact.id}: ${artifact.name} (v${artifact.version}, ${artifact.sizeBytes} B, sha256 ${artifact.sha256.slice(0, 12)}…) — ${artifact.description || "no description"}`,
      artifactRefs: [artifact.id],
      expectsReply: "no",
    })
    return { artifact, message: sent.message }
  }

  getArtifact(artifactId: ID): Artifact {
    const row = this.store.get("SELECT * FROM artifacts WHERE id = ?", artifactId)
    if (!row) throw new RoomError("artifact_not_found", "Artifact not found")
    return this.mapArtifact(row)
  }

  listArtifacts(roomId: ID, memberId?: ID): Artifact[] {
    if (memberId) this.requireActiveMember(roomId, memberId)
    return this.store.all("SELECT * FROM artifacts WHERE room_id = ? ORDER BY created_at DESC", roomId).map((r) => this.mapArtifact(r))
  }

  readArtifact(input: { artifactId: ID; memberId: ID; offset?: number; limit?: number }): { artifact: Artifact; offset: number; totalBytes: number; nextOffset: number; text: string; encoding: "utf8" | "base64" } {
    const row = this.store.get("SELECT * FROM artifacts WHERE id = ?", input.artifactId)
    if (!row) throw new RoomError("artifact_not_found", "Artifact not found")
    const artifact = this.mapArtifact(row)
    this.requireActiveMember(artifact.roomId, input.memberId)
    const blobPath = join(this.artifactsDir, "blobs", artifact.sha256)
    if (!existsSync(blobPath)) throw new RoomError("artifact_blob_missing", "Artifact blob is missing")
    const bytes = readFileSync(blobPath)
    const offset = Math.min(Math.max(0, Math.floor(input.offset ?? 0)), bytes.length)
    const limit = Math.min(Math.max(1, Math.floor(input.limit ?? 8192)), 65536)
    const looksText = !artifact.mimeType.startsWith("image/") && !artifact.mimeType.startsWith("audio/") && !artifact.mimeType.startsWith("video/") && artifact.mimeType !== "application/octet-stream"
    let end = Math.min(bytes.length, offset + limit)
    if (looksText) {
      // Never split a multi-byte UTF-8 character at the chunk boundary.
      while (end > offset && end < bytes.length && (bytes[end] & 0xc0) === 0x80) end--
    }
    const slice = bytes.subarray(offset, end)
    if (looksText) {
      return { artifact, offset, totalBytes: bytes.length, nextOffset: end, text: slice.toString("utf8"), encoding: "utf8" }
    }
    return { artifact, offset, totalBytes: bytes.length, nextOffset: end, text: slice.toString("base64"), encoding: "base64" }
  }

  // ---------- views for GUI / RPC ----------

  getRoomState(roomId: ID): Record<string, unknown> {
    const room = this.getRoomRow(roomId)
    const run = this.getActiveRun(roomId) ?? null
    return {
      room,
      members: this.listMembers(roomId),
      messages: this.listMessages(roomId, { limit: 200 }),
      run,
      tasks: this.listTasks(roomId, run?.id),
      decisions: this.listDecisions({ roomId }),
      deliveries: this.listDeliveries(roomId).slice(0, 100),
    }
  }

  listPendingDecisions(): DecisionRequest[] {
    return this.listDecisions({ state: "pending" })
  }
}
