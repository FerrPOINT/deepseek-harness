import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SubprocessSpawnSpec } from '@deepseek-ai/dsh-subprocess'
import type { ToolActivationContext, ToolRunContext } from '@deepseek-ai/dsh-tools'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { FleetTaskScope } from './task-scope.mjs'
import { fleetRunAdmission, fleetTaskScope } from './task-scope.mjs'

export const name = 'fleet-workflow-tools'
export const inject = ['tools', 'subprocess']

const trackerProgram = '/usr/local/bin/task-tracker'
const workflowProgram = '/usr/local/bin/project-workflow'
const maxBytes = 128 * 1024
const reads = new Map([
  ['context', ['context']], ['input', ['input']], ['questions', ['questions']],
  ['requirements', ['requirements']], ['discussion', ['discussion', 'read']], ['lifecycle', ['lifecycle']],
])
const writes = new Map([
  ['start', ['stage', 'start']], ['publish_question', ['question', 'publish']],
  ['publish_requirements', ['revision', 'publish']], ['comment', ['discussion', 'publish']],
  ['complete', ['pm', 'completion', 'submit']], ['propose_result', ['result', 'propose']],
])

function scopeFor(agent: Agent | undefined, concreteAgent: string) {
  const session = agent?.session
  if (!session || !/^fleet-run-[a-f0-9]{64}$/.test(session.id)) return undefined
  const identity = fleetRunAdmission(session.ownEvents())?.identity
  if (identity?.deploymentId !== concreteAgent) return undefined
  return fleetTaskScope(identity.taskScope?.workflow, identity.taskScope?.tracker, concreteAgent)
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function object(text: string): Record<string, unknown> {
  if (Buffer.byteLength(text) > maxBytes) throw new Error('Workflow document is too large')
  const value: unknown = JSON.parse(text)
  if (!isObject(value)) {
    throw new Error('Expected a JSON document')
  }
  return value
}

function fence(scope: FleetTaskScope) {
  const { assignment_id, execution_id, agent_id, assignment_version } = scope.tracker
  return { assignment_id, execution_id, agent_id, assignment_version }
}

function positiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

function matchesAssignment(value: unknown, scope: FleetTaskScope, version: 'version' | 'fencing_token') {
  return isObject(value) && value.assignment_id === scope.tracker.assignment_id
    && value.execution_id === scope.tracker.execution_id && value.agent_id === scope.tracker.agent_id
    && value.machine_subject === scope.tracker.machine_subject && value[version] === scope.tracker.assignment_version
}

function resultText(_: unknown, result: { exit_code: number; output: string }) {
  return [{ type: 'text' as const, text: result.exit_code === 0 ? result.output : `Exit code ${result.exit_code}\n${result.output}` }]
}

const output = {
  schema: {
    type: 'object',
    properties: {
      exit_code: { type: 'integer', required: true },
      output: { type: 'string', required: true },
    },
    additionalProperties: false,
  } as const,
  render: resultText,
}

export function apply(ctx: Context) {
  const { FLEET_AGENT_ID, TASKTRACKER_TOKEN, PROJECT_WORKFLOW_API_TOKEN } = process.env
  if (!FLEET_AGENT_ID || !TASKTRACKER_TOKEN || !PROJECT_WORKFLOW_API_TOKEN) {
    throw new Error('The Fleet Workflow profile requires both installed CLI identities')
  }
  const trackerEnv = { TASKTRACKER_TOKEN }
  const workflowEnv = { PROJECT_WORKFLOW_API_TOKEN, PROJECT_WORKFLOW_MODE: 'platform' }
  const when = ({ agent }: ToolActivationContext) => scopeFor(agent, FLEET_AGENT_ID) !== undefined
  const requireScope = ({ agent }: ToolRunContext) => {
    const scope = scopeFor(agent, FLEET_AGENT_ID)
    if (scope === undefined) throw new Error('No Fleet task assignment for this run')
    return scope
  }

  async function execute(argv: string[], env: SubprocessSpawnSpec['env'], input: string | undefined, signal: AbortSignal) {
    if (input !== undefined && Buffer.byteLength(input) > maxBytes) throw new Error('Workflow document is too large')
    const handle = ctx.subprocess.spawn({
      argv, cwd: '/workspace', env, signal, graceMs: 2000,
      stdio: { stdin: input === undefined ? 'ignore' : { data: input },
        stdout: { maxBytes }, stderr: { maxBytes } },
    })
    const { exitCode } = await handle.done
    signal.throwIfAborted()
    const stream = (exitCode === 0 ? handle.collected.stdout : handle.collected.stderr)?.readFrom(0)
    if (stream?.lossy) throw new Error('Workflow CLI output is too large')
    const text = stream?.text.trim() || 'The command returned no output'
    const redacted = text.replaceAll(trackerEnv.TASKTRACKER_TOKEN, '[credential]')
      .replaceAll(workflowEnv.PROJECT_WORKFLOW_API_TOKEN, '[credential]')
    return { exit_code: exitCode ?? 1, output: redacted }
  }

  ctx.tools.register(defineTool({
    name: 'task_tracker',
    description: 'Read or update the Tracker task assigned to this run. Tracker checks assignment and owner permissions.',
    parameters: {
      action: { type: 'string', required: true,
        enum: [...reads.keys(), ...writes.keys(), 'confirmation'] },
      document: { type: 'string', description: 'JSON CLI request with its operation key. Start uses the current assignment fence. Use complete for PM and propose_result for a technical result.' },
      revision: { type: 'integer', description: 'Requirements revision to use for confirmation read.' },
    },
    output,
    timeoutMs: 30000,
    async execute(args, exec) {
      const scope = requireScope(exec)
      const task = ['--task', scope.tracker.task_id]
      const read = reads.get(args.action)
      if (read) return execute([trackerProgram, 'sdlc', ...read, ...task], trackerEnv, undefined, exec.signal)
      if (args.action === 'confirmation' && positiveInteger(args.revision)) {
        return execute([trackerProgram, 'sdlc', 'confirmation', 'read', ...task, '--revision', String(args.revision)],
          trackerEnv, undefined, exec.signal)
      }
      const write = writes.get(args.action)
      if (!write || typeof args.document !== 'string') throw new Error('An exact Tracker write document is required')
      const body = object(args.document)
      if (args.action === 'start' || args.action === 'propose_result') {
        const current = await execute([trackerProgram, 'sdlc', 'context', ...task], trackerEnv, undefined, exec.signal)
        if (current.exit_code !== 0) return current
        const context = object(current.output)
        if (typeof context.stage !== 'string' || !matchesAssignment(context.assignment, scope, 'version')) {
          throw new Error('The current Tracker assignment changed')
        }
        if (context.stage === 'Draft') {
          if (args.action === 'propose_result') throw new Error('A PM run must use complete')
          body.fence = { kind: 'pm', ...fence(scope) }
        } else {
          const currentLifecycle = await execute([trackerProgram, 'sdlc', 'lifecycle', ...task], trackerEnv, undefined, exec.signal)
          if (currentLifecycle.exit_code !== 0) return currentLifecycle
          const receipt = object(currentLifecycle.output).receipt
          if (!isObject(receipt)) throw new Error('Tracker returned no current delivery receipt')
          const { assignment, lease } = receipt
          if (!isObject(assignment) || !matchesAssignment(assignment, scope, 'fencing_token')
            || assignment.task_id !== scope.tracker.task_id
            || !isObject(lease) || typeof assignment.lease_id !== 'string' || assignment.lease_id !== lease.lease_id
            || lease.holder_subject !== scope.tracker.machine_subject || !positiveInteger(lease.version)) {
            throw new Error('The current Tracker delivery assignment or binding changed')
          }
          body.fence = {
            ...(args.action === 'start' ? { kind: 'delivery' } : {}),
            assignment_id: scope.tracker.assignment_id,
            execution_id: scope.tracker.execution_id,
            fencing_token: scope.tracker.assignment_version,
            lease_id: assignment.lease_id,
            expected_lease_version: lease.version,
          }
        }
      } else {
        body.fence = fence(scope)
      }
      if (args.action === 'complete') body.interaction_protocol = 'configured-cli-v1'
      return execute([trackerProgram, 'sdlc', ...write, ...task, '--from-file', '-'],
        trackerEnv, JSON.stringify(body), exec.signal)
    },
  }), { when })

  ctx.tools.register(defineTool({
    name: 'project_workflow',
    description: 'Read the assigned Workflow phase or submit its phase report with the current version and operation key.',
    parameters: {
      report: { type: 'string', description: 'Phase report JSON. Omit to read the current phase.' },
      expected_version: { type: 'integer' },
      operation_key: { type: 'string' },
      requirements_revision: { type: 'integer' },
      requirements_sha256: { type: 'string' },
    },
    output,
    timeoutMs: 120000,
    async execute(args, exec) {
      const scope = requireScope(exec)
      const options = [`--task=${scope.workflow}`]
      if (args.report !== undefined) {
        if (!positiveInteger(args.expected_version) || !args.operation_key) {
          throw new Error('Workflow reports require the exact phase version and operation key')
        }
        const current = await execute([trackerProgram, 'sdlc', 'context', '--task', scope.tracker.task_id],
          trackerEnv, undefined, exec.signal)
        if (current.exit_code !== 0) return current
        if (!matchesAssignment(object(current.output).assignment, scope, 'version')) {
          throw new Error('The current Tracker assignment changed')
        }
        options.push('--report', '-', `--operation-key=${args.operation_key}`, `--expected-version=${args.expected_version}`)
        if (args.requirements_revision !== undefined || args.requirements_sha256 !== undefined) {
          if (!positiveInteger(args.requirements_revision) || !/^[a-f0-9]{64}$/.test(args.requirements_sha256 ?? '')) {
            throw new Error('Owner confirmation requires the saved requirements revision and hash')
          }
          options.push(`--requirements-revision=${args.requirements_revision}`, `--requirements-sha256=${args.requirements_sha256}`)
        }
      }
      return execute([workflowProgram, '--json', 'step', ...options], workflowEnv, args.report, exec.signal)
    },
  }), { when })
}
