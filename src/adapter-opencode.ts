import type { AgentAdapter, DeliveryEnvelope, DeliveryReceipt } from "./adapter.ts"
import type { AgentRef } from "./types.ts"

export interface SyntheticCapableSession {
  synthetic(input: {
    sessionID: string
    id?: string
    text: string
    description?: string
    metadata?: Record<string, unknown>
    delivery?: "queue" | "steer"
    resume?: boolean
  }): Promise<{ id?: string } | void>
  interrupt?(input: { sessionID: string; resume?: boolean }): Promise<{ interrupted?: boolean } | void>
}

export class OpenCodeAdapter implements AgentAdapter {
  readonly runtime = "opencode"
  private readonly session: SyntheticCapableSession

  constructor(session: SyntheticCapableSession) {
    this.session = session
  }

  async deliver(envelope: DeliveryEnvelope): Promise<DeliveryReceipt> {
    const res = await this.session.synthetic({
      sessionID: envelope.member.agent.sessionId,
      text: envelope.text,
      description: envelope.description,
      delivery: envelope.delivery,
      resume: true,
      metadata: envelope.metadata,
    })
    return { externalMessageId: res && typeof res === "object" && "id" in res ? String(res.id) : undefined, state: "admitted" }
  }

  async interrupt(agent: AgentRef): Promise<void> {
    if (this.session.interrupt) await this.session.interrupt({ sessionID: agent.sessionId })
  }
}
