import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, rmdir, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { SubprocessSpawnSpec } from '@deepseek-ai/dsh-subprocess'
import type { ToolActivationContext, ToolRunContext } from '@deepseek-ai/dsh-tools'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { deliveryActions, executeForgeDelivery } from './forge-delivery.mjs'
import { executeForgeReview, reviewActions } from './forge-review.mjs'
import { executeForgeWorkspace, forgeActions, readAssignedForgeProfile, readAssignedForgeWorkspace } from './forge-workspace.mjs'
import type { FleetTaskScope } from './task-scope.mjs'
import { fleetCreationScope, fleetRunAdmission, fleetTaskScope } from './task-scope.mjs'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'fleet-workflow-continuation': { kind: 'fleet-workflow-continuation'; assignmentId: string; version: number }
  }
}

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'fleet-workflow-continuation': { kind: 'fleet-workflow-continuation'; assignmentId: string; version: number }
  }
}

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'fleet-workflow-continuation': { kind: 'fleet-workflow-continuation'; assignmentId: string; version: number }
  }
}

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'fleet-workflow-continuation': { kind: 'fleet-workflow-continuation'; assignmentId: string; version: number }
  }
}

export const name = 'fleet-workflow-tools'
export const inject = ['tools', 'subprocess']

const trackerProgram = '/usr/local/bin/task-tracker'
const workflowProgram = '/usr/local/bin/project-workflow'
const maxBytes = 128 * 1024
const uuid = '[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}'
const uuidPattern = new RegExp(`^${uuid}$`)
const attachmentReference = new RegExp(`^tracker-attachment:(${uuid})$`)
const sha256Pattern = /^[a-f0-9]{64}$/
const reads = new Map([
  ['context', ['context']], ['input', ['input']], ['questions', ['questions']],
  ['requirements', ['requirements']], ['discussion', ['discussion', 'read']], ['lifecycle', ['lifecycle']],
])
const writes = new Map([
  ['start', ['stage', 'start']], ['publish_question', ['question', 'publish']], ['cancel_question', ['question', 'cancel']],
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

function creationScopeFor(agent: Agent | undefined, concreteAgent: string) {
  const session = agent?.session
  if (!session || !/^fleet-run-[a-f0-9]{64}$/.test(session.id)) return undefined
  const identity = fleetRunAdmission(session.ownEvents())?.identity
  if (identity?.deploymentId !== concreteAgent || identity.taskScope !== undefined) return undefined
  return fleetCreationScope(identity.creationScope, concreteAgent)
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

function workflowProgress(events: readonly SessionEvent[], turn: number, scope: FleetTaskScope) {
  const reports = new Set<string>()
  let last: Record<string, unknown> | undefined
  let continued = 0
  for (const event of events) {
    if (event.type === 'user/message' && event.data.source.kind === 'fleet-workflow-continuation'
      && event.data.source.assignmentId === scope.tracker.assignment_id) {
      continued = Math.max(continued, event.data.source.version)
    }
    if (event.type === 'tool/call' && event.data.turn === turn && event.data.name === 'project_workflow') {
      try {
        const args = object(event.data.arguments)
        if (args.action === 'report' || args.action === 'receipt') reports.add(event.data.callId)
      } catch { /* Invalid arguments are not evidence of Workflow progress. */ }
    }
    if (event.type !== 'tool/result' || event.data.turn !== turn || !reports.has(event.data.message.toolCallId)) continue
    last = undefined
    if (event.data.message.isError) continue
    const output = event.data.message.content.find(block => block.type === 'text')
    if (output?.type !== 'text') continue
    try {
      const result = object(output.text)
      const records = result.records
      const receipt = Array.isArray(records) && records.length === 1 && isObject(records[0]) ? records[0].result : result
      if (isObject(receipt)) last = receipt
    } catch { /* A failed CLI call is not a valid accepted report. */ }
  }
  if (!last || last.interaction_protocol !== 'configured-cli-v1' || last.task !== scope.workflow
    || last.business_task_ref !== scope.tracker.task_id || last.assignment_ref !== scope.tracker.assignment_id
    || last.concrete_agent_ref !== scope.tracker.agent_id || last.verdict !== 'PASS'
    || last.status !== 'active' || last.complete !== false || !positiveInteger(last.version)
    || last.version <= continued || typeof last.next_phase_code !== 'string'
    || last.next_phase_code === last.current_phase_code || last.phase_code !== last.next_phase_code) return undefined
  return { version: last.version, phase: last.next_phase_code }
}

function currentContext(value: string, scope: FleetTaskScope) {
  const context = object(value)
  if (typeof context.stage !== 'string' || !matchesAssignment(context.assignment, scope, 'version')) {
    throw new Error('The current Tracker assignment changed')
  }
  return context
}

function requirePlanning(context: Record<string, unknown>) {
  if ((context.stage !== 'Analysis' && context.stage !== 'Architecture') || context.status !== 'InProgress') {
    throw new Error('Project source reads require the current active Analysis or Architecture assignment')
  }
}

function sourceFileArguments(args: { action: string; path?: string; offset?: number }, repository: string, commit: string) {
  if (args.action !== 'tree' && args.action !== 'blob') throw new Error('Use tree or blob to read source files')
  const path = args.path ?? ''
  if ((args.action === 'blob' && !path) || (path && path.split('/').some(part => !part || part === '.' || part === '..'))
    || path.length > 1024 || /[\\\p{Cc}]/u.test(path)) throw new Error('Invalid repository path')
  const command = [args.action, '--repo', repository, '--git-ref', commit]
  if (path) command.push('--path', path)
  if (args.action === 'tree') command.push('--limit', '20', '--offset', String(args.offset ?? 0))
  return command
}

async function withArtifactFile<T>(name: string, use: (file: string) => Promise<T>): Promise<T> {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-tracker-artifact-'))
  const file = join(directory, name)
  try {
    return await use(file)
  } finally {
    await rm(file, { force: true })
    await rmdir(directory)
  }
}

function verifyArtifactReceipt(value: string, scope: FleetTaskScope, fileName: string, bytes: Buffer) {
  const saved = object(value)
  const artifact = saved.artifact
  if (saved.issue_id !== scope.tracker.task_id || saved.file_name !== fileName || saved.size_bytes !== bytes.length
    || typeof saved.id !== 'string' || !isObject(artifact) || !isObject(artifact.binding) || !isObject(artifact.receipt)
    || artifact.binding.assignment_id !== scope.tracker.assignment_id || artifact.binding.execution_id !== scope.tracker.execution_id
    || artifact.receipt.reference !== `tracker-attachment:${saved.id}`
    || artifact.receipt.sha256 !== createHash('sha256').update(bytes).digest('hex')) {
    throw new Error('Tracker artifact receipt does not match the assigned task and uploaded bytes')
  }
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
  const forgeToken = process.env.CICD_API_TOKEN
  const wikiToken = process.env.WIKI_TOKEN
  const credentials = [trackerEnv.TASKTRACKER_TOKEN, workflowEnv.PROJECT_WORKFLOW_API_TOKEN]
  if (forgeToken) credentials.push(forgeToken)
  if (wikiToken) credentials.push(wikiToken)
  const redact = (value: string) => credentials.reduce((text, credential) => text.replaceAll(credential, '[credential]'), value)
  const when = ({ agent }: ToolActivationContext) => scopeFor(agent, FLEET_AGENT_ID) !== undefined
  const withoutCheckout = ({ agent }: ToolActivationContext) => {
    const scope = scopeFor(agent, FLEET_AGENT_ID)
    return scope !== undefined && scope.tracker.forge_session_id === undefined
  }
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
    // Workflow writes its machine-readable result to stdout even when the command fails.
    const stdoutFirst = exitCode === 0 || argv[0] === workflowProgram
    const [primary, secondary] = stdoutFirst
      ? [handle.collected.stdout, handle.collected.stderr]
      : [handle.collected.stderr, handle.collected.stdout]
    const stream = primary?.readFrom(0)
    if (stream?.lossy) throw new Error('Workflow CLI output is too large')
    const fallback = stream?.text.trim() ? undefined : secondary?.readFrom(0)
    if (fallback?.lossy) throw new Error('Workflow CLI output is too large')
    const text = stream?.text.trim() || fallback?.text.trim() || 'The command returned no output'
    return { exit_code: exitCode ?? 1, output: redact(text) }
  }

  const readContext = (scope: FleetTaskScope, signal: AbortSignal) =>
    execute([trackerProgram, 'sdlc', 'context', '--task', scope.tracker.task_id], trackerEnv, undefined, signal)

  // Workflow owns the phase boundary. A completed model step does not complete an unfinished assignment.
  ctx.on('agent/turn-stopping', async ({ agent, turn, signal }) => {
    const scope = scopeFor(agent, FLEET_AGENT_ID)
    if (!scope) return
    const progress = workflowProgress(agent.session.ownEvents(), turn, scope)
    if (!progress) return
    const tracker = await readContext(scope, signal)
    if (tracker.exit_code !== 0) return
    const context = object(tracker.output)
    if (!matchesAssignment(context.assignment, scope, 'version')
      || typeof context.stage !== 'string'
      || context.status !== 'InProgress' || context.waiting_reason != null) return
    const workflow = await execute([workflowProgram, '--json', 'step', `--task=${scope.workflow}`], workflowEnv, undefined, signal)
    if (workflow.exit_code !== 0) return
    const current = object(workflow.output)
    if (current.interaction_protocol !== 'configured-cli-v1' || current.task !== scope.workflow
      || current.assignment_ref !== scope.tracker.assignment_id || current.business_task_ref !== scope.tracker.task_id
      || current.concrete_agent_ref !== scope.tracker.agent_id || current.status !== 'active'
      || current.complete !== false || current.version !== progress.version || current.phase_code !== progress.phase) return
    signal.throwIfAborted()
    agent.steer(createUserMessage({
      source: { kind: 'fleet-workflow-continuation', assignmentId: scope.tracker.assignment_id, version: progress.version },
      content: [{ type: 'text', text: 'Workflow accepted the previous phase and the assigned work remains active. Read and execute the current phase in this same run. If a valid blocker prevents further work, report it using the current Workflow and Tracker procedure.' }],
    }))
  })

  ctx.tools.register(defineTool({
    name: 'project_creation',
    description: 'Read and prepare the original Project Creation card for this Fleet turn. The tool selects the admitted task automatically. Use read, draft_schema, save_draft, preview, review, material and download. Tracker enforces the current profession, mode and owner permissions. Approval, resource creation and final acceptance belong to the human owner.',
    parameters: {
      action: { type: 'string', required: true, enum: ['read', 'draft_schema', 'save_draft', 'preview', 'review', 'material', 'download'] },
      document: { type: 'string', description: 'Complete JSON command from the current draft schema or review contract, with its original expected revision.' },
      operation_id: { type: 'string', description: 'Original material operation UUID for material or download.' },
      file_name: { type: 'string', description: 'Original file name for material or download.' },
      content: { type: 'string', description: 'Complete UTF-8 material content for upload. Reuse the same bytes and operation ID on retry.' },
      sha256: { type: 'string', description: 'Exact SHA-256 from the material source receipt for download.' },
    },
    output,
    timeoutMs: 30000,
    async execute(args, exec) {
      const scope = creationScopeFor(exec.agent, FLEET_AGENT_ID)
      if (scope === undefined) throw new Error('No Fleet Project Creation card for this run')
      const command = [trackerProgram, 'project', 'creation', '--task', scope.task_id]
      if (args.action === 'read' || args.action === 'preview' || args.action === 'draft_schema') {
        return execute([...command, args.action === 'draft_schema' ? 'draft-schema' : args.action], trackerEnv, undefined, exec.signal)
      }
      if (args.action === 'save_draft' || args.action === 'review') {
        if (typeof args.document !== 'string') throw new Error('Use the complete JSON command from the current Tracker schema')
        object(args.document)
        return withArtifactFile('command.json', async file => {
          await writeFile(file, args.document!, 'utf8')
          return execute([...command, args.action === 'save_draft' ? 'save-draft' : 'review', '--input', file], trackerEnv, undefined, exec.signal)
        })
      }
      const operation = args.operation_id
      const name = args.file_name
      if (!operation || !uuidPattern.test(operation) || operation === '00000000-0000-0000-0000-000000000000'
        || !name || name === '.' || name === '..' || /[\\/\p{Cc}]/u.test(name)) {
        throw new Error('Use the original material operation ID and a file name without path separators')
      }
      if (args.action === 'material') {
        if (typeof args.content !== 'string') throw new Error('Material content is required')
        return withArtifactFile(name, async file => {
          await writeFile(file, args.content!, 'utf8')
          return execute([...command, 'material', '--file', file, '--operation-id', operation], trackerEnv, undefined, exec.signal)
        })
      }
      if (args.action !== 'download' || !args.sha256 || !sha256Pattern.test(args.sha256)) {
        throw new Error('Use the exact original material SHA-256')
      }
      const directory = await mkdtemp('/workspace/.pdlc-creation-material-')
      const file = join(directory, name)
      let saved = false
      try {
        const result = await execute([...command, 'download', '--operation-id', operation, '--sha256', args.sha256, '--out', file], trackerEnv, undefined, exec.signal)
        if (result.exit_code !== 0) return result
        const receipt = object(result.output)
        const material = await stat(file)
        if (receipt.path !== file || receipt.sha256 !== args.sha256 || receipt.size_bytes !== material.size || !material.isFile()) {
          throw new Error('Tracker material download receipt does not match the saved file')
        }
        saved = true
        return result
      } finally {
        if (!saved) {
          await rm(file, { force: true })
          await rmdir(directory)
        }
      }
    },
  }), { when: ({ agent }: ToolActivationContext) => creationScopeFor(agent, FLEET_AGENT_ID) !== undefined })

  async function readActiveDeliverySource(scope: FleetTaskScope, context: Record<string, unknown>, signal: AbortSignal) {
    const response = await execute([trackerProgram, 'sdlc', 'source', '--task', scope.tracker.task_id], trackerEnv, undefined, signal)
    if (response.exit_code !== 0) return { failure: response } as const
    const source = object(response.output)
    const binding = source.binding
    const receipt = isObject(source.current) ? source.current.receipt : undefined
    if (source.state !== 'bound' || !isObject(binding) || binding.task_id !== scope.tracker.task_id
      || binding.root_task_id !== scope.tracker.task_id || binding.project_id !== scope.tracker.project_id
      || binding.tracker_instance_id !== scope.tracker.tracker_instance_id || !isObject(receipt)
      || !matchesAssignment(receipt.assignment, scope, 'fencing_token')
      || !isObject(receipt.task) || receipt.task.task_id !== scope.tracker.task_id || receipt.task.stage !== context.stage
      || receipt.task.status !== 'InProgress' || receipt.task.previous_result_id !== context.previous_result_id) {
      throw new Error('Tracker source differs from the active delivery assignment')
    }
    return { binding, task: receipt.task } as const
  }

  if (forgeToken) ctx.tools.register(defineTool({
    name: 'forge_source',
    description: 'Read the repository and base branch bound to the current Analysis or Architecture assignment. For another authorized source of the same project, select source_revision from task_tracker read_decomposition.repository_sources. Read context for the selected verified Forge instance and current base commit. Tree and blob accept that exact commit or a confirmed ancestor of that base branch, including a previously approved baseline. The source record confirms the Forge instance, exact commit, base commit and merge base. Use profiles to read the selected published workspace profile, verified development_workspace_id and admitted CI image refs (ci_images). A repository-owned source workspace has no provisioned application runtime; its candidate supplies CI recipes. Use environments to read the assigned CI configuration’s available deployment targets. Parent verification can read confirmed child deployments; specify deployment_task_id from that context.',
    parameters: {
      action: { type: 'string', required: true, enum: ['context', 'tree', 'blob', 'profiles', 'environments'] },
      commit: { type: 'string', description: 'Exact current base commit or historical commit reachable from the bound base branch.' },
      source_revision: { type: 'integer', description: 'Optional current Tracker repository_sources revision for context/tree/blob in Analysis or Architecture. Use the same revision for the source read. Omit for the assigned source.' },
      deployment_task_id: { type: 'string', description: 'For parent verification, the child task UUID from the confirmed deployment context.' },
      path: { type: 'string', description: 'Relative repository path, required for blob and optional for tree.' },
      offset: { type: 'integer', description: 'Zero-based tree item offset.' },
    },
    output,
    timeoutMs: 120000,
    async execute(args, exec) {
      const scope = requireScope(exec)
      const context = await readContext(scope, exec.signal)
      if (context.exit_code !== 0) return context
      const current = currentContext(context.output, scope)
      const cli = (arguments_: string[]) => execute(['/usr/local/bin/cicd-cli', '--output', 'json', 'repository', ...arguments_],
        { CICD_API_TOKEN: forgeToken }, undefined, exec.signal)
      if (current.stage === 'Verification' || current.stage === 'EpicVerification') {
        if (args.source_revision !== undefined) throw new Error('Parent verification reads confirmed child deployments')
        const verification = current.deployment_verification
        if (scope.tracker.forge_session_id || current.status !== 'InProgress' || !isObject(verification)
          || !Array.isArray(verification.deployments) || !verification.deployments.length) {
          throw new Error('Source reads require an active parent verification with confirmed deployments')
        }
        if (args.action === 'context') return { exit_code: 0, output: JSON.stringify({ deployments: verification.deployments }) }
        const selected = verification.deployments.filter(deployment => isObject(deployment) && deployment.task_id === args.deployment_task_id)
        const deployment = selected[0]
        if (selected.length !== 1 || !isObject(deployment) || typeof deployment.task_id !== 'string' || !uuidPattern.test(deployment.task_id)
          || typeof deployment.operation_id !== 'string' || !uuidPattern.test(deployment.operation_id)
          || typeof deployment.repository_name !== 'string' || !/^[\w][\w.-]*\/[\w][\w.-]*$/.test(deployment.repository_name)
          || typeof deployment.source_commit !== 'string' || !/^[a-f0-9]{40}$/.test(deployment.source_commit) || args.commit !== deployment.source_commit) {
          throw new Error('Use the exact task and commit from a confirmed child deployment')
        }
        const result = await cli(sourceFileArguments(args, deployment.repository_name, deployment.source_commit))
        if (result.exit_code !== 0) return result
        return { exit_code: 0, output: JSON.stringify({ ...object(result.output), source: {
          task_id: deployment.task_id, operation_id: deployment.operation_id, repository: deployment.repository_name,
          commit: deployment.source_commit,
        } }) }
      }
      requirePlanning(current)
      if (args.deployment_task_id !== undefined) throw new Error('Deployment task selection requires parent verification')
      if (args.source_revision !== undefined && (!Number.isSafeInteger(args.source_revision) || args.source_revision < 1
        || !['context', 'tree', 'blob'].includes(args.action))) throw new Error('Use a current source revision for context, tree or blob')
      const source = await execute([trackerProgram, 'sdlc', 'source', '--task', scope.tracker.task_id], trackerEnv, undefined, exec.signal)
      if (source.exit_code !== 0) return source
      const binding = object(source.output).binding
      if (!isObject(binding) || binding.task_id !== scope.tracker.task_id || binding.root_task_id !== scope.tracker.task_id
        || binding.project_id !== scope.tracker.project_id || binding.tracker_instance_id !== scope.tracker.tracker_instance_id
        || !isObject(binding.namespace) || typeof binding.repository_id !== 'string' || !uuidPattern.test(binding.repository_id)
        || typeof binding.forge_instance_id !== 'string' || !uuidPattern.test(binding.forge_instance_id)
        || typeof binding.base_ref !== 'string' || !binding.base_ref.startsWith('refs/heads/')) {
        throw new Error('Tracker returned no verified repository for this assignment')
      }
      let repositoryId = binding.repository_id
      let baseRef = binding.base_ref
      if (args.source_revision !== undefined && args.source_revision !== binding.source_revision) {
        const plan = await execute([trackerProgram, 'decomposition', 'read', '--task', scope.tracker.task_id], trackerEnv, undefined, exec.signal)
        if (plan.exit_code !== 0) return plan
        const policies = object(plan.output).repository_sources
        if (!Array.isArray(policies)) throw new Error('Tracker returned no current repository sources')
        const matches = policies.filter(policy => isObject(policy) && policy.source_revision === args.source_revision)
        const policy = matches[0]
        if (matches.length !== 1 || !isObject(policy) || policy.project_id !== scope.tracker.project_id
          || policy.tracker_instance_id !== scope.tracker.tracker_instance_id || !isObject(policy.source) || !isObject(policy.verification)) {
          throw new Error('Select a current repository source from the assigned project')
        }
        const spec = policy.source
        const verified = policy.verification
        if (typeof spec.repository_id !== 'string' || !uuidPattern.test(spec.repository_id)
          || spec.repository_id !== verified.repository_id || spec.forge_instance_id !== binding.forge_instance_id
          || verified.forge_instance_id !== spec.forge_instance_id || typeof spec.base_ref !== 'string'
          || !spec.base_ref.startsWith('refs/heads/') || spec.base_ref !== verified.base_ref || !isObject(verified.namespace)
          || verified.namespace.namespace_id !== binding.namespace.namespace_id
          || verified.namespace.registry_instance_id !== binding.namespace.registry_instance_id) {
          throw new Error('Repository source differs from the verified project namespace or policy')
        }
        repositoryId = spec.repository_id
        baseRef = spec.base_ref
      }
      const repository = await cli(['get', '--id', repositoryId])
      if (repository.exit_code !== 0) return repository
      const repo = object(repository.output)
      if (repo.id !== repositoryId || repo.forge_instance_id !== binding.forge_instance_id || !isObject(repo.namespace)
        || repo.namespace.namespace_id !== binding.namespace.namespace_id
        || repo.namespace.registry_instance_id !== binding.namespace.registry_instance_id
        || typeof repo.public_name !== 'string' || !/^[\w][\w.-]*\/[\w][\w.-]*$/.test(repo.public_name)) {
        throw new Error('Forge repository differs from the Tracker source binding')
      }
      if (args.action === 'profiles' || args.action === 'environments') {
        const workspaceCli = (options: string[]) => execute(['/usr/local/bin/cicd-cli', '--output', 'json', ...options],
          { CICD_API_TOKEN: forgeToken }, undefined, exec.signal)
        const found = await readAssignedForgeWorkspace(binding, scope, workspaceCli)
        if ('failure' in found) return found.failure
        const selected = await readAssignedForgeProfile(found.card, found.repository, workspaceCli)
        if ('failure' in selected) return selected.failure
        if (args.action === 'environments') {
          const project = found.card.project_id
          if (typeof project !== 'string' || !uuidPattern.test(project)) throw new Error('Forge returned no workspace project')
          return workspaceCli(['environment', 'list', '--project', project])
        }
        const ciImages = found.details.ci_images
        if (!Array.isArray(ciImages) || !ciImages.every(image => typeof image === 'string')) {
          throw new Error('Forge returned no admitted CI image list')
        }
        return { exit_code: 0, output: JSON.stringify({ ...selected.profile, development_workspace_id: found.card.id,
          forge_instance_id: repo.forge_instance_id, ci_images: ciImages }) }
      }
      const head = await cli(['commits', '--repo', repo.public_name, '--branch', baseRef.slice('refs/heads/'.length), '--limit', '1'])
      if (head.exit_code !== 0) return head
      const commits = object(head.output).items
      const commit = Array.isArray(commits) && commits[0]?.sha
      if (typeof commit !== 'string' || !/^[a-f0-9]{40}$/.test(commit)) throw new Error('Forge base branch has no readable commit')
      if (args.action === 'context') return { exit_code: 0, output: JSON.stringify({
        repository_id: repo.id, forge_instance_id: repo.forge_instance_id, repository: repo.public_name, ref: baseRef, commit,
        ...(args.source_revision === undefined ? {} : { source_revision: args.source_revision }),
      }) }
      const requestedCommit = args.commit
      if (typeof requestedCommit !== 'string' || !/^[a-f0-9]{40}$/.test(requestedCommit)) {
        throw new Error('Forge source requires an exact commit; read context')
      }
      if (requestedCommit !== commit) {
        const comparison = await cli(['compare', '--repo', repo.public_name, '--from', requestedCommit, '--to', commit])
        if (comparison.exit_code !== 0) return comparison
        const observed = object(comparison.output)
        if (observed.head !== commit || observed.merge_base !== requestedCommit) {
          throw new Error('Requested commit is not a confirmed ancestor of the bound Forge base branch')
        }
      }
      const path = args.path ?? ''
      if ((args.action === 'blob' && !path) || (path && path.split('/').some(part => !part || part === '.' || part === '..'))
        || path.length > 1024 || /[\\\p{Cc}]/u.test(path)) throw new Error('Invalid repository path')
      const command = [args.action, '--repo', repo.public_name, '--git-ref', requestedCommit]
      if (path) command.push('--path', path)
      if (args.action === 'tree') command.push('--limit', '20', '--offset', String(args.offset ?? 0))
      const result = await cli(command)
      if (result.exit_code !== 0) return result
      return { exit_code: 0, output: JSON.stringify({ ...object(result.output), source: {
        repository_id: repo.id, forge_instance_id: repo.forge_instance_id, ref: baseRef, commit: requestedCommit, base_commit: commit,
        merge_base: requestedCommit, ...(args.source_revision === undefined ? {} : { source_revision: args.source_revision }),
      } }) }
    },
  }), { when: withoutCheckout })

  if (wikiToken) ctx.tools.register(defineTool({
    name: 'wiki_project',
    description: 'List Wiki spaces linked to the active Analysis or Architecture project, or search a linked space for published project material.',
    parameters: {
      query: { type: 'string', description: 'Omit to list linked spaces. Use a short search query to search the selected space.' },
      space: { type: 'string', description: 'Exact space key from the linked space list.' },
      offset: { type: 'integer', description: 'Zero-based search result offset.' },
    },
    output,
    timeoutMs: 120000,
    async execute(args, exec) {
      const scope = requireScope(exec)
      const context = await readContext(scope, exec.signal)
      if (context.exit_code !== 0) return context
      requirePlanning(currentContext(context.output, scope))
      const cli = (arguments_: string[]) => execute(['/usr/local/bin/wiki', '--output', 'json', ...arguments_],
        { WIKI_TOKEN: wikiToken }, undefined, exec.signal)
      const available = await cli(['space', 'list'])
      if (available.exit_code !== 0) return available
      const spaces = object(available.output).spaces
      if (!Array.isArray(spaces) || spaces.length > 32) throw new Error('Wiki space list is unavailable or too large')
      const linked: { key: string; name: unknown }[] = []
      for (const space of spaces) {
        if (!isObject(space) || typeof space.key !== 'string' || !/^[\w.-]{1,128}$/.test(space.key)) {
          throw new Error('Wiki returned an invalid space')
        }
        for (let offset = 0; ; offset += 50) {
          const response = await cli(['space', 'project-contexts', space.key, '--limit', '50', '--offset', String(offset)])
          if (response.exit_code !== 0) return response
          const page = object(response.output)
          if (!Array.isArray(page.projects) || typeof page.has_more !== 'boolean') throw new Error('Wiki returned invalid project links')
          if (page.projects.some(entry => isObject(entry?.lifecycle?.project)
            && entry.lifecycle.project.project_id === scope.tracker.project_id && entry.lifecycle.archived === false)) {
            linked.push({ key: space.key, name: space.name })
            break
          }
          if (!page.has_more) break
        }
      }
      if (args.query === undefined) return { exit_code: 0, output: JSON.stringify({ project_id: scope.tracker.project_id, spaces: linked }) }
      if (!args.query.trim() || args.query.length > 200 || /\p{Cc}/u.test(args.query)
        || !args.space || !linked.some(space => space.key === args.space)) throw new Error('Search requires a query and a linked Wiki space')
      return cli(['search', 'query', '--space', args.space, '--limit', '20', '--offset', String(args.offset ?? 0), '--', args.query])
    },
  }), { when: withoutCheckout })

  if (forgeToken) {
    ctx.tools.register(defineTool({
      name: 'forge_workspace',
      description: 'Use Forge and authenticated Git for the current Developer assignment. workspace and profiles confirm the assigned Forge instance, and workspace includes admitted ci_images. environments lists delivery targets for that exact repository configuration. pull_requests reads linked PRs and exact candidate head; create_pr reuses an existing open candidate PR or creates one. Use the shell to edit and commit local files.',
      parameters: {
        action: { type: 'string', required: true, enum: forgeActions,
          description: 'Use wait for a queued or running prepare/check with its original operation UUID. Each wait lasts up to 90 seconds; if the CLI reports the operation is still unconfirmed, call wait again with the same UUID. After a publish check succeeds, use publication to read the immutable image artifact for the Workflow report.' },
        operation_id: { type: 'string', description: 'Original Forge operation UUID for prepare, check, operation, wait, or publication. For a failed prepare or check, operation includes the latest job attempt diagnostic and available job logs.' },
        job_id: { type: 'string', description: 'Select a failed job from operation.diagnostics.failed_jobs.' },
        before: { type: 'integer', description: 'Read an earlier log page of the failed job before this sequence.' },
        expected_version: { type: 'integer', description: 'Expected workspace version for prepare or check.' },
        commit: { type: 'string', description: 'Full candidate SHA for push, prepare, or check.' },
        recipe: { type: 'string', description: 'Published Forge recipe for check.' },
        title: { type: 'string', description: 'Title for create_pr.' },
        description: { type: 'string', description: 'Pull request description for create_pr.' },
      },
      output,
      timeoutMs: 120000,
      async execute(args, exec) {
        const scope = requireScope(exec)
        if (!scope.tracker.forge_session_id) throw new Error('No Forge session for the current Developer assignment')
        const current = await readContext(scope, exec.signal)
        if (current.exit_code !== 0) return current
        return executeForgeWorkspace(args, scope, currentContext(current.output, scope), forgeToken, exec.signal, execute)
      },
    }), { when: ({ agent }) => scopeFor(agent, FLEET_AGENT_ID)?.tracker.forge_session_id !== undefined })
    ctx.tools.register(defineTool({
      name: 'forge_review',
      description: 'Read task-linked source and CI evidence for Reviewer or Tester. Only Reviewer can publish Forge review comments.',
      parameters: {
        action: { type: 'string', required: true, enum: reviewActions,
          description: 'Tester uses candidate first to read the accepted Reviewer and Developer results.' },
        repository_id: { type: 'string', description: 'Forge repository UUID returned by pull_requests.' },
        number: { type: 'integer', description: 'Pull request number returned by pull_requests.' },
        base_sha: { type: 'string', description: 'Exact base SHA from context. Supply both base_sha and head_sha for patch, checks, pipeline, artifacts, tree, blob, and comment.' },
        head_sha: { type: 'string', description: 'Exact head SHA from context. Supply it with base_sha for revision-bound actions.' },
        commit: { type: 'string', description: 'Exact commit from context for tree or blob.' },
        path: { type: 'string', description: 'Exact repository path, required for blob and optional for tree or patch.' },
        offset: { type: 'integer', description: 'Next byte offset for patch, or item offset for checks, comments, or tree.' },
        document: { type: 'string', description: 'Forge comment JSON with original operation_id, base_sha, head_sha, body, severity, and anchor.' },
        operation_id: { type: 'string', description: 'Original Forge operation UUID to read a saved comment.' },
        pipeline_id: { type: 'string', description: 'Pipeline UUID from checks for the same commit and page offset.' },
        job_id: { type: 'string', description: 'Job UUID returned by pipeline for artifact evidence.' },
      },
      output,
      timeoutMs: 120000,
      async execute(args, exec) {
        const scope = requireScope(exec)
        const current = await readContext(scope, exec.signal)
        if (current.exit_code !== 0) return current
        const cli = (options: string[], input?: string) => execute(
          ['/usr/local/bin/cicd-cli', '--output', 'json', ...options], { CICD_API_TOKEN: forgeToken }, input, exec.signal)
        const context = currentContext(current.output, scope)
        const readSource = () => readActiveDeliverySource(scope, context, exec.signal)
        if (context.stage === 'Testing' && context.status === 'InProgress' && !scope.tracker.forge_session_id) {
          const input = await reviewedCandidate(scope, context.previous_result_id, exec.signal)
          if ('failure' in input) return input.failure
          return executeForgeReview(args, scope, context, readSource, cli, redact, input)
        }
        return executeForgeReview(args, scope, context, readSource, cli, redact)
      },
    }), { when: withoutCheckout })
    if (wikiToken) ctx.tools.register(defineTool({
      name: 'forge_delivery',
      description: 'Read the accepted candidate, published Wiki document (plan returns body_markdown and current_revision), and instructions from the tested repository (source_tree/source_blob). Verify these before merge and delivery; runtime_get reads an HTTP path on the deployed stand using the original successful Forge operation. It returns HTTP status, complete body byte count and SHA-256, and an explicitly marked body preview. Deploy returns the original operation when the accepted publication is already running or deployed; always use the operation UUID returned by Forge.',
      parameters: {
        action: { type: 'string', required: true, enum: deliveryActions },
        environment_id: { type: 'string', description: 'Registered stand component UUID for configure_environment.' },
        document: { type: 'string', description: 'Kubernetes target JSON from the tested repository instructions; use the exact stand_binding cluster, namespace and release.' },
        operation_id: { type: 'string', description: 'Original Forge operation UUID for deploy, operation, reconcile, or runtime_get.' },
        expected_version: { type: 'integer', description: 'Expected workspace version returned by workspace.' },
        recipe: { type: 'string', description: 'Published Forge delivery recipe from the workspace profile and Wiki plan.' },
        path: { type: 'string', description: 'Relative accepted repository path for source_tree/source_blob; absolute request path for runtime_get.' },
        offset: { type: 'integer', description: 'Zero-based source tree item offset.' },
      },
      output,
      timeoutMs: 120000,
      async execute(args, exec) {
        const scope = requireScope(exec)
        const signal = exec.signal
        const current = await readContext(scope, signal)
        if (current.exit_code !== 0) return current
        const context = currentContext(current.output, scope)
        if (context.stage !== 'Deployment' || context.status !== 'InProgress' || scope.tracker.forge_session_id) {
          throw new Error('Forge delivery requires the current DevOps assignment')
        }
        const tested = await readResult(scope, context.previous_result_id, signal)
        if (tested.exit_code !== 0) return tested
        const tester = object(tested.output)
        if (!isObject(tester.output) || tester.output.role !== 'tester'
          || tester.previous_stage !== 'Testing' || tester.next_stage !== 'Deployment' || !Number.isSafeInteger(tester.cycle)) {
          throw new Error('Tracker returned no accepted Tester result for this DevOps assignment')
        }
        const candidate = await reviewedCandidate(scope, tester.previous_result_id, signal)
        if ('failure' in candidate) return candidate.failure
        if (candidate.reviewer.cycle !== tester.cycle) throw new Error('Accepted Tester and Reviewer results differ in cycle')
        const source = await readActiveDeliverySource(scope, context, signal)
        if ('failure' in source) return source.failure
        if (source.task.cycle !== tester.cycle || source.task.previous_result_id !== tester.result_id) {
          throw new Error('Tracker source differs from the active DevOps assignment')
        }
        const { binding } = source
        const forge = (options: string[], input?: string) => execute(
          ['/usr/local/bin/cicd-cli', '--output', 'json', ...options], { CICD_API_TOKEN: forgeToken }, input, signal)
        const readPlan = () => {
          const namespace = binding.namespace
          if (!isObject(namespace) || typeof namespace.namespace_id !== 'string'
            || !uuidPattern.test(namespace.namespace_id)) throw new Error('Wiki delivery namespace is missing')
          return execute(['/usr/local/bin/wiki', 'doc', 'get', `devops-delivery-${scope.tracker.project_id.replaceAll('-', '')}`],
            { WIKI_TOKEN: wikiToken, WIKI_DELIVERY_TASK: scope.tracker.task_id, WIKI_DELIVERY_NAMESPACE: namespace.namespace_id }, undefined, signal)
        }
        return executeForgeDelivery(args, scope, binding, { tester, ...candidate }, forge, readPlan, signal)
      },
    }), { when: withoutCheckout })
  }

  async function uploadArtifact(scope: FleetTaskScope, fileName: string | undefined, content: string | undefined, signal: AbortSignal) {
    if (!fileName || Buffer.byteLength(fileName) > 255 || fileName !== fileName.trim()
      || /[/\\\p{Cc}]|^\.|\.$|^_+$/u.test(fileName)) {
      throw new Error('Use a plain artifact file name without a path, control characters, or padding')
    }
    if (!content?.trim() || Buffer.byteLength(content) > maxBytes) {
      throw new Error('Tracker artifact content must be nonempty and fit within 128 KiB')
    }
    const bytes = Buffer.from(content)
    const taskId = scope.tracker.task_id
    const current = await readContext(scope, signal)
    if (current.exit_code !== 0) return current
    const context = currentContext(current.output, scope)
    if (context.stage === 'Draft') throw new Error('Tracker delivery artifacts require a technical assignment')

    return withArtifactFile(fileName, async file => {
      await writeFile(file, bytes, { flag: 'wx', mode: 0o600 })
      signal.throwIfAborted()
      const saved = await execute([trackerProgram, 'attachment', 'upload', '--issue', taskId, '--file', file],
        trackerEnv, undefined, signal)
      if (saved.exit_code === 0) verifyArtifactReceipt(saved.output, scope, fileName, bytes)
      return saved
    })
  }

  async function readResult(scope: FleetTaskScope, result: unknown, signal: AbortSignal) {
    if (typeof result !== 'string' || !uuidPattern.test(result)) throw new Error('No accepted predecessor result for this assignment')
    const saved = await execute([trackerProgram, 'sdlc', 'result', 'read', '--task', scope.tracker.task_id, '--result', result],
      trackerEnv, undefined, signal)
    if (saved.exit_code === 0) {
      const readback = object(saved.output)
      if (readback.task_id !== scope.tracker.task_id || readback.result_id !== result) {
        throw new Error('Tracker predecessor receipt does not match the assigned task')
      }
    }
    return saved
  }

  async function previousResult(scope: FleetTaskScope, signal: AbortSignal) {
    const current = await readContext(scope, signal)
    if (current.exit_code !== 0) return current
    return readResult(scope, currentContext(current.output, scope).previous_result_id, signal)
  }

  async function readCompletion(scope: FleetTaskScope, operationKey: string | undefined, signal: AbortSignal) {
    const task = ['--task', scope.tracker.task_id]
    const args = operationKey === undefined ? ['read', ...task] : ['operation', ...task, `--key=${operationKey}`]
    const saved = await execute([trackerProgram, 'sdlc', 'pm', 'completion', ...args], trackerEnv, undefined, signal)
    if (saved.exit_code !== 0) return saved
    const response = object(saved.output)
    const receipt = operationKey === undefined ? response.current : response.result
    if (receipt === null && operationKey === undefined) return saved
    const receiptFence = isObject(receipt) && receipt.fence
    if (!isObject(receipt) || receipt.interaction_protocol !== 'configured-cli-v1'
      || receipt.task_id !== scope.tracker.task_id || receipt.root_task_id !== scope.tracker.task_id
      || receipt.project_id !== scope.tracker.project_id || receipt.tracker_instance_id !== scope.tracker.tracker_instance_id
      || !isObject(receiptFence) || Object.entries(fence(scope)).some(([key, value]) => receiptFence[key] !== value)
      || (operationKey !== undefined && (response.idempotency_key !== operationKey || receipt.idempotency_key !== operationKey))) {
      throw new Error('Tracker PM completion does not match the assigned execution')
    }
    return saved
  }

  async function reviewedCandidate(scope: FleetTaskScope, reviewerId: unknown, signal: AbortSignal) {
    const review = await readResult(scope, reviewerId, signal)
    if (review.exit_code !== 0) return { failure: review }
    const reviewer = object(review.output)
    const reviewerOutput = reviewer.output
    if (!isObject(reviewerOutput) || reviewerOutput.role !== 'reviewer'
      || reviewer.previous_stage !== 'Review' || reviewer.next_stage !== 'Testing'
      || !Number.isSafeInteger(reviewer.cycle)) throw new Error('Tracker returned no accepted review for this assignment')
    const development = await readResult(scope, reviewer.previous_result_id, signal)
    if (development.exit_code !== 0) return { failure: development }
    const developer = object(development.output)
    const developerOutput = developer.output
    if (!isObject(developerOutput) || developerOutput.role !== 'developer'
      || (developer.previous_stage !== 'Development' && developer.previous_stage !== 'Rework')
      || developer.next_stage !== 'Review' || developer.cycle !== reviewer.cycle
      || !Array.isArray(developerOutput.pull_requests) || !developerOutput.pull_requests.length) {
      throw new Error('Tracker returned no accepted Developer candidate for this review cycle')
    }
    return { reviewer, developer, pulls: developerOutput.pull_requests as readonly unknown[] }
  }

  async function readArtifact(scope: FleetTaskScope, reference: string | undefined, sha256: string | undefined, signal: AbortSignal) {
    const id = reference?.match(attachmentReference)?.[1]
    if (!id || !sha256 || !sha256Pattern.test(sha256)) throw new Error('Use the exact Tracker attachment reference and SHA-256')
    const taskId = scope.tracker.task_id
    const current = await readContext(scope, signal)
    if (current.exit_code !== 0) return current
    const context = currentContext(current.output, scope)
    const download = (extra: string[], expectedSize?: number) => withArtifactFile('attachment', async file => {
      const downloaded = await execute([trackerProgram, 'attachment', 'download', id, ...extra, '--out', file],
        trackerEnv, undefined, signal)
      if (downloaded.exit_code !== 0) return downloaded
      const size = (await stat(file)).size
      if (!positiveInteger(size) || size > maxBytes || (expectedSize !== undefined && size !== expectedSize)) {
        throw new Error('Tracker attachment size differs from its receipt or exceeds 128 KiB')
      }
      const bytes = await readFile(file, { signal })
      const actualSha256 = createHash('sha256').update(bytes).digest('hex')
      if (actualSha256 !== sha256) throw new Error('Tracker attachment checksum differs from its receipt')
      const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
      return { exit_code: 0, output: JSON.stringify({
        receipt: { reference, sha256: actualSha256 }, size_bytes: size, content: redact(text),
      }) }
    })
    const parent = context.parent_decomposition
    const parentAnalysis = isObject(parent) ? parent.analysis_artifact : undefined
    if (isObject(parentAnalysis) && parentAnalysis.reference === reference) {
      if (parentAnalysis.sha256 !== sha256) throw new Error('Tracker parent analysis receipt does not match the requested artifact')
      return download(['--source-task', taskId])
    }
    let offset = 0
    let total: number
    do {
      const listed = await execute([trackerProgram, 'attachment', 'list', '--issue', taskId, '--limit', '50', '--offset', String(offset)],
        trackerEnv, undefined, signal)
      if (listed.exit_code !== 0) return listed
      const page = object(listed.output)
      if (!Array.isArray(page.attachments) || typeof page.total !== 'number' || !Number.isSafeInteger(page.total) || page.total < 0) {
        throw new Error('Tracker attachment listing is invalid')
      }
      const attachments: unknown[] = page.attachments
      const attachment = attachments.find((item): item is Record<string, unknown> => isObject(item) && item.id === id)
      if (attachment !== undefined) {
        const seal: unknown = attachment.artifact
        if (attachment.issue_id !== taskId || !isObject(seal) || !isObject(seal.receipt)
          || seal.receipt.reference !== reference || seal.receipt.sha256 !== sha256) {
          throw new Error('Tracker attachment receipt does not match the assigned task and requested artifact')
        }
        const { size_bytes: size, content_type: contentType } = attachment
        if (!positiveInteger(size) || size > maxBytes || typeof contentType !== 'string'
          || !(contentType.startsWith('text/') || contentType === 'application/json')) {
          throw new Error('Read a UTF-8 Tracker attachment of up to 128 KiB')
        }
        return download([], size)
      }
      total = page.total
      if (!attachments.length) break
      offset += attachments.length
    } while (offset < total)
    throw new Error('Tracker attachment is unavailable in this assignment')
  }

  async function saveDecomposition(scope: FleetTaskScope, document: string | undefined, signal: AbortSignal) {
    if (typeof document !== 'string') throw new Error('Use a decomposition JSON command with its original operation key and expected revision')
    const body = object(document)
    const current = await readContext(scope, signal)
    if (current.exit_code !== 0) return current
    if (currentContext(current.output, scope).stage !== 'Architecture') {
      throw new Error('Saving decomposition requires the current Architecture assignment')
    }
    body.fence = fence(scope)
    return execute([trackerProgram, 'decomposition', 'save', '--task', scope.tracker.task_id, '--from-file', '-'],
      trackerEnv, JSON.stringify(body), signal)
  }

  ctx.tools.register(defineTool({
    name: 'task_tracker',
    description: 'Read or update the Tracker task assigned to this run. Tracker checks assignment and owner permissions. In context, requirement_revision and previous_result_id identify the current task only; a first PM Draft can have no previous result. parent_decomposition.source identifies the confirmed requirements and accepted analysis of parent_task_id, with its own independent revision numbers. When referencing parent requirements, cite parent_task_key and the parent source revision together. Confirmation reads only consent whose ID equals current_confirmation_id in the current Tracker context. Null means the new assignment still requires owner consent.',
    parameters: {
      action: { type: 'string', required: true,
      enum: [...reads.keys(), ...writes.keys(), 'project_experience', 'confirmation', 'read_completion', 'completion_operation',
          'upload_artifact', 'previous_result', 'read_artifact',
          'read_decomposition', 'save_decomposition', 'decomposition_operation', 'decomposition_revision'] },
      query: { type: 'string', description: 'Focused query for project_experience in the current assignment.' },
      document: { type: 'string', description: 'JSON request body for writes other than start. For start omit document: the tool builds the key and fence from the current execution. Use complete for PM. For propose_result supply result and status after Workflow terminal PASS; the tool reads the actual terminal receipt and derives the current delivery-result key.' },
      question_id: { type: 'string', description: 'Open clarification UUID from the current questions read for cancel_question; document contains expected_question_version and idempotency_key.' },
      revision: { type: 'integer', description: 'Exact requirements or decomposition revision to read.' },
      operation_key: { type: 'string', description: 'Original key for completion_operation (PM completion or canonical delivery-result:<assignment UUID>) or decomposition_operation. Use read_completion only for PM.' },
      artifact_reference: { type: 'string', description: 'Tracker attachment reference from the accepted result, upload receipt, or exact context.parent_decomposition.analysis_artifact.' },
      artifact_sha256: { type: 'string', description: 'SHA-256 from the same Tracker attachment receipt. read_artifact returns receipt (verified reference and computed SHA-256), size_bytes, and content. Use that returned receipt as readback evidence in the Workflow report.' },
      file_name: { type: 'string', description: 'File name for upload_artifact, such as analysis.md.' },
      content: { type: 'string', description: 'Complete text for upload_artifact. Use its saved artifact receipt in the technical result.' },
    },
    output,
    timeoutMs: 30000,
    async execute(args, exec) {
      const scope = requireScope(exec)
      if (args.action === 'upload_artifact') return uploadArtifact(scope, args.file_name, args.content, exec.signal)
      if (args.action === 'previous_result') return previousResult(scope, exec.signal)
      if (args.action === 'read_artifact') return readArtifact(scope, args.artifact_reference, args.artifact_sha256, exec.signal)
      if (args.action === 'save_decomposition') return saveDecomposition(scope, args.document, exec.signal)
      if (args.action === 'read_completion') return readCompletion(scope, undefined, exec.signal)
      if (args.action === 'completion_operation') {
        if (!args.operation_key?.trim()) throw new Error('Use the original completion or delivery result key')
        if (!args.operation_key.startsWith('delivery-result:')) return readCompletion(scope, args.operation_key, exec.signal)
        if (args.operation_key !== `delivery-result:${scope.tracker.assignment_id}`) {
          throw new Error('Delivery result key does not match the assigned execution')
        }
        const saved = await execute([trackerProgram, 'sdlc', 'result', 'operation', '--task', scope.tracker.task_id,
          `--key=${args.operation_key}`], trackerEnv, undefined, exec.signal)
        if (saved.exit_code !== 0) return saved
        const receipt = object(saved.output)
        const { task_id, assignment_id, execution_id, agent_id, machine_subject } = scope.tracker
        if (receipt.task_id !== task_id || receipt.assignment_id !== assignment_id || receipt.execution_id !== execution_id
          || receipt.agent_id !== agent_id || receipt.producer_subject !== machine_subject) {
          throw new Error('Tracker delivery proposal does not match the assigned execution')
        }
        return saved
      }
      const task = ['--task', scope.tracker.task_id]
      if (args.action === 'project_experience') {
        const endpoint = process.env.PDLC_AGENTMEMORY_URL
        if (!endpoint || !args.query?.trim()) throw new Error('Project experience requires the installed endpoint and a query')
        return execute([trackerProgram, 'sdlc', 'project-experience', ...task, `--query=${args.query}`],
          { ...trackerEnv, PDLC_AGENTMEMORY_URL: endpoint }, undefined, exec.signal)
      }
      if (args.action === 'read_decomposition') {
        return execute([trackerProgram, 'decomposition', 'read', ...task], trackerEnv, undefined, exec.signal)
      }
      if (args.action === 'decomposition_operation' && args.operation_key) {
        return execute([trackerProgram, 'decomposition', 'operation', ...task, `--key=${args.operation_key}`],
          trackerEnv, undefined, exec.signal)
      }
      if (args.action === 'decomposition_revision' && positiveInteger(args.revision)) {
        return execute([trackerProgram, 'decomposition', 'revision', ...task, '--revision', String(args.revision)],
          trackerEnv, undefined, exec.signal)
      }
      const read = reads.get(args.action)
      if (read) return execute([trackerProgram, 'sdlc', ...read, ...task], trackerEnv, undefined, exec.signal)
      if (args.action === 'confirmation') {
        if (!positiveInteger(args.revision)) throw new Error('Use requirement_revision from the current Tracker context')
        const current = await readContext(scope, exec.signal)
        if (current.exit_code !== 0) return current
        const context = currentContext(current.output, scope)
        if (context.requirement_revision !== args.revision || typeof context.current_confirmation_id !== 'string'
          || !uuidPattern.test(context.current_confirmation_id)) {
          throw new Error('No current owner confirmation for this revision. A restarted PM must review retained requirements and publish the next revision when the context is brainstorming, then wait for owner consent. Historical confirmations cannot complete this assignment.')
        }
        const confirmed = await execute([trackerProgram, 'sdlc', 'confirmation', 'read', ...task, '--revision', String(args.revision)],
          trackerEnv, undefined, exec.signal)
        if (confirmed.exit_code !== 0) return confirmed
        const receipt = object(confirmed.output)
        if (receipt.id !== context.current_confirmation_id || receipt.task_id !== scope.tracker.task_id
          || receipt.revision !== args.revision || receipt.content_hash !== context.content_hash
          || receipt.owner_subject !== context.owner_subject) {
          throw new Error('The saved confirmation does not match the current Tracker consent')
        }
        return confirmed
      }
      const write = writes.get(args.action)
      const body: Record<string, unknown> | undefined = args.action === 'start'
        ? { idempotency_key: `stage-start:${scope.tracker.execution_id}` }
        : typeof args.document === 'string' ? object(args.document) : undefined
      if (!write || !body) throw new Error('An exact Tracker write document is required')
      if (args.action === 'start' || args.action === 'propose_result') {
        const current = await readContext(scope, exec.signal)
        if (current.exit_code !== 0) return current
        const context = currentContext(current.output, scope)
        if (context.stage === 'Draft') {
          if (args.action === 'propose_result') throw new Error('A PM run must use complete')
          body.fence = { kind: 'pm', ...fence(scope) }
        } else {
          const currentLifecycle = await execute([trackerProgram, 'sdlc', 'lifecycle', ...task], trackerEnv, undefined, exec.signal)
          if (currentLifecycle.exit_code !== 0) return currentLifecycle
          const receipt = object(currentLifecycle.output).receipt
          if (!isObject(receipt)) throw new Error('Tracker returned no current delivery receipt')
          const { assignment, binding, lease } = receipt
          if (!isObject(assignment) || !matchesAssignment(assignment, scope, 'fencing_token')
            || assignment.task_id !== scope.tracker.task_id
            || !isObject(binding) || binding.machine_subject !== scope.tracker.machine_subject
            || !isObject(lease) || typeof assignment.lease_id !== 'string' || assignment.lease_id !== lease.lease_id
            || !positiveInteger(lease.version)) {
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
      if (args.action === 'propose_result') {
        const history = await execute([workflowProgram, '--json', 'history', `--task=${scope.workflow}`, '--n=1'],
          workflowEnv, undefined, exec.signal)
        if (history.exit_code !== 0) return history
        const execution = object(history.output)
        const last = Array.isArray(execution.records) && execution.records.length === 1 ? execution.records[0] : undefined
        const result = isObject(last) ? last.result : undefined
        const receipt = isObject(result) ? result.workflow_receipt : undefined
        if (execution.task !== scope.workflow || execution.assignment_ref !== scope.tracker.assignment_id
          || execution.business_task_ref !== scope.tracker.task_id || execution.concrete_agent_ref !== scope.tracker.agent_id
          || execution.status !== 'done' || typeof execution.execution_ref !== 'string' || !uuidPattern.test(execution.execution_ref)
          || !isObject(result) || result.complete !== true
          || result.execution_ref !== execution.execution_ref || !isObject(last) || !positiveInteger(last.history_id)
          || !isObject(receipt) || receipt.reference !== `workflow-configured-cli:${execution.execution_ref}:${last.history_id}`
          || typeof receipt.sha256 !== 'string' || !sha256Pattern.test(receipt.sha256)) {
          throw new Error('Complete the current Workflow and read its terminal PASS before submitting the technical result')
        }
        body.workflow_receipt = receipt
        body.idempotency_key = `delivery-result:${scope.tracker.assignment_id}`
      }
      if (args.action === 'complete') body.interaction_protocol = 'configured-cli-v1'
      const question = args.action === 'cancel_question' ? args.question_id : undefined
      if (args.action === 'cancel_question' && (!question || !uuidPattern.test(question))) {
        throw new Error('Use question_id from the current Tracker questions read')
      }
      const questionArgs = question ? ['--question-id', question] : []
      return execute([trackerProgram, 'sdlc', ...write, ...task, ...questionArgs, '--from-file', '-'],
        trackerEnv, JSON.stringify(body), exec.signal)
    },
  }), { when })

  ctx.tools.register(defineTool({
    name: 'project_workflow',
    description: 'Read the assigned phase with action=context, submit with action=report, or read the original operation with action=receipt. The report uses five sibling fields; this tool constructs the canonical CLI PhaseReport.',
    parameters: {
      action: { type: 'string', required: true, enum: ['context', 'report', 'receipt'] },
      report: {
        type: 'object',
        additionalProperties: false,
        description: 'Required only for action=report. All five fields are required. No source or result wrapper. Example: {"request":"Owner request","decisions":[],"assumptions":[],"unresolved":[],"artifacts":[{"name":"design","content":"Actual work"}]}.',
        properties: {
          request: { type: 'string', required: true, description: 'Original request and its relevant context.' },
          decisions: {
            type: 'array', required: true,
            description: 'Actual owner decisions, never the agent’s proposal.',
            items: {
              type: 'object', additionalProperties: false,
              properties: {
                subject: { type: 'string', required: true },
                value: { type: 'json', required: true },
              },
            },
          },
          assumptions: {
            type: 'array', required: true, items: { type: 'string' },
            description: 'Assumptions of the work, or an empty array. Sibling of artifacts.',
          },
          unresolved: {
            type: 'array', required: true,
            description: 'Unresolved questions or obstacles, or an empty array. Sibling of artifacts.',
            items: {
              type: 'object', additionalProperties: false,
              properties: {
                kind: { type: 'string', required: true, enum: ['question', 'obstacle'] },
                text: { type: 'string', required: true },
              },
            },
          },
          artifacts: {
            type: 'array', required: true,
            description: 'Actual complete work artifacts. Each item must be an object with name and content.',
            items: {
              type: 'object', additionalProperties: false,
              properties: {
                name: { type: 'string', required: true },
                content: {
                  required: true,
                  oneOf: [{ type: 'string' }, { type: 'object', additionalProperties: true }],
                  description: 'Artifact content is a string or JSON object. Put lists inside an object.',
                },
              },
            },
          },
        },
      },
      expected_version: { type: 'integer', description: 'Required for action=report. Use the version returned by the current Workflow phase.' },
      operation_key: { type: 'string', description: 'Required for action=report and action=receipt. Use the original key when reading a receipt.' },
      requirements_revision: { type: 'integer', description: 'Only for the final PM phase after exact owner confirmation. Omit on intermediate reports, including saving or reading requirements; put readback evidence in report.artifacts.' },
      requirements_sha256: { type: 'string', description: 'Only for the final PM phase after exact owner confirmation; omit on intermediate reports.' },
    },
    output,
    timeoutMs: 120000,
    async execute(args, exec) {
      const scope = requireScope(exec)
      const options = [`--task=${scope.workflow}`]
      if (args.action !== 'report') {
        if (args.report !== undefined || args.expected_version !== undefined
          || args.requirements_revision !== undefined || args.requirements_sha256 !== undefined) {
          throw new Error('Report fields require action=report')
        }
        if (args.action === 'receipt') {
          if (!args.operation_key) throw new Error('Receipt requires the original operation key')
          return execute([workflowProgram, '--json', 'history', ...options, `--operation-key=${args.operation_key}`],
            workflowEnv, undefined, exec.signal)
        }
        if (args.operation_key !== undefined) throw new Error('Read an operation key using action=receipt')
        return execute([workflowProgram, '--json', 'step', ...options], workflowEnv, undefined, exec.signal)
      }
      if (!args.report || !positiveInteger(args.expected_version) || !args.operation_key) {
        throw new Error('Workflow reports require the report, exact phase version and operation key')
      }
      options.push('--report', '-', `--operation-key=${args.operation_key}`, `--expected-version=${args.expected_version}`)
      if (args.requirements_revision !== undefined || args.requirements_sha256 !== undefined) {
        if (!positiveInteger(args.requirements_revision) || !sha256Pattern.test(args.requirements_sha256 ?? '')) {
          throw new Error('Owner confirmation requires the saved requirements revision and hash')
        }
        options.push(`--requirements-revision=${args.requirements_revision}`, `--requirements-sha256=${args.requirements_sha256}`)
      }
      const current = await readContext(scope, exec.signal)
      if (current.exit_code !== 0) return current
      currentContext(current.output, scope)
      const { request, decisions, artifacts, assumptions, unresolved } = args.report
      const report = { source: { request, decisions }, result: { artifacts, assumptions }, unresolved }
      return execute([workflowProgram, '--json', 'step', ...options], workflowEnv, JSON.stringify(report), exec.signal)
    },
  }), { when })
}
