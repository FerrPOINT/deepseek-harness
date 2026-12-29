import { createHash } from 'node:crypto'
import { forgeSessionMatchesSource, readAssignedForgeWorkspace, type CommandResult } from './forge-workspace.mjs'
import type { FleetTaskScope } from './task-scope.mjs'

type DeliveryAction = 'candidate' | 'plan' | 'workspace' | 'publication' | 'environments' | 'configure_environment' | 'merge' | 'deploy' | 'operation' | 'reconcile' | 'source_tree' | 'source_blob' | 'runtime_get'
export const deliveryActions: readonly DeliveryAction[] = [
  'candidate', 'plan', 'workspace', 'publication', 'environments', 'configure_environment', 'merge', 'deploy', 'operation', 'reconcile', 'source_tree', 'source_blob', 'runtime_get',
]
export type DeliveryArgs = {
  action: DeliveryAction
  operation_id?: string
  environment_id?: string
  document?: string
  expected_version?: number
  recipe?: string
  path?: string
  offset?: number
}

type Cli = (options: string[], input?: string) => Promise<CommandResult>
type Candidate = {
  tester: Record<string, unknown>
  reviewer: Record<string, unknown>
  developer: Record<string, unknown>
  pulls: readonly unknown[]
}

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
const sha = /^[a-f0-9]{40}$/
const operationKey = /^[\w.-]{1,128}$/

function record(value: unknown): Record<string, unknown> {
  if (!value || Array.isArray(value) || typeof value !== 'object') throw new Error('Expected a Forge or Tracker object')
  return value as Record<string, unknown>
}

function list(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) throw new Error('Forge or Tracker returned no list')
  return value.map(record)
}

function field(value: unknown, pattern: RegExp, error: string): string {
  if (typeof value !== 'string' || !pattern.test(value)) throw new Error(error)
  return value
}

function currentSession(details: Record<string, unknown>, workspace: string, scope: FleetTaskScope,
  source: Record<string, unknown>,
) {
  const session = record(details.session)
  const assignment = record(session.machine_assignment)
  if (session.workspace_id !== workspace || session.task_id !== scope.tracker.task_id || session.ended_at !== null
    || session.owner_subject !== scope.tracker.machine_subject || assignment.assignment_id !== scope.tracker.assignment_id
    || assignment.execution_id !== scope.tracker.execution_id || assignment.agent_id !== scope.tracker.agent_id
    || assignment.task_id !== scope.tracker.task_id || assignment.machine_subject !== scope.tracker.machine_subject
    || assignment.version !== scope.tracker.assignment_version || assignment.stage !== 'Deployment'
    || !forgeSessionMatchesSource(assignment, source)) {
    throw new Error('Forge delivery session does not match the current DevOps assignment')
  }
  return session
}

function json(result: CommandResult) {
  return record(JSON.parse(result.output))
}

function reply(value: unknown): CommandResult {
  return { exit_code: 0, output: JSON.stringify(value) }
}

async function requirePlan(readPlan: () => Promise<CommandResult>): Promise<CommandResult> {
  const plan = await readPlan()
  if (plan.exit_code === 0) {
    const body = json(plan).body_markdown
    if (typeof body !== 'string' || !body.trim()) throw new Error('The published Wiki delivery plan is missing')
  }
  return plan
}

async function sourcePublication(
  candidate: Candidate, card: Record<string, unknown>,
  forge: Cli, workspaceCli: (action: string, options?: string[]) => Promise<CommandResult>,
) {
  if (record(candidate.reviewer.output).verdict !== 'approved' || record(candidate.tester.output).verdict !== 'passed') {
    throw new Error('Deployment requires approved Reviewer and passing Tester results')
  }
  const pulls = candidate.pulls.map(record)
  const published = pulls.filter(pull => pull.repository_id === card.repository_id && pull.publication_operation_id)
  if (published.length !== 1) throw new Error('No unique accepted publication for the assigned Forge workspace')
  const publication = published[0]!
  const commit = field(publication.head_sha, sha, 'Accepted Developer commit is missing')
  const id = field(publication.publication_operation_id, uuid, 'Developer publication operation UUID is missing')
  const found = await workspaceCli('operation', ['--operation-id', id])
  if (found.exit_code !== 0) return { failure: found } as const
  const operation = json(found)
  const request = record(operation.request)
  const profile = record(card.profile)
  const recipe = list(profile.checks).find(check => check.key === request.recipe)
  if (operation.id !== id || operation.workspace_id !== card.id || operation.state !== 'succeeded'
    || request.action !== 'check' || request.source_commit !== commit || recipe?.executor !== 'forge-build' || recipe.kind !== 'build') {
    throw new Error('Forge publication does not match the accepted Developer operation, recipe, and commit')
  }
  const pipelineId = field(operation.pipeline_id, uuid, 'Forge publication pipeline UUID is missing')
  const fetched = await forge(['pipeline', 'show', '--id', pipelineId])
  if (fetched.exit_code !== 0) return { failure: fetched } as const
  const detail = json(fetched)
  const pipeline = record(detail.pipeline)
  if (pipeline.id !== pipelineId || pipeline.project_id !== card.project_id || pipeline.git_ref !== commit
    || pipeline.status !== 'success' || record(detail.plan).resolved_commit_sha !== commit) {
    throw new Error('Forge publication pipeline does not match the accepted project and commit')
  }
  return { commit, pipelineId, operation, pipeline: detail } as const
}

