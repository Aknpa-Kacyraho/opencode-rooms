import type { AgentRef, ID, RoomMember } from "./types.ts"

export interface DeliveryEnvelope {
  deliveryId: ID
  roomId: ID
  member: RoomMember
  text: string
  description: string
  metadata: Record<string, unknown>
  delivery: "queue" | "steer"
}

export interface DeliveryReceipt {
  externalMessageId?: string
  state: "queued" | "admitted" | "unknown"
}

export interface AgentAdapter {
  readonly runtime: string
  deliver(envelope: DeliveryEnvelope): Promise<DeliveryReceipt>
  interrupt?(agent: AgentRef): Promise<void>
  status?(agent: AgentRef): Promise<"idle" | "running" | "unknown">
}

export class FakeAdapter implements AgentAdapter {
  readonly runtime: string
  readonly delivered: DeliveryEnvelope[] = []

  constructor(runtime = "opencode") {
    this.runtime = runtime
  }

  async deliver(envelope: DeliveryEnvelope): Promise<DeliveryReceipt> {
    this.delivered.push(envelope)
    return { externalMessageId: `fake_${this.delivered.length}`, state: "queued" }
  }
}
