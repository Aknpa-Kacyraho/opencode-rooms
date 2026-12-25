import { homedir } from "node:os"
import { join } from "node:path"
import { Plugin } from "@opencode/plugin"
import { OpenCodeAdapter } from "./adapter-opencode.ts"
import { RoomsRpc } from "./rpc.ts"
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
    get?: (input?: any) => Promise<any>
    hook?: (name: string, callback: (event: any) => void | Promise<void>, options?: any) => Promise<unknown>
  }
  tool: { transform: (fn: (draft: ToolDraft) => void) => Promise<unknown> | unknown }
  rpc: {
    register: (definition: any, handlers: Record<string, (input: any, ctx: any) => Promise<any>>) => Promise<{ events: { emit: (name: string, data: any) => Promise<void> } }>
  }
  event: { subscribe: (options?: any) => AsyncIterable<any> }
}

function dataDirFor(options: Record<string, unknown> | undefined): string {
  if (process.env.OPENCODE_ROOMS_DATA) return process.env.OPENCODE_ROOMS_DATA
  if (typeof options?.dataDir === "string" && options.dataDir.trim()) return options.dataDir
  return join(homedir(), ".local", "share", "opencode-rooms")
}

async function openService(ctx: PluginContextLike): Promise<RoomService> {
  const dir = dataDirFor(ctx.options)
  // Always open a fresh service for this plugin load. Caching the instance across hot reloads
  // would keep old class methods and an old schema connection alive after code/config changes.
  const store = await RoomStore.open(join(dir, "rooms.sqlite"))
  const adapter = new OpenCodeAdapter(ctx.session as any)
  return new RoomService(store, adapter, { artifactsDir: join(dir, "artifacts") })
}

function json(data: unknown): { content: string } {
  return { content: JSON.stringify(data, null, 2) }
}

function plain<T>(value: T): any {
  return JSON.parse(JSON.stringify(value))
}

const TEST_NEED_PATTERN =
  /(?:待|请|需要|等待|交由)[^\n。]{0,14}(?:用户|玩家|你|人类)?[^\n。]{0,10}(?:测试|验收|试听|试驾|试玩|实机检查|确认|查看)|(?:试听|试驾|验收|试玩)[^\n。]{0,6}(?:门禁|检查)|(?:用户|玩家|你)[^\n。]{0,6}(?:试听|试驾|试玩|验收)/u