async function confirmedMerges(
  candidate: Candidate, trackerArgs: string[], forge: Cli, merge: boolean,
) {
  const taskPulls = ['pr', 'for-task', ...trackerArgs]
  const listed = await forge(taskPulls)
  if (listed.exit_code !== 0) return { failure: listed } as const
  const linked = list(json(listed).items)
  const checked = []
  for (const pull of candidate.pulls.map(record)) {
    const repository = field(pull.repository_id, uuid, 'Accepted PR repository UUID is missing')
    const id = field(pull.pull_request_id, uuid, 'Accepted PR UUID is missing')
    const head = field(pull.head_sha, sha, 'Accepted PR commit is missing')
    const item = linked.find(item => item.repository_id === repository && item.id === id)
    if (!item || (item.status !== 'merged' && !(merge && item.status === 'open'))
      || !Number.isSafeInteger(item.number) || Number(item.number) < 1) {
      throw new Error('An accepted Developer pull request cannot be confirmed for delivery')
    }

    const number = String(item.number)
    const reviewed = await forge(['pr', 'review-context', '--repository-id', repository, '--number', number])
    if (reviewed.exit_code !== 0) return { failure: reviewed } as const
    const observed = json(reviewed)
    if (observed.pull_request_id !== id || observed.head_sha !== head) {
      throw new Error('Forge pull request differs from the accepted Developer commit')
    }
    const fetched = await forge(['repository', 'get', '--id', repository])
    if (fetched.exit_code !== 0) return { failure: fetched } as const
    const metadata = json(fetched)
    if (metadata.id !== repository) throw new Error('Forge repository differs from the accepted Developer result')
    const name = field(metadata.public_name, /^[\w.-]+\/[\w.-]+$/, 'Forge returned no qualified repository name')
    checked.push({ item, id, repository, name, number, head })
  }

  const merges = []
  for (const { item, id, repository, name, number, head } of checked) {
    let merged: typeof item | undefined = item
    if (item.status === 'open') {
      // Forge fences the mutation against the currently accepted tested head and DevOps session.
      const requested = await forge(['pr', 'merge', '--repo', name, '--number', number])
      const observed = await forge(taskPulls)
      if (observed.exit_code !== 0) return { failure: observed } as const
      merged = list(json(observed).items).find(entry => entry.repository_id === repository && entry.id === id)
      if (merged?.status !== 'merged' && requested.exit_code !== 0) return { failure: requested } as const
    }
    if (merged?.id !== id || merged.repository_id !== repository || merged.status !== 'merged') {
      throw new Error('Forge did not confirm the accepted pull request merge')
    }
    const mergeCommit = field(merged.merge_commit_sha, sha, 'Forge did not return the merge commit')
    const compared = await forge(['repository', 'compare', '--repo', name, '--from', head, '--to', mergeCommit])
    if (compared.exit_code !== 0) return { failure: compared } as const
    const comparison = json(compared)
    if (comparison.head !== mergeCommit || comparison.merge_base !== head
      || comparison.total !== 0 || comparison.patch_truncated !== false || comparison.patch !== '') {
      throw new Error('Forge merge content differs from the accepted Developer commit')
    }
    merges.push({ repository_id: repository, pull_request_id: id, number: Number(number),
      target_branch: merged.target_branch, head_sha: head, merge_commit_sha: mergeCommit, comparison })
  }
  return { merges } as const
}

