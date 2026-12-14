import type { CommandResult } from './forge-workspace.mjs'
import type { FleetTaskScope } from './task-scope.mjs'

type DeliveryAction = 'candidate' | 'plan' | 'workspace' | 'publication' | 'environments' | 'deploy' | 'operation' | 'reconcile'
export const deliveryActions: readonly DeliveryAction[] = [
  'candidate', 'plan', 'workspace', 'publication', 'environments', 'deploy', 'operation', 'reconcile',
]
export type DeliveryArgs = {
  action: DeliveryAction
  operation_id?: string
  expected_version?: number
  recipe?: string
}

type Cli = (options: string[]) => Promise<CommandResult>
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

function currentSession(details: Record<string, unknown>, workspace: string, scope: FleetTaskScope) {
  const session = record(details.session)
  const assignment = record(session.machine_assignment)
  if (session.workspace_id !== workspace || session.task_id !== scope.tracker.task_id || session.ended_at !== null
    || session.owner_subject !== scope.tracker.machine_subject || assignment.assignment_id !== scope.tracker.assignment_id
    || assignment.execution_id !== scope.tracker.execution_id || assignment.agent_id !== scope.tracker.agent_id
    || assignment.task_id !== scope.tracker.task_id || assignment.machine_subject !== scope.tracker.machine_subject
    || assignment.version !== scope.tracker.assignment_version || assignment.stage !== 'Deployment') {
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

function workspaceCard(source: Record<string, unknown>, details: Record<string, unknown>, scope: FleetTaskScope) {
  const workspace = record(details.workspace)
  if (workspace.id !== source.development_workspace_id || workspace.repository_id !== source.repository_id
    || workspace.tracker_instance_id !== scope.tracker.tracker_instance_id || workspace.tracker_project_id !== scope.tracker.project_id) {
    throw new Error('Forge workspace differs from the accepted Tracker source')
  }
  return workspace
}

async function sourcePublication(
  candidate: Candidate, card: Record<string, unknown>, scope: FleetTaskScope,
  forge: Cli, workspaceCli: (action: string, options?: string[]) => Promise<CommandResult>,
) {
  if (record(candidate.reviewer.output).verdict !== 'approved' || record(candidate.tester.output).verdict !== 'passed') {
    throw new Error('Deployment requires approved Reviewer and passing Tester results')
  }
  const pulls = candidate.pulls.map(record)
  const published = pulls.filter(pull => pull.repository_id === card.repository_id && pull.publication_operation_id)
  if (published.length !== 1) throw new Error('No unique accepted publication for the assigned Forge workspace')
  const publication = published[0]!
  const listed = await forge(['pr', 'for-task', '--tracker-instance-id', scope.tracker.tracker_instance_id,
    '--task-id', scope.tracker.task_id])
  if (listed.exit_code !== 0) return { failure: listed } as const
  const linked = list(json(listed).items)
  for (const pull of pulls) {
    const repository = field(pull.repository_id, uuid, 'Accepted PR repository UUID is missing')
    const item = linked.find(item => item.repository_id === repository && item.id === pull.pull_request_id)
    if (item?.status !== 'merged' || typeof item.merge_commit_sha !== 'string' || !sha.test(item.merge_commit_sha)
      || !Number.isSafeInteger(item.number) || Number(item.number) < 1) {
      throw new Error('An accepted Developer pull request has not been merged')
    }
    const reviewed = await forge(['pr', 'review-context', '--repository-id', repository, '--number', String(item.number)])
    if (reviewed.exit_code !== 0) return { failure: reviewed } as const
    const observed = json(reviewed)
    if (observed.pull_request_id !== item.id || observed.head_sha !== pull.head_sha) {
      throw new Error('Merged pull request differs from the accepted Developer commit')
    }
  }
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

export async function executeForgeDelivery(
  args: DeliveryArgs, scope: FleetTaskScope, source: Record<string, unknown>, candidate: Candidate,
  forge: Cli, readPlan: () => Promise<CommandResult>,
): Promise<CommandResult> {
  if (args.action === 'candidate') return reply({ tester: candidate.tester, reviewer: candidate.reviewer, developer: candidate.developer })
  if (args.action === 'plan') return readPlan()
  const workspace = field(source.development_workspace_id, uuid, 'Tracker returned no assigned delivery workspace')
  const workspaceCli = (action: string, options: string[] = []) =>
    forge(['dev-workspace', action, '--workspace', workspace, ...options])
  const fetched = await workspaceCli('show')
  if (fetched.exit_code !== 0) return fetched
  const details = json(fetched)
  const card = workspaceCard(source, details, scope)
  if (args.action === 'workspace') return fetched
  if (args.action === 'environments') {
    return forge(['environment', 'list', '--project', field(card.project_id, uuid, 'Forge workspace project UUID is missing')])
  }
  if (args.action === 'operation') {
    const id = field(args.operation_id, uuid, 'Use the original Forge operation UUID')
    return workspaceCli('operation', ['--operation-id', id])
  }
  const publication = await sourcePublication(candidate, card, scope, forge, workspaceCli)
  if ('failure' in publication) return publication.failure
  if (args.action === 'publication') return reply(publication)
  const id = field(args.operation_id, uuid, 'Use the original Forge operation UUID')
  const recipes = list(record(card.profile).checks)
  const session = currentSession(details, workspace, scope)
  if (args.action === 'reconcile') {
    const readback = await workspaceCli('operation', ['--operation-id', id])
    if (readback.exit_code !== 0) return readback
    const operation = json(readback)
    const request = record(operation.request)
    const created = Date.parse(String(operation.created_at))
    const started = Date.parse(String(session.started_at))
    if (operation.id !== id || operation.workspace_id !== workspace || operation.actor_id !== session.actor_id
      || !(created >= started) || request.action !== 'check'
      || request.source_commit !== publication.commit || request.source_pipeline_id !== publication.pipelineId
      || !recipes.some(recipe => recipe.key === request.recipe && recipe.executor === 'forge-delivery')) {
      throw new Error('Forge operation does not match the accepted deployment')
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
  const plan = await readPlan()
  if (plan.exit_code !== 0) return plan
  const body = json(plan).body_markdown
  if (typeof body !== 'string' || !body.trim()) throw new Error('The published Wiki delivery plan is missing')
  return workspaceCli('check', ['--operation-id', id, '--expected-version', String(args.expected_version),
    '--recipe', recipe, '--commit', publication.commit, '--source-pipeline', publication.pipelineId])
}
