import { homedir } from "node:os"
import { join } from "node:path"
import { Plugin } from "@opencode/plugin"
import { OpenCodeAdapter } from "./adapter-opencode.ts"
import { RoomsRpc, RPC_ID } from "./rpc.ts"
import { RoomError, RoomService } from "./service.ts"
import { RoomStore } from "./store.ts"
import type { AgentRef, DecisionCategory, DecisionOption, MemberRole, ReportType, ResolutionKind } from "./types.ts"

interface ToolDraft {
  add(tool: {
    name: string
    description: string
    options?: { codemode?: boolean; namespace?: string; permission?: string }
    input: Record<string, unknown>
    execute: (input: any, context: { sessionID: string }) => Promise<{ content: string }>
  }): void
}

interface PluginContextLike {
  options?: Record<string, unknown>
  location?: { directory?: string }
  session: {
    synthetic: (input: any) => Promise<any>
    interrupt?: (input: any) => Promise<any>
    list?: (input?: any) => Promise<any>
    hook?: (name: string, callback: (event: any) => void | Promise<void>, options?: any) => Promise<unknown>
  }
  tool: { transform: (fn: (draft: ToolDraft) => void) => Promise<unknown> | unknown }
  rpc: {
    register: (definition: any, handlers: Record<string, (input: any, ctx: any) => Promise<any>>) => Promise<{ events: { emit: (name: string, data: any) => Promise<void> } }>
  }
  event: { subscribe: (options?: any) => AsyncIterable<any> }
}

const instances = globalThis as unknown as { __opencodeRooms?: Map<string, Promise<RoomService>> }
if (!instances.__opencodeRooms) instances.__opencodeRooms = new Map()

function dataDirFor(options: Record<string, unknown> | undefined): string {
  if (process.env.OPENCODE_ROOMS_DATA) return process.env.OPENCODE_ROOMS_DATA
  if (typeof options?.dataDir === "string" && options.dataDir.trim()) return options.dataDir
  return join(homedir(), ".local", "share", "opencode-rooms")
}

async function openService(ctx: PluginContextLike): Promise<RoomService> {
  const dir = dataDirFor(ctx.options)
  const existing = instances.__opencodeRooms!.get(dir)
  if (existing) return existing
  const promise = (async () => {
    const store = await RoomStore.open(join(dir, "rooms.sqlite"))
    const adapter = new OpenCodeAdapter(ctx.session as any)
    return new RoomService(store, adapter, { artifactsDir: join(dir, "artifacts") })
  })()
  instances.__opencodeRooms!.set(dir, promise)
  return promise
}

function json(data: unknown): { content: string } {
  return { content: JSON.stringify(data, null, 2) }
}

function plain<T>(value: T): any {
  return JSON.parse(JSON.stringify(value))
}

function requireMember(service: RoomService, roomId: string, sessionID: string) {
  const member = service.findMemberBySession(roomId, sessionID)
  if (!member) throw new RoomError("not_member", "This session is not an active member of the room")
  return member
}

function adminToken(): string | undefined {
  return process.env.OPENCODE_ROOMS_ADMIN_TOKEN
}

function assertAdmin(input: { token?: string }): void {
  const expected = adminToken()
  if (!expected) return
  if ((input.token ?? "") !== expected) throw new RoomError("unauthorized", "Invalid or missing admin token")
}