export async function executeForgeDelivery(
  args: DeliveryArgs, scope: FleetTaskScope, source: Record<string, unknown>, candidate: Candidate,
  forge: Cli, readPlan: () => Promise<CommandResult>, signal?: AbortSignal,
): Promise<CommandResult> {
  if (args.action === 'candidate') return reply({ tester: candidate.tester, reviewer: candidate.reviewer, developer: candidate.developer })
  if (args.action === 'plan') return requirePlan(readPlan)
  const found = await readAssignedForgeWorkspace(source, scope, forge)
  if ('failure' in found) return found.failure
  const { workspace, details, card, response, trackerArgs } = found
  const workspaceCli = (action: string, options: string[] = []) =>
    forge(['dev-workspace', action, '--workspace', workspace, ...options])
  if (args.action === 'workspace') return response
  if (args.action === 'environments') {
    return forge(['environment', 'list', '--project', field(card.project_id, uuid, 'Forge workspace project UUID is missing')])
  }
  if (args.action === 'operation') {
    const id = field(args.operation_id, uuid, 'Use the original Forge operation UUID')
    return workspaceCli('operation', ['--operation-id', id])
  }
  const publication = await sourcePublication(candidate, card, forge, workspaceCli)
  if ('failure' in publication) return publication.failure
  if (args.action === 'configure_environment') {
    currentSession(details, workspace, scope, source)
    const plan = await requirePlan(readPlan)
    if (plan.exit_code !== 0) return plan
    const id = field(args.environment_id, uuid, 'Use the registered stand component UUID')
    const environments = await forge(['environment', 'list', '--project', field(card.project_id, uuid, 'Forge workspace project UUID is missing')])
    if (environments.exit_code !== 0) return environments
    const selected = list(JSON.parse(environments.output)).find(environment => environment.id === id
      && environment.purpose === 'stand_component')
    if (!selected) throw new Error('The component does not belong to the assigned repository')
    const binding = record(selected.stand_binding)
    if (typeof args.document !== 'string' || Buffer.byteLength(args.document) > 65536) throw new Error('Provide the Kubernetes target JSON document')
    const target = record(JSON.parse(args.document))
    if (target.cluster !== binding.cluster || target.namespace !== binding.namespace || target.release !== binding.release) {
      throw new Error('Kubernetes target differs from the registered physical stand and component release')
    }
    return forge(['environment', 'update', '--id', id, '--kubernetes-target-file', '-'], JSON.stringify(target))
  }
  if (args.action === 'source_tree' || args.action === 'source_blob') {
    currentSession(details, workspace, scope, source)
    const repository = field(card.repository_id, uuid, 'Accepted delivery repository UUID is missing')
    const fetched = await forge(['repository', 'get', '--id', repository])
    if (fetched.exit_code !== 0) return fetched
    const metadata = json(fetched)
    if (metadata.id !== repository) throw new Error('Forge repository differs from the accepted delivery')
    const name = field(metadata.public_name, /^[\w.-]+\/[\w.-]+$/, 'Forge returned no qualified repository name')
    const path = args.path ?? ''
    if ((args.action === 'source_blob' && !path) || (path && path.split('/').some(part => !part || part === '.' || part === '..'))
      || path.length > 1024 || /[\\\p{Cc}]/u.test(path)) throw new Error('Invalid repository path')
    const offset = args.offset ?? 0
    if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('Use a nonnegative tree offset')
    const command = ['repository', args.action === 'source_tree' ? 'tree' : 'blob', '--repo', name, '--git-ref', publication.commit]
    if (path) command.push('--path', path)
    if (args.action === 'source_tree') command.push('--limit', '20', '--offset', String(offset))
    return forge(command)
  }
  if (args.action === 'merge') {
    currentSession(details, workspace, scope, source)
    const plan = await requirePlan(readPlan)
    if (plan.exit_code !== 0) return plan
  }
  const confirmed = await confirmedMerges(candidate, trackerArgs, forge, args.action === 'merge')
  if ('failure' in confirmed) return confirmed.failure
  if (args.action === 'publication' || args.action === 'merge') return reply({ ...publication, ...confirmed })
  const id = field(args.operation_id, uuid, 'Use the original Forge operation UUID')
  const recipes = list(record(card.profile).checks)
  const session = currentSession(details, workspace, scope, source)
  if (args.action === 'reconcile' || args.action === 'runtime_get') {
    const readback = await workspaceCli('operation', ['--operation-id', id])
    if (readback.exit_code !== 0) return readback
    const operation = json(readback)
    const request = record(operation.request)
    const created = Date.parse(String(operation.created_at))
    const started = Date.parse(String(session.started_at))
    if (operation.id !== id || operation.workspace_id !== workspace || operation.actor_id !== session.actor_id
      || (args.action === 'reconcile' && !(created >= started)) || request.action !== 'check'
      || request.source_commit !== publication.commit || request.source_pipeline_id !== publication.pipelineId
      || !recipes.some(recipe => recipe.key === request.recipe && recipe.executor === 'forge-delivery')) {
      throw new Error('Forge operation does not match the accepted deployment')
    }
    if (args.action === 'runtime_get') {
      if (operation.state !== 'succeeded') throw new Error('Runtime acceptance requires a successful deployment')
      const observation = record(record(operation.result).deploymentObservation)
      const receipt = record(observation.receipt)
      if (observation.phase !== 'deployed' || receipt.sourceCommit !== publication.commit
        || receipt.sourcePipelineId !== publication.pipelineId) throw new Error('Deployment receipt differs from the accepted candidate')
      const environments = await forge(['environment', 'list', '--project', field(card.project_id, uuid, 'Forge workspace project UUID is missing')])
      if (environments.exit_code !== 0) return environments
      const targets = list(JSON.parse(environments.output)).filter(environment => {
        if (!['stand', 'stand_component'].includes(String(environment.purpose)) || !environment.kubernetes_target) return false
        const target = record(environment.kubernetes_target)
        return target.cluster === receipt.cluster && target.namespace === receipt.namespace && target.release === receipt.release
      })
      if (targets.length !== 1) throw new Error('Forge has no unique target for the deployed release')
      const environment = targets[0]!
      const target = record(environment.kubernetes_target)
      let address = environment.url
      if (environment.purpose === 'stand_component') {
        const service = record(target.health_service)
        const binding = record(environment.stand_binding)
        const namespace = field(target.namespace, /^[a-z0-9][a-z0-9-]{0,62}$/, 'Invalid component namespace')
        const name = field(service.name, /^[a-z0-9][a-z0-9-]{0,62}$/, 'Invalid component service')
        if (target.release !== binding.release || namespace !== binding.namespace || target.cluster !== binding.cluster
          || (name !== binding.release && !name.startsWith(`${String(binding.release)}-`)) || typeof service.port !== 'number'
          || !Number.isInteger(service.port) || service.port < 1 || service.port > 65535) throw new Error('Invalid deployed component service')
        address = `http://${name}.${namespace}.svc.cluster.local:${service.port}`
      }
      if (typeof address !== 'string') throw new Error('Forge has no published request URL for the deployed stand')
      const origin = new URL(address)
      const path = args.path ?? ''
      if (!['http:', 'https:'].includes(origin.protocol) || origin.username || origin.password || origin.search || origin.hash
        || origin.pathname !== '/' || !path.startsWith('/') || path.startsWith('//') || /[\\\p{Cc}]/u.test(path)) {
        throw new Error('Use an absolute path on the published stand origin')
      }
      const url = new URL(path, origin)
      if (url.origin !== origin.origin || url.hash) throw new Error('Runtime request is outside the deployed stand')
      const timeout = AbortSignal.timeout(10_000)
      const response = await fetch(url, { method: 'GET', redirect: 'error', signal: signal ? AbortSignal.any([signal, timeout]) : timeout })
      const reader = response.body?.getReader()
      const chunks: Uint8Array[] = []
      const digest = createHash('sha256')
      const previewLimit = 32 * 1024
      let size = 0
      if (reader) {
        try {
          for (;;) {
            const { value, done } = await reader.read()
            if (done) break
            digest.update(value)
            if (size < previewLimit) chunks.push(value.subarray(0, previewLimit - size))
            size += value.byteLength
          }
        } finally {
          await reader.cancel()
        }
      }
      return reply({ operation_id: id, environment_id: targets[0]!.id, source_commit: publication.commit,
        url: url.toString(), status: response.status, content_type: response.headers.get('content-type'),
        body_bytes: size, body_sha256: digest.digest('hex'), body_truncated: size > previewLimit,
        body: Buffer.concat(chunks).toString('utf8') })
    }
    if (operation.state === 'succeeded') return readback
    return workspaceCli('reconcile', ['--operation-id', id])
  }
  const recipe = field(args.recipe, operationKey, 'Use the published Forge delivery recipe')
  if (!recipes.some(check => check.key === recipe && check.executor === 'forge-delivery')) {
    throw new Error('Recipe is outside the published Forge delivery profile')
  }
  if (!Number.isSafeInteger(args.expected_version) || Number(args.expected_version) < 1) {
    throw new Error('Use the expected Forge workspace version')
  }
  const plan = await requirePlan(readPlan)
  if (plan.exit_code !== 0) return plan
  // The latest delivery for this recipe is authoritative across attempts.
  // A new assignment or caller-generated UUID must not repeat a confirmed rollout.
  const history = await workspaceCli('operations')
  if (history.exit_code !== 0) return history
  const latest = list(JSON.parse(history.output)).filter(operation =>
    operation.workspace_id === workspace && record(operation.request).action === 'check'
    && record(operation.request).recipe === recipe)
    .sort((left, right) => Date.parse(String(right.created_at)) - Date.parse(String(left.created_at)))[0]
  if (latest && latest.actor_id === session.actor_id && record(latest.request).source_commit === publication.commit
    && record(latest.request).source_pipeline_id === publication.pipelineId
    && (latest.state === 'succeeded' || latest.state === 'running' || latest.state === 'pending')) {
    const original = field(latest.id, uuid, 'Original delivery operation UUID is missing')
    return workspaceCli('operation', ['--operation-id', original])
  }
  return workspaceCli('check', ['--operation-id', id, '--expected-version', String(args.expected_version),
    '--recipe', recipe, '--commit', publication.commit, '--source-pipeline', publication.pipelineId])
}
