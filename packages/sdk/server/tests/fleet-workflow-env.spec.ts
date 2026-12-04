import assert from 'node:assert/strict'
import { once } from 'node:events'
import type { AddressInfo } from 'node:net'
import { describe, expect, it } from 'vitest'
import { fleetHttpServer } from '../src/fleet/http.mjs'
import { workflowEnvironmentProof } from '../src/fleet/workflow-env.mjs'

const revision = 'a'.repeat(64)
const environment = {
  PROJECT_WORKFLOW_NAMESPACE_ID: '101',
  PROJECT_WORKFLOW_API_TOKEN: 'sdlc_pat_synthetic_market_a',
  FLEET_AGENT_ID: '8ce88a09-7515-41fa-9c73-c80976e8843d',
}
const keys = Object.keys(environment)
const token = `fcd_${environment.FLEET_AGENT_ID}.${'1'.repeat(64)}`
const signature = '38ccb13f20d143d5097e0f2c658f4320b90392a137ed90e3bcd398152cca140c'

describe('Fleet Workflow environment proof', () => {
  it('signs the exact installed values and generation', () => {
    expect(workflowEnvironmentProof(keys, environment, token, revision)).toBe(signature)
    expect(workflowEnvironmentProof(keys.toReversed(), environment, token, revision)).toBe(signature)
    expect(workflowEnvironmentProof(keys, { ...environment, PROJECT_WORKFLOW_NAMESPACE_ID: '102' }, token, revision))
      .not.toBe(signature)
    expect(workflowEnvironmentProof(keys, environment, token, 'b'.repeat(64))).not.toBe(signature)
    expect(workflowEnvironmentProof(keys, environment, 'neighbor-generation', revision)).not.toBe(signature)
    expect(workflowEnvironmentProof(keys, { ...environment, PROJECT_WORKFLOW_API_TOKEN: undefined }, token, revision))
      .toBeUndefined()
    expect(() => workflowEnvironmentProof([...keys, keys[0]], environment, token, revision)).toThrow()
    expect(() => workflowEnvironmentProof(['FLEET_AGENT_ID\n'], environment, token, revision)).toThrow()
  })

  it('exposes only the proof through the authenticated capabilities endpoint', async () => {
    const workflowProof = workflowEnvironmentProof(keys, environment, token, revision)
    assert.ok(workflowProof)
    const server = fleetHttpServer({
      token, revision, deploymentId: environment.FLEET_AGENT_ID, provider: 'fixture', model: 'market',
      workflowProof,
    }, { request: async () => { throw new Error('Unexpected SDK request') } }, () => true)
    server.listen(0, '127.0.0.1')
    try {
      await once(server, 'listening')
      const { port } = server.address() as AddressInfo
      const url = `http://127.0.0.1:${port}/v1/capabilities`
      const denied = await fetch(url)
      expect(denied.status).toBe(401)
      expect(await denied.text()).not.toContain(signature)
      const authorized = await fetch(url, { headers: { authorization: `Bearer ${token}` } })
      expect(authorized.status).toBe(200)
      const body = await authorized.text()
      expect(JSON.parse(body).workflow_environment_sha256).toBe(signature)
      expect(body).not.toContain(environment.PROJECT_WORKFLOW_API_TOKEN)
    } finally {
      server.closeAllConnections()
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
    }
  })
})
