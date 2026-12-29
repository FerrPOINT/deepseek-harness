import type { Server } from 'node:http'

interface FleetDeployment {
  token: string
  revision: string
  deploymentId: string
  provider: string
  model: string
  workflowProof?: string
  workflowTools?: boolean
  discussion?: boolean
  signedHubCallback?: boolean
  researchPolicySha256?: string
  workspaceCommand?: {
    sha256: string
    execute(body: Record<string, unknown>, signal: AbortSignal): Promise<{ status: number; stdout?: string }>
  }
}

interface FleetRunPeer {
  request(method: string, params: Record<string, unknown>, signal: AbortSignal): Promise<unknown>
}

export function fleetHttpServer(config: FleetDeployment, peer: FleetRunPeer, isReady: () => boolean): Server