function testCardReminder(service: RoomService, roomId: string, memberId: string, text: string, remindedAt: Map<string, number>): string | undefined {
  const value = String(text ?? "")
  if (!TEST_NEED_PATTERN.test(value)) return undefined
  const hasPending = service
    .listDecisions({ roomId, state: "pending" })
    .some((d) => d.category === "player_test" && d.submittedByManagerId === memberId)
  if (hasPending) return undefined
  const key = `${roomId}:${memberId}`
  const now = Date.now()
  if (now - (remindedAt.get(key) ?? 0) < 10 * 60 * 1000) return undefined
  remindedAt.set(key, now)
  return "你的消息提到需要用户亲自测试/验收，但还没有提交玩家测试请求，用户不会在「待决策」里看到它。请立即调用 room_test_request（写清目标、准备、步骤、预期，并尽量提供 launchKind/launchValue 一键启动），不要只在聊天里说。"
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
    const testReminders = new Map<string, number>()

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
          const reminder = testCardReminder(service, input.roomId, member.id, input.text, testReminders)
          return reminder ? { message: res.message, deliveries: res.deliveries, reminder } : { message: res.message, deliveries: res.deliveries }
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
          const message = await service.postStatus(member.id, input.roomId, input.text)
          const reminder = testCardReminder(service, input.roomId, member.id, input.text, testReminders)
          return reminder ? { message, reminder } : { message }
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
          const stage = service.getActiveStage(input.roomId) ?? null
          return {
            tasks: visible,
            run: service.getActiveRun(input.roomId) ?? null,
            stage,
            stageChecks: stage ? service.listStageChecks(stage.id).slice(0, 5) : [],
          }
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
        "Manager only: assign a scoped task to a direct worker. This wakes the worker once (subject to concurrency and chain limits; no auto-wake budget cap).",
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
        "Worker only: report progress, completion, a blocker, or a decision need on your assigned task. Progress/checkpoint reports never wake the manager; blocked/decision_needed wake the manager (subject to concurrency/chain limits, no auto-wake budget cap). Do not send acknowledgements.",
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
          const report = await service.reportTask({ taskId: input.taskId, workerMemberId: worker.id, type: input.type as ReportType, text: input.text })
          const reminder = testCardReminder(service, task.roomId, worker.id, input.text, testReminders)
          return reminder ? { ...report, reminder } : report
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
        "stage_plan",
        "Root Manager only: create or plan the active stage. Submit the goal and concrete, verifiable acceptance criteria; criteria are frozen once execution starts. Re-calling is only allowed while a human-created stage is still in planning.",
        {
          type: "object",
          properties: {
            roomId: { type: "string" },
            goal: { type: "string" },
            criteria: {
              type: "array",
              minItems: 1,
              items: {
                type: "object",
                properties: {
                  id: { type: "string" },
                  description: { type: "string" },
                  required: { type: "boolean" },
                },
                required: ["description"],
                additionalProperties: false,
              },
            },
            maxIterations: { type: "number" },
          },
          required: ["roomId", "criteria"],
          additionalProperties: false,
        },
        async (input, context) => {
          const member = requireMember(service, input.roomId, context.sessionID)
          return service.stagePlan({
            roomId: input.roomId,
            managerMemberId: member.id,
            goal: input.goal,
            criteria: input.criteria,
            maxIterations: input.maxIterations,
          })
        },
      )

      add(
        "stage_check",
        "Root Manager only: record the unified integration check (verdict pass/fail/blocked, per-criterion results with real evidenceRefs from this room, integrationSummary). stageRevision must equal the current stage revision shown by room_tasks/briefing. A pass is only accepted when all required criteria pass with evidence, no stage tasks are open and no human decision is pending; it atomically submits an acceptance decision to the human. A blocked check keeps the iteration.",
        {
          type: "object",
          properties: {
            roomId: { type: "string" },
            verdict: { type: "string", enum: ["pass", "fail", "blocked"] },
            criteriaResults: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  criterionId: { type: "string" },
                  result: { type: "string", enum: ["pass", "fail", "unverified"] },
                  evidenceRefs: { type: "array", items: { type: "string" } },
                  explanation: { type: "string" },
                },
                required: ["criterionId", "result"],
                additionalProperties: false,
              },
            },
            integrationSummary: { type: "string" },
            testedRevision: { type: "string" },
            artifactRefs: { type: "array", items: { type: "string" } },
            remainingIssues: { type: "array", items: { type: "string" } },
            stageRevision: { type: "number" },
          },
          required: ["roomId", "verdict", "criteriaResults", "integrationSummary", "stageRevision"],
          additionalProperties: false,
        },
        async (input, context) => {
          const member = requireMember(service, input.roomId, context.sessionID)
          return service.stageCheck({
            roomId: input.roomId,
            managerMemberId: member.id,
            verdict: input.verdict,
            criteriaResults: input.criteriaResults,
            integrationSummary: input.integrationSummary,
            testedRevision: input.testedRevision ?? null,
            artifactRefs: input.artifactRefs,
            remainingIssues: input.remainingIssues,
            stageRevision: input.stageRevision,
          })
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
            blockingScope: input.blockingScope,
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
          testReminders.delete(`${input.roomId}:${member.id}`)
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

    try {
      const handlers: Record<string, (input: any, context?: any) => Promise<any>> = {
        overview: async () => {
          const rooms = service.listRooms()
          return {
            rooms,
            archivedRooms: service.listArchivedRooms(),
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
        deleteRoom: async (input: any) => {
          assertAdmin(input)
          return service.deleteRoom(input.roomId, "human")
        },
        archiveRoom: async (input: any) => {
          assertAdmin(input)
          return service.archiveRoom(input.roomId, "human")
        },
        unarchiveRoom: async (input: any) => {
          assertAdmin(input)
          return service.unarchiveRoom(input.roomId, "human")
        },
        setManager: async (input: any) => {
          assertAdmin(input)
          return service.setManager(input.roomId, input.memberId, "human")
        },
        setRoomMode: async (input: any) => {
          assertAdmin(input)
          return service.setRoomMode(input.roomId, input.mode, "human")
        },
        startStage: async (input: any) => {
          assertAdmin(input)
          return service.startStage({
            roomId: input.roomId,
            goal: input.goal,
            maxIterations: input.maxIterations,
            actor: "human",
          })
        },
        resumeStage: async (input: any) => {
          assertAdmin(input)
          return service.resumeStage(input.roomId, "human")
        },
        startRun: async (input: any) => {
          assertAdmin(input)
          const run = service.startRun(
            input.roomId,
            input.objective ?? "",
            {
              ...(input.maxAutoWakes != null ? { maxAutoWakes: input.maxAutoWakes } : {}),
              ...(input.reservedWakes != null ? { reservedWakes: input.reservedWakes } : {}),
              ...(input.maxChainDepth != null ? { maxChainDepth: input.maxChainDepth } : {}),
              ...(input.maxChainWakes != null ? { maxChainWakes: input.maxChainWakes } : {}),
              ...(input.maxConcurrentWakes != null ? { maxConcurrentWakes: input.maxConcurrentWakes } : {}),
              ...(input.maxPendingPerSession != null ? { maxPendingPerSession: input.maxPendingPerSession } : {}),
            },
            "human",
          )
          void service.scheduleReconcile(input.roomId, "run_started").catch(() => {})
          return run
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
      await c.rpc.register(RoomsRpc as any, wrapped)
    } catch (error) {
      console.error("[opencode-rooms] rpc register failed:", error)
    }

    // Give room members standing awareness of the room, teammates and their role.
    // This is injected into the outgoing model request only (never persisted in history).
    const briefing = (sessionID: string, memberships: ReturnType<RoomService["findMembersBySession"]>): string => {
      const lines: string[] = ["[opencode-rooms] Collaboration rooms:"]
      for (const me of memberships) {
        const room = service.getRoom(me.roomId)
        const stage = service.getActiveStage(me.roomId)
        lines.push(`- "${room.name}" id=${room.id} mode=${room.mode} you=${me.name} (${me.role}, id=${me.id})`)
        if (stage) {
          const criteria = stage.criteria.map((c) => `${c.id}${c.required ? "" : "?"}:${c.description}`).join(" | ") || "(not planned yet)"
          lines.push(
            `  stage id=${stage.id} state=${stage.state} iteration=${stage.iteration}/${stage.maxIterations} revision=${stage.revision}${stage.autoPaused ? " auto_paused" : ""} goal="${stage.goal}"; criteria: ${criteria}`,
          )
        }
      }
      lines.push(
        "Details on demand: room_members (peers/workspaces), room_tasks (tasks + stage + recent checks), room_read, room_decision_read.",
        "Rules:",
        "- Reply only with substance; never send acknowledgements. Passive replies/progress: room_send without targetMemberIds, or room_status.",
        "- To alert a member: room_send with targetMemberIds:[id]. Agents may target one member per call; never @all. Human messages may wake everyone; respond only if useful.",
        "- Managed room: Manager assigns via room_task_assign, reviews completed reports via room_task_review (approve/rework/cancel), escalates with room_decision_request (2+ options + recommendation) before ending its turn. Workers report via room_task_report and never call room_decision_request. Flat room (no Manager): any member may call room_decision_request.",
        "- Stage workflow (managed): if a stage exists or the user gives a stage-level goal, call room_stage_plan once with verifiable criteria, assign tasks, review reports, then when no stage task is open run the unified integration check and call room_stage_check (pass/fail/blocked, per-criterion evidenceRefs from room tasks/reports/artifacts). A pass submits an acceptance decision to the human; never self-declare acceptance. If a [Stage relay] system message arrives, it is the plugin telling you a required action — execute it now.",
        "- If the user must play/look/listen/test manually, MUST call room_test_request with steps and a prepared one-click launch; never just ask in chat.",
        "- NEVER end your turn with a promise or plan to do work later ('接下来做/马上继续/下一步…') without executing it. Either do the next step now in this same turn, or if blocked call room_test_request / room_decision_request / report blocked. Do not stop after a passive report while work remains.",
        "- Before starting or testing, confirm every member works on the same agreed workspace / build copy / version (check room_members workspaces and recent reports). If someone is on a different version or copy, do not assume they match: report the mismatch to the Manager or call room_decision_request / room_test_request so the human can align the target version.",
        "- Artifacts are references only: room_artifact_list / room_artifact_read on demand.",
      )
      return lines.join("\n")
    }

    const pruneRoomTools = (tools: Record<string, unknown> | undefined, memberships: ReturnType<RoomService["findMembersBySession"]>) => {
      if (!tools) return
      const hasManagerRole = memberships.some((m) => m.role === "manager")
      const isWorkerRole = memberships.some((m) => m.role === "worker")
      const canDecision = memberships.some((m) => m.role === "manager" || !service.getRoom(m.roomId).rootManagerMemberId)
      for (const key of Object.keys(tools)) {
        if (!(key === "room" || key.startsWith("room_") || key.startsWith("room."))) continue
        if (memberships.length === 0) {
          delete tools[key]
          continue
        }
        const suffix = key === "room" ? "" : key.replace(/^room[._]/, "")
        if ((suffix === "task_assign" || suffix === "task_review" || suffix === "stage_plan" || suffix === "stage_check") && !hasManagerRole) delete tools[key]
        else if (suffix === "task_report" && !isWorkerRole) delete tools[key]
        else if (suffix === "decision_request" && !canDecision) delete tools[key]
      }
    }

    try {
      await c.session.hook?.("context", (event: any) => {
        const sessionID = event?.sessionID
        if (!sessionID) return
        const memberships = service.findMembersBySession(sessionID)
        // Token saving: non-member sessions see no room tools at all; members only see
        // tools their role can actually use. This is schema pruning only, not authorization.
        pruneRoomTools(event.tools, memberships)
        if (memberships.length === 0) return
        const text = briefing(sessionID, memberships)
        if (Array.isArray(event.system)) event.system.push({ type: "text", text })
        else if (event.system) event.system.push?.({ type: "text", text })
      })
    } catch (error) {
      console.error("[opencode-rooms] context hook failed:", error)
    }

    // Manager idle hook: when a Manager finishes its turn with no pending input, compute
    // structured stage obligations and relay a wake only when one is actionable.
    try {
      await c.session.hook?.("experimental.idle", async (event: any) => {
        const sessionID = event?.sessionID
        if (!sessionID) return
        try {
          await service.relayStageForSession(sessionID)
        } catch (error) {
          console.error("[opencode-rooms] stage idle relay failed:", error)
        }
      })
    } catch (error) {
      console.error("[opencode-rooms] idle hook failed:", error)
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

    // Watchdog: if a Worker reported blocked/completed but its Manager never acts,
    // surface a human decision instead of letting the room silently go idle.
    const stallTimeoutMs = Number(c.options?.stallTimeoutMs ?? 180000)
    const watchdog = setInterval(() => {
      try {
        const created = service.escalateStalledTasks(Number.isFinite(stallTimeoutMs) ? stallTimeoutMs : 180000)
        if (created > 0) console.log(`[opencode-rooms] escalated ${created} stalled task(s) to human decisions`)
      } catch (error) {
        console.error("[opencode-rooms] stalled-task watchdog failed:", error)
      }
    }, 30000)

    // Low-frequency fallback safety net: if an idle hook is missed (or the runtime does not
    // deliver it), wake the Manager only when session.get confirms the session is NOT busy.
    const isSessionBusy = async (sessionID: string): Promise<boolean | null> => {
      try {
        const get = (c.session as any).get
        if (typeof get !== "function") return null
        const info: any = await get.call(c.session, { sessionID })
        const time = info?.time ?? info?.data?.time
        if (!time) return null
        if (time.busy == null) return false
        const busy = Number(time.busy)
        if (!Number.isFinite(busy)) return null
        if (time.idle == null) return true
        const idle = Number(time.idle)
        if (!Number.isFinite(idle)) return null
        return busy > idle
      } catch {
        return null
      }
    }
    const actionable = new Set(["PLAN_STAGE", "PLAN_NEXT_ITERATION", "REVIEW_TASKS", "HANDLE_BLOCKERS", "TRIAGE_TASKS", "VERIFY_STAGE"])
    const stageFallback = setInterval(() => {
      void (async () => {
        try {
          for (const room of service.listRooms()) {
            const stage = service.getActiveStage(room.id)
            if (!stage || stage.autoPaused) continue
            const manager = room.rootManagerMemberId
              ? service.listMembers(room.id).find((m) => m.id === room.rootManagerMemberId)
              : undefined
            if (!manager) continue
            const busy = await isSessionBusy(manager.agent.sessionId)
            if (busy !== false) continue
            const obligation = service.getStageObligation(room.id)
            if (!actionable.has(obligation.action)) continue
            await service.scheduleReconcile(room.id, "fallback_idle_scan")
          }
        } catch (error) {
          console.error("[opencode-rooms] stage fallback scan failed:", error)
        }
      })()
    }, 30000)

    // Restart recovery: re-evaluate rooms with an active stage once after plugin load.
    const startupTimer = setTimeout(() => {
      for (const room of service.listRooms()) {
        if (!service.getActiveStage(room.id)) continue
        void service.scheduleReconcile(room.id, "plugin_startup").catch((error) => {
          console.error("[opencode-rooms] startup stage reconcile failed:", error)
        })
      }
    }, 2000)

    console.log(`[opencode-rooms] loaded (${service.listRooms().length} rooms)`)

    return () => {
      clearInterval(watchdog)
      clearInterval(stageFallback)
      clearTimeout(startupTimer)
      controller.abort()
      service.dispose()
      try {
        service.store.close()
      } catch {}
    }
  },
})
