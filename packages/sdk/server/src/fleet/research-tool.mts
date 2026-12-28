import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ToolSchema } from '@deepseek-ai/dsh-llm'
import { fleetResearchRun, fleetRunAdmission } from './task-scope.mjs'

export const name = 'fleet-research-tool'
export const inject = ['tools', 'subprocess']

const tool = 'fleet_research'
const python = '/usr/bin/python3'
const policy = '/etc/dsh/research-command.py'
const maxBytes = 128 * 1024

function scopeFor(agent: Agent | undefined, deploymentId: string): string | undefined {
  const session = agent?.session
  if (!session || !/^fleet-run-[a-f0-9]{64}$/.test(session.id)) return undefined
  const identity = fleetRunAdmission(session.ownEvents())?.identity
  if (!identity || identity.deploymentId !== deploymentId || identity.taskScope !== undefined || identity.creationScope !== undefined) return undefined
  return fleetResearchRun(identity.sessionId, deploymentId)
}

export async function apply(ctx: Context) {
  const { FLEET_AGENT_ID, PROJECT_WORKFLOW_API_TOKEN, CICD_API_TOKEN, PDLC_FLEET_CONTROL_TOKEN } = process.env
  if (!FLEET_AGENT_ID || !PROJECT_WORKFLOW_API_TOKEN || !CICD_API_TOKEN || !PDLC_FLEET_CONTROL_TOKEN) {
    throw new Error('The Fleet research profile requires its installed research identities')
  }
  const credentials = [PROJECT_WORKFLOW_API_TOKEN, CICD_API_TOKEN, PDLC_FLEET_CONTROL_TOKEN]
  const environment = {
    FLEET_AGENT_ID, PROJECT_WORKFLOW_API_TOKEN, CICD_API_TOKEN, PDLC_FLEET_CONTROL_TOKEN,
    FLEET_CLI_PROTOCOL: process.env.FLEET_CLI_PROTOCOL,
    PROJECT_WORKFLOW_NAMESPACE_ID: process.env.PROJECT_WORKFLOW_NAMESPACE_ID,
    PROJECT_WORKFLOW_URL: process.env.PROJECT_WORKFLOW_URL,
    CICD_API_URL: process.env.CICD_API_URL,
    PDLC_FLEET_CONTROL_URL: process.env.PDLC_FLEET_CONTROL_URL,
    PDLC_CLI_TRUSTED_HTTP_ORIGINS: process.env.PDLC_CLI_TRUSTED_HTTP_ORIGINS,
  }

  async function execute(args: string[], input: string | undefined, signal: AbortSignal) {
    const handle = ctx.subprocess.spawn({
      argv: [python, '-B', policy, ...args],
      cwd: '/workspace',
      env: input === undefined ? undefined : environment,
      signal,
      graceMs: 2000,
      stdio: { stdin: input === undefined ? 'ignore' : { data: input }, stdout: { maxBytes }, stderr: { maxBytes } },
    })
    const { exitCode } = await handle.done
    signal.throwIfAborted()
    const result = handle.collected.stdout?.readFrom(0)
    if (exitCode !== 0 || !result || result.lossy) throw new Error('Fleet research command is unavailable')
    return credentials.reduce((output, value) => output.replaceAll(value, '[credential]'), result.text.trim())
  }

  const schema = JSON.parse(await execute(['--schema'], undefined, AbortSignal.timeout(8000))) as ToolSchema
  if (schema.name !== tool || typeof schema.description !== 'string'
    || schema.parameters?.type !== 'object' || schema.parameters.additionalProperties !== false) {
    throw new Error('Invalid Fleet research tool schema')
  }
  const scope = (agent: Agent | undefined) => scopeFor(agent, FLEET_AGENT_ID)
  ctx.tools.register({
    ...schema,
    output: {
      schema: { type: 'string' },
      render(_args, result) { return [{ type: 'text', text: String(result) }] },
    },
    timeoutMs: 120000,
    async execute(args, { agent, signal }) {
      const run = scope(agent)
      if (run === undefined) throw new Error('No Fleet research run for this session')
      return execute(['--run', run], JSON.stringify(args), signal)
    },
  }, { when: ({ agent }) => scope(agent) !== undefined })
  ctx.on('agent/created', ({ agent }) => { agent.ctx.tools.restrict({ allow: [tool] }) })
  ctx.tools.guard(execution => execution.name === tool && scope(execution.agent) !== undefined
    ? undefined : 'This Fleet deployment allows tools only within its assigned research run')
}
