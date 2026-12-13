import type { Context } from '@deepseek-ai/cordis'

interface FleetModelDescriptor {
  deploymentId: string
  provider: string
  model: string
  revision: string
  hubCallbackOrigin: string
  researchPolicySha256?: string
}

interface FleetModelRequest {
  baseURL: string
  provider: string
  model: string
  sessionId: string
  purpose?: string
}

interface FleetModelAgent {
  session: { id: string; ownEvents(): readonly object[] }
}

interface FleetModelBoundary {
  openTurnStartSeq: number | null
  lastStepStartSeq: number | null
}

export function createHubModelTransport(descriptor: FleetModelDescriptor, credential: { generation: string; token: string }): {
  matches(request: FleetModelRequest): boolean
  fetch(request: FleetModelRequest, agent: FleetModelAgent | undefined, boundary: FleetModelBoundary): typeof globalThis.fetch
}

export function apply(ctx: Context): Promise<void>