export default Plugin.define({
  id: "opencode-rooms",
  async setup(ctx) {
    const c = ctx as unknown as PluginContextLike
    const service = await openService(c)

    await c.tool.transform((draft) => {
      const add = (
        name: string,
        description: string,
        input: Record<string, unknown>,
        execute: (input: any, context: { sessionID: string }) => Promise<unknown>,
      ) =>
        draft.add({
          name,
          description,
          options: { namespace: "room", permission: "rooms", codemode: false },
          input,
          execute: async (value, context) => {
            try {
              return json(await execute(value, context))
            } catch (error) {
              if (error instanceof RoomError) return { content: `ERROR ${error.code}: ${error.message}` }
              return { content: `ERROR: ${error instanceof Error ? error.message : String(error)}` }
            }
          },
        })

      add("list", "List rooms you are currently a member of, with your role and room mode.", { type: "object", properties: {}, additionalProperties: false }, async (_input, context) => {
        const members = service.findMembersBySession(context.sessionID)
        return members.map((m) => ({ room: service.getRoom(m.roomId), membership: m }))
      })

      add(
        "members",
        "List members of a room you belong to, including roles, reporting lines and status.",
        { type: "object", properties: { roomId: { type: "string" } }, required: ["roomId"], additionalProperties: false },
        async (input, context) => {
          requireMember(service, input.roomId, context.sessionID)
          return { room: service.getRoom(input.roomId), members: service.listMembers(input.roomId), run: service.getActiveRun(input.roomId) ?? null }
        },
      )

      add(
        "read",
        "Read room chat messages on demand. Only call this when you need room history; ordinary posts never wake you.",
        {
          type: "object",
          properties: { roomId: { type: "string" }, since: { type: "number" }, limit: { type: "number" } },
          required: ["roomId"],
          additionalProperties: false,
        },
        async (input, context) => {
          requireMember(service, input.roomId, context.sessionID)
          return { messages: service.listMessages(input.roomId, { since: input.since, limit: input.limit }) }
        },
      )

      add(
        "send",
        "Send a structured message to a room. targetMemberIds explicitly wakes those members; sending without targets only writes to room history and wakes nobody. Agents cannot target more than one member in a single call (@all is human-only).",
        {
          type: "object",
          properties: {
            roomId: { type: "string" },
            text: { type: "string" },
            targetMemberIds: { type: "array", items: { type: "string" } },
            expectsReply: { type: "string", enum: ["yes", "if_useful", "no"] },
            parentMessageId: { type: "string" },
          },
          required: ["roomId", "text"],
          additionalProperties: false,
        },
        async (input, context) => {
          const member = requireMember(service, input.roomId, context.sessionID)
          const res = await service.sendMessage({
            roomId: input.roomId,
            senderKind: "member",
            senderMemberId: member.id,
            text: input.text,
            targets: input.targetMemberIds ?? [],
            expectsReply: input.expectsReply ?? "if_useful",
            parentMessageId: input.parentMessageId ?? null,
          })
          return { message: res.message, deliveries: res.deliveries }
        },
      )

      add(
        "status",
        "Post a progress/status update to room history. This never wakes other members (zero extra model calls).",
        {
          type: "object",
          properties: { roomId: { type: "string" }, text: { type: "string" } },
          required: ["roomId", "text"],
          additionalProperties: false,
        },
        async (input, context) => {
          const member = requireMember(service, input.roomId, context.sessionID)
          return { message: await service.postStatus(member.id, input.roomId, input.text) }
        },
      )

      add(
        "tasks",
        "List tasks in a room. Workers see only their own tasks; managers see the whole room task list.",
        { type: "object", properties: { roomId: { type: "string" } }, required: ["roomId"], additionalProperties: false },
        async (input, context) => {
          const member = requireMember(service, input.roomId, context.sessionID)
          const tasks = service.listTasks(input.roomId, service.getActiveRun(input.roomId)?.id)
          const visible = member.role === "manager" ? tasks : tasks.filter((t) => t.assignedToMemberId === member.id)
          return { tasks: visible, run: service.getActiveRun(input.roomId) ?? null }
        },
      )

      add(
        "task_get",
        "Read one task and its structured reports.",
        { type: "object", properties: { taskId: { type: "string" } }, required: ["taskId"], additionalProperties: false },
        async (input, context) => {
          const task = service.getTask(input.taskId)
          const member = requireMember(service, task.roomId, context.sessionID)
          if (member.role !== "manager" && task.assignedToMemberId !== member.id) throw new RoomError("forbidden", "Not your task")
          return { task, reports: service.listReports(task.id) }
        },
      )

      add(
        "task_assign",
        "Manager only: assign a scoped task to a direct worker. This wakes the worker once (subject to the run budget).",
        {
          type: "object",
          properties: {
            roomId: { type: "string" },
            workerMemberId: { type: "string" },
            objective: { type: "string" },
            acceptanceCriteria: { type: "array", items: { type: "string" } },
            allowedScope: { type: "array", items: { type: "string" } },
            forbiddenActions: { type: "array", items: { type: "string" } },
            completionMode: { type: "string", enum: ["passive", "notify_manager"] },
          },
          required: ["roomId", "workerMemberId", "objective"],
          additionalProperties: false,
        },
        async (input, context) => {
          const manager = requireMember(service, input.roomId, context.sessionID)
          return service.assignTask({
            roomId: input.roomId,
            managerMemberId: manager.id,
            workerMemberId: input.workerMemberId,
            objective: input.objective,
            acceptanceCriteria: input.acceptanceCriteria,
            allowedScope: input.allowedScope,
            forbiddenActions: input.forbiddenActions,
            completionMode: input.completionMode,
          })
        },
      )

      add(
        "task_report",
        "Worker only: report progress, completion, a blocker, or a decision need on your assigned task. Progress/checkpoint reports never wake the manager; blocked/decision_needed wake the manager (subject to budget). Do not send acknowledgements.",
        {
          type: "object",
          properties: {
            taskId: { type: "string" },
            type: { type: "string", enum: ["progress", "checkpoint", "completed", "blocked", "decision_needed", "critical_incident"] },
            text: { type: "string" },
          },
          required: ["taskId", "type", "text"],
          additionalProperties: false,
        },
        async (input, context) => {
          const task = service.getTask(input.taskId)
          const worker = requireMember(service, task.roomId, context.sessionID)
          return service.reportTask({ taskId: input.taskId, workerMemberId: worker.id, type: input.type as ReportType, text: input.text })
        },
      )

      add(
        "task_review",
        "Manager only: review a task in review state. approve marks it done and frees the worker; rework sends it back to the worker (wakes the worker, limited by review rounds); cancel closes the task.",
        {
          type: "object",
          properties: {
            taskId: { type: "string" },
            decision: { type: "string", enum: ["approve", "rework", "cancel"] },
            note: { type: "string" },
          },
          required: ["taskId", "decision"],
          additionalProperties: false,
        },
        async (input, context) => {
          const task = service.getTask(input.taskId)
          const manager = requireMember(service, task.roomId, context.sessionID)
          return service.reviewTask({ taskId: input.taskId, managerMemberId: manager.id, decision: input.decision, note: input.note })
        },
      )

      add(
        "decision_request",
        "Escalate a decision to the human. If the room has a Manager, only the Manager may call this (Workers must go through the Manager). In a flat room with no Manager, any member may call it directly. Persists a DecisionRequest with options and a recommendation; returns immediately and never waits/polls for the human.",
        {
          type: "object",
          properties: {
            roomId: { type: "string" },
            category: {
              type: "string",
              enum: ["direction", "scope_change", "budget", "permission", "plan_review", "quality_tradeoff", "cross_project", "conflict", "incident", "player_test"],
            },
            title: { type: "string" },
            summary: { type: "string" },
            reasonForEscalation: { type: "string" },
            impactIfDeferred: { type: "string" },
            options: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  id: { type: "string" },
                  label: { type: "string" },
                  description: { type: "string" },
                  benefits: { type: "array", items: { type: "string" } },
                  drawbacks: { type: "array", items: { type: "string" } },
                  recommended: { type: "boolean" },
                  proposedActions: { type: "array", items: { type: "string" } },
                },
                required: ["id", "label", "description"],
              },
            },
            recommendedOptionId: { type: "string" },
            taskIds: { type: "array", items: { type: "string" } },
            blockingScope: { type: "string", enum: ["none", "task", "dependency_group", "room"] },
            test: {
              type: "object",
              properties: {
                objective: { type: "string" },
                preparation: { type: "array", items: { type: "string" } },
                steps: { type: "array", items: { type: "string" } },
                expected: { type: "array", items: { type: "string" } },
                launch: {
                  type: "object",
                  properties: { kind: { type: "string", enum: ["url", "command", "file"] }, value: { type: "string" }, cwd: { type: "string" } },
                  required: ["kind", "value"],
                },
              },
              required: ["steps"],
            },
          },
          required: ["roomId", "category", "title", "summary", "reasonForEscalation", "options"],
          additionalProperties: false,
        },
        async (input, context) => {
          const member = requireMember(service, input.roomId, context.sessionID)
          return service.requestDecision({
            roomId: input.roomId,
            managerMemberId: member.id,
            category: input.category as DecisionCategory,
            title: input.title,
            summary: input.summary,
            reasonForEscalation: input.reasonForEscalation,
            impactIfDeferred: input.impactIfDeferred,
            options: input.options as DecisionOption[],
            recommendedOptionId: input.recommendedOptionId ?? null,
            taskIds: input.taskIds ?? [],
            blockingScope: input.blockingScope ?? "none",
            test: input.test ?? null,
          })
        },
      )

      add(
        "test_request",
        "Any room member (including Workers in a managed room) MUST call this whenever the user needs to play, look, listen, or manually test something before work can continue. Never just ask for testing in chat. Prepare the test first and provide concrete steps plus an optional one-click launch (command/url/file). Creates a pending player-test card in the human's 待决策 inbox; returns immediately.",
        {
          type: "object",
          properties: {
            roomId: { type: "string" },
            title: { type: "string" },
            objective: { type: "string" },
            preparation: { type: "array", items: { type: "string" } },
            steps: { type: "array", items: { type: "string" } },
            expected: { type: "array", items: { type: "string" } },
            launchKind: { type: "string", enum: ["url", "command", "file"] },
            launchValue: { type: "string" },
            launchCwd: { type: "string" },
            taskIds: { type: "array", items: { type: "string" } },
            blockingScope: { type: "string", enum: ["none", "task", "dependency_group", "room"] },
          },
          required: ["roomId", "title", "objective", "steps"],
          additionalProperties: false,
        },
        async (input, context) => {
          const member = requireMember(service, input.roomId, context.sessionID)
          const taskIds: string[] = input.taskIds ?? []
          const blockingScope = input.blockingScope ?? (taskIds.length > 0 ? "task" : "none")
          return service.requestDecision({
            roomId: input.roomId,
            managerMemberId: member.id,
            category: "player_test",
            title: input.title,
            summary: input.objective,
            reasonForEscalation: "需要玩家亲自测试/确认后才能继续",
            impactIfDeferred: "等待玩家测试反馈",
            options: [
              { id: "pass", label: "测试通过", description: "符合预期，可以继续", recommended: true },
              { id: "fail", label: "有问题", description: "需要修改后重新测试" },
            ],
            recommendedOptionId: "pass",
            taskIds,
            blockingScope,
            test: {
              objective: input.objective,
              preparation: input.preparation ?? [],
              steps: input.steps,
              expected: input.expected ?? [],
              launch:
                input.launchKind && input.launchValue
                  ? { kind: input.launchKind, value: input.launchValue, cwd: input.launchCwd }
                  : undefined,
            },
          })
        },
      )

      add(
        "decision_read",
        "Read a human decision and its resolution, or list decisions in one of your rooms.",
        {
          type: "object",
          properties: { decisionId: { type: "string" }, roomId: { type: "string" }, state: { type: "string" } },
          additionalProperties: false,
        },
        async (input, context) => {
          if (input.decisionId) {
            const decision = service.getDecision(input.decisionId)
            requireMember(service, decision.roomId, context.sessionID)
            return { decision, resolution: service.getResolutionForRequest(decision.id) ?? null }
          }
          if (!input.roomId) throw new RoomError("room_required", "Provide decisionId or roomId")
          requireMember(service, input.roomId, context.sessionID)
          return { decisions: service.listDecisions({ roomId: input.roomId, state: input.state }) }
        },
      )

      add(
        "artifact_publish",
        "Publish a shared artifact (content-addressed snapshot) into a room. This writes an index entry and a passive message; it never pushes the content to any session and wakes nobody. Keep content reasonably small; others read on demand.",
        {
          type: "object",
          properties: {
            roomId: { type: "string" },
            name: { type: "string" },
            mimeType: { type: "string" },
            content: { type: "string" },
            description: { type: "string" },
          },
          required: ["roomId", "name", "content"],
          additionalProperties: false,
        },
        async (input, context) => {
          const member = requireMember(service, input.roomId, context.sessionID)
          return service.publishArtifact({
            roomId: input.roomId,
            publisherMemberId: member.id,
            name: input.name,
            mimeType: input.mimeType,
            content: input.content,
            description: input.description,
          })
        },
      )

      add(
        "artifact_list",
        "List shared artifacts in a room (metadata only; no content is loaded).",
        { type: "object", properties: { roomId: { type: "string" } }, required: ["roomId"], additionalProperties: false },
        async (input, context) => {
          const member = requireMember(service, input.roomId, context.sessionID)
          return { artifacts: service.listArtifacts(input.roomId, member.id) }
        },
      )

      add(
        "artifact_read",
        "Read a slice of a shared artifact on demand. Use offset/limit for large files; content is never injected automatically.",
        {
          type: "object",
          properties: { artifactId: { type: "string" }, offset: { type: "number" }, limit: { type: "number" } },
          required: ["artifactId"],
          additionalProperties: false,
        },
        async (input, context) => {
          const artifact = service.getArtifact(input.artifactId)
          const member = requireMember(service, artifact.roomId, context.sessionID)
          return service.readArtifact({ artifactId: input.artifactId, memberId: member.id, offset: input.offset, limit: input.limit })
        },
      )
    })

    let lastRoomEvent = 0
    const emitChanged = async (roomId: string) => {
      const now = Date.now()
      if (now - lastRoomEvent < 25) return
      lastRoomEvent = now
      try {
        await registration?.events.emit("changed", { roomId })
      } catch {}
    }

    let registration: { events: { emit: (name: string, data: any) => Promise<void> } } | undefined
    try {
      const handlers: Record<string, (input: any, context?: any) => Promise<any>> = {
        overview: async () => {
          const rooms = service.listRooms()
          return {
            rooms,
            pendingDecisions: service.listPendingDecisions(),
            activeRuns: rooms.map((r) => service.getActiveRun(r.id)).filter(Boolean),
          }
        },
        getRoomState: async (input: any) => {
          return service.getRoomState(input.roomId)
        },
        createRoom: async (input: any) => {
          assertAdmin(input)
          return service.createRoom({ name: input.name, mode: input.mode, objective: input.objective, actor: "human" })
        },
        addMember: async (input: any) => {
          assertAdmin(input)
          const ref: AgentRef = {
            runtime: input.runtime ?? "opencode",
            sessionId: input.sessionId,
            directory: input.directory,
          }
          return service.addMember(input.roomId, ref, { name: input.name, role: input.role as MemberRole | undefined, actor: "human" })
        },
        removeMember: async (input: any) => {
          assertAdmin(input)
          return service.removeMember(input.roomId, input.memberId, "human")
        },
        setManager: async (input: any) => {
          assertAdmin(input)
          return service.setManager(input.roomId, input.memberId, "human")
        },
        startRun: async (input: any) => {
          assertAdmin(input)
          return service.startRun(
            input.roomId,
            input.objective ?? "",
            {
              ...(input.maxAutoWakes != null ? { maxAutoWakes: input.maxAutoWakes } : {}),
              ...(input.reservedWakes != null ? { reservedWakes: input.reservedWakes } : {}),
              ...(input.maxChainDepth != null ? { maxChainDepth: input.maxChainDepth } : {}),
              ...(input.maxChainWakes != null ? { maxChainWakes: input.maxChainWakes } : {}),
            },
            "human",
          )
        },
        pauseRun: async (input: any) => {
          assertAdmin(input)
          return service.pauseRun(input.runId, input.emergency === true, "human")
        },
        resumeRun: async (input: any) => {
          assertAdmin(input)
          return service.resumeRun(input.runId, "human")
        },
        addBudget: async (input: any) => {
          assertAdmin(input)
          return service.addBudget(input.runId, input.extraWakes, "human")
        },
        cancelRun: async (input: any) => {
          assertAdmin(input)
          return service.cancelRun(input.runId, "human")
        },
        sendHumanMessage: async (input: any) => {
          assertAdmin(input)
          return service.sendMessage({
            roomId: input.roomId,
            senderKind: "human",
            text: input.text,
            targets: input.targets ?? [],
            expectsReply: input.expectsReply,
            allowMentionAll: true,
            passive: input.passive === true,
          })
        },
        listDecisions: async (input: any) => {
          return { decisions: service.listDecisions({ roomId: input.roomId, state: input.state }) }
        },
        resolveDecision: async (input: any) => {
          assertAdmin(input)
          return service.resolveDecision({
            decisionId: input.decisionId,
            kind: input.kind as ResolutionKind,
            selectedOptionId: input.selectedOptionId ?? null,
            instruction: input.instruction ?? null,
            idempotencyKey: input.idempotencyKey,
            resolvedBy: "human",
          })
        },
      }
      const wrapped: Record<string, (input: any, ctx: any) => Promise<any>> = {}
      for (const [key, fn] of Object.entries(handlers)) {
        wrapped[key] = async (input, rpcCtx) => plain(await fn(input, rpcCtx))
      }
      registration = await c.rpc.register(RoomsRpc as any, wrapped)
    } catch (error) {
      console.error("[opencode-rooms] rpc register failed:", error)
    }

    // Give room members standing awareness of the room, teammates and their role.
    // This is injected into the outgoing model request only (never persisted in history).
    const briefing = (sessionID: string): string => {
      const memberships = service.findMembersBySession(sessionID)
      if (memberships.length === 0) return ""
      const lines: string[] = ["[opencode-rooms] You are a member of these collaboration rooms (opencode-rooms plugin):"]
      for (const me of memberships) {
        const room = service.getRoom(me.roomId)
        const peers = service.listMembers(me.roomId)
        const run = service.getActiveRun(me.roomId)
        const peerText = peers
          .map((m) => `${m.name}${m.id === me.id ? " (you)" : ""} [${m.role}, id=${m.id}${m.agent.directory ? `, workspace=${m.agent.directory}` : ""}]`)
          .join("; ")
        const pending = service.listDecisions({ roomId: me.roomId, state: "pending" }).length
        lines.push(
          `- Room "${room.name}" (id=${room.id}, mode=${room.mode}, run=${run ? `${run.state} wakes ${run.usedWakes}/${run.maxAutoWakes}` : "not started"}, pendingHumanDecisions=${pending})`,
          `  You are ${me.name} (${me.role}, memberId=${me.id}). Members: ${peerText}`,
        )
      }
      lines.push(
        "Rules:",
        "- A human message sent in the room without picking specific members wakes every member (@all). Reply only if you can add substantive progress or an answer; never send pure acknowledgements. To answer the human without waking anyone else, call room_send with no targetMemberIds (it is visible in room history and pushes nobody).",
        "- Ordinary agent posts and status updates are NOT pushed to you: call room_read to catch up, and room_members/room_tasks to see current state.",
        "- To talk to one member, call room_send with roomId, text, and targetMemberIds:[that member id]. Agents cannot @all; mention at most one member per call. Only call room_send when a message or hand-off is actually needed.",
        "- Post passive progress with room_status (it wakes nobody).",
        "- If this room has a Manager: only the Manager may submit room_decision_request. The Manager coordinates via room_task_assign (one active task per worker), reviews reports with room_task_get, and after a worker reports completed MUST call room_task_review (approve / rework / cancel; a task in review keeps the worker busy until reviewed). When anything needs the human's decision (direction, scope, budget, tradeoff, conflict, permission, cross-project) MUST call room_decision_request with 2+ concrete options and a clear recommendation BEFORE ending its turn — do not just ask in chat. Workers must raise decision needs through the Manager (room_task_report blocked/decision_needed or room_send to the Manager) and must NOT call room_decision_request themselves.",
        "- If this room has NO Manager (flat mode): members are peers; any member may call room_decision_request directly when a genuine human decision is needed (2+ options + recommendation). The human's resolution wakes the member who submitted it.",
        "- Worker completion reports normally wake the Manager. In a managed room, execute the assigned task and report via room_task_report (progress/checkpoint never wake the manager; blocked/decision_needed and completed wake the manager).",
        "- USER TESTING: whenever the user must play, look, listen, or manually verify something before work can continue, you MUST call room_test_request (any member including Workers may call it directly, even in a managed room) with concrete steps and a prepared one-click launch (command/url/file) when possible. Never just write '请测试/请确认' in chat: the user does not watch your session and only sees the 待决策 inbox. Do not mark work as waiting for the user without a test request.",
        "- Shared artifacts are references only: call room_artifact_list / room_artifact_read when needed; do not assume their content.",
      )
      return lines.join("\n")
    }
    try {
      await c.session.hook?.("context", (event: any) => {
        const sessionID = event?.sessionID
        if (!sessionID) return
        const text = briefing(sessionID)
        if (!text) return
        if (Array.isArray(event.system)) event.system.push({ type: "text", text })
        else if (event.system) event.system.push?.({ type: "text", text })
      })
    } catch (error) {
      console.error("[opencode-rooms] context hook failed:", error)
    }

    // Keep delivery receipts in sync with session lifecycle. No model calls here.
    const controller = new AbortController()
    void (async () => {
      try {
        const types = ["session.inbox.delivered", "session.inbox.cancelled"] as const
        for await (const event of c.event.subscribe({ types: [...types], signal: controller.signal })) {
          const data = event?.data ?? event?.properties
          const sid = data?.sessionID
          const inboxId = data?.inboxID
          if (!sid || !inboxId) continue
          if (event.type === "session.inbox.delivered") {
            const changed = service.markDeliveredByInbox(sid, inboxId)
            if (changed > 0) console.log(`[opencode-rooms] delivery ${inboxId} delivered to ${sid}`)
          } else if (event.type === "session.inbox.cancelled") {
            service.markCancelledByInbox(sid, inboxId)
          }
        }
      } catch (error) {
        if (!controller.signal.aborted) console.error("[opencode-rooms] event loop stopped:", error)
      }
    })()

    console.log(`[opencode-rooms] loaded (${service.listRooms().length} rooms)`)
    void emitChanged
    void RPC_ID

    return () => {
      controller.abort()
    }
  },
})
