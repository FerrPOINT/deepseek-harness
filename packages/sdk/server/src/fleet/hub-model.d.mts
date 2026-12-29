import type { Context } from '@deepseek-ai/cordis'

interface FleetHubDescriptor {
  deploymentId: string
  revision: string
  provider: string
  model: string
  hubCallbackOrigin: string
  researchPolicySha256?: string
}

interface FleetHubRequest {
  baseURL: string
  provider: string
  model: string
  sessionId: string
  purpose?: string
}

interface FleetHubAgent {
  session: { id: string; ownEvents(): readonly unknown[] }
}

interface FleetHubBoundary {
  openTurnStartSeq: number | null
  lastStepStartSeq: number | null
}

export function createHubModelTransport(descriptor: FleetHubDescriptor, credential: { generation: string; token: string }): {
  matches(request: FleetHubRequest): boolean
  fetch(request: FleetHubRequest, agent: FleetHubAgent | undefined, boundary: FleetHubBoundary | undefined, progress: () => void): typeof fetch
}

export function apply(ctx: Context): Promise<void>
