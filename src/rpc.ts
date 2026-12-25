import { Rpc } from "@opencode/plugin/rpc"

const empty = { type: "object", additionalProperties: false } as const
const str = { type: "string" } as const
const num = { type: "number" } as const
const bool = { type: "boolean" } as const
const anyObject = { type: "object", additionalProperties: true } as const

export const RoomsRpc = Rpc.define({
  id: "rooms",
  methods: {
    overview: {
      input: empty,
      output: anyObject,
    },
    getRoomState: {
      input: { type: "object", properties: { roomId: str }, required: ["roomId"], additionalProperties: false },
      output: anyObject,
    },
    createRoom: {
      input: {
        type: "object",
        properties: { name: str, mode: { type: "string", enum: ["flat", "managed"] }, objective: str, token: str },
        required: ["name"],
        additionalProperties: false,
      },
      output: anyObject,
    },
    addMember: {
      input: {
        type: "object",
        properties: { roomId: str, sessionId: str, name: str, role: { type: "string", enum: ["manager", "worker", "observer"] }, directory: str, runtime: str, token: str },
        required: ["roomId", "sessionId"],
        additionalProperties: false,
      },
      output: anyObject,
    },
    removeMember: {
      input: { type: "object", properties: { roomId: str, memberId: str, token: str }, required: ["roomId", "memberId"], additionalProperties: false },
      output: anyObject,
    },
    deleteRoom: {
      input: { type: "object", properties: { roomId: str, token: str }, required: ["roomId"], additionalProperties: false },
      output: anyObject,
    },
    archiveRoom: {
      input: { type: "object", properties: { roomId: str, token: str }, required: ["roomId"], additionalProperties: false },
      output: anyObject,
    },
    unarchiveRoom: {
      input: { type: "object", properties: { roomId: str, token: str }, required: ["roomId"], additionalProperties: false },
      output: anyObject,
    },
    setManager: {
      input: { type: "object", properties: { roomId: str, memberId: str, token: str }, required: ["roomId", "memberId"], additionalProperties: false },
      output: anyObject,
    },
    setRoomMode: {
      input: {
        type: "object",
        properties: { roomId: str, mode: { type: "string", enum: ["flat", "managed"] }, token: str },
        required: ["roomId", "mode"],
        additionalProperties: false,
      },
      output: anyObject,
    },
    startStage: {
      input: {
        type: "object",
        properties: { roomId: str, goal: str, maxIterations: num, token: str },
        required: ["roomId", "goal"],
        additionalProperties: false,
      },
      output: anyObject,
    },
    resumeStage: {
      input: { type: "object", properties: { roomId: str, token: str }, required: ["roomId"], additionalProperties: false },
      output: anyObject,
    },
    startRun: {
      input: {
        type: "object",
        properties: { roomId: str, objective: str, maxAutoWakes: num, reservedWakes: num, maxChainDepth: num, maxChainWakes: num, maxConcurrentWakes: num, maxPendingPerSession: num, token: str },
        required: ["roomId"],
        additionalProperties: false,
      },
      output: anyObject,
    },
    pauseRun: {
      input: { type: "object", properties: { runId: str, emergency: bool, token: str }, required: ["runId"], additionalProperties: false },
      output: anyObject,
    },
    resumeRun: {
      input: { type: "object", properties: { runId: str, token: str }, required: ["runId"], additionalProperties: false },
      output: anyObject,
    },
    addBudget: {
      input: { type: "object", properties: { runId: str, extraWakes: num, token: str }, required: ["runId", "extraWakes"], additionalProperties: false },
      output: anyObject,
    },
    cancelRun: {
      input: { type: "object", properties: { runId: str, token: str }, required: ["runId"], additionalProperties: false },
      output: anyObject,
    },
    sendHumanMessage: {
      input: {
        type: "object",
        properties: { roomId: str, text: str, targets: { type: "array", items: str }, expectsReply: str, passive: bool, token: str },
        required: ["roomId", "text"],
        additionalProperties: false,
      },
      output: anyObject,
    },
    listDecisions: {
      input: { type: "object", properties: { roomId: str, state: str }, additionalProperties: false },
      output: anyObject,
    },
    resolveDecision: {
      input: {
        type: "object",
        properties: {
          decisionId: str,
          kind: { type: "string", enum: ["select_option", "reject", "new_instruction", "continue"] },
          selectedOptionId: str,
          instruction: str,
          idempotencyKey: str,
          token: str,
        },
        required: ["decisionId", "kind", "idempotencyKey"],
        additionalProperties: false,
      },
      output: anyObject,
    },
  },
  events: {
    changed: {
      schema: { type: "object", properties: { roomId: str }, required: ["roomId"], additionalProperties: false },
    },
  },
})

export type RoomsRpcDefinition = typeof RoomsRpc
export const RPC_ID = "rooms"
