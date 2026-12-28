import { createHash } from 'node:crypto'
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, posix } from 'node:path'
import type { SubprocessSpawnSpec } from '@deepseek-ai/dsh-subprocess'
import type { FleetTaskScope } from './task-scope.mjs'

export type CommandResult = { exit_code: number; output: string }
type Execute = (argv: string[], env: SubprocessSpawnSpec['env'], input: string | undefined, signal: AbortSignal) =>
Promise<CommandResult>
type ForgeAction = 'workspace' | 'profiles' | 'environments' | 'remote_head' | 'push' | 'prepare' | 'check' | 'operation' | 'wait' | 'publication'
  | 'pull_requests' | 'create_pr'
export const forgeActions: readonly ForgeAction[] = [
  'workspace', 'profiles', 'environments', 'remote_head', 'push', 'prepare', 'check', 'operation', 'wait', 'publication', 'pull_requests', 'create_pr',
]
export type ForgeArgs = {
  action: ForgeAction
  operation_id?: string
  job_id?: string
  before?: number
  expected_version?: number
  commit?: string
  recipe?: string
  title?: string
  description?: string
}

const forge = '/usr/local/bin/cicd-cli'
const git = '/usr/bin/git'
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
const sha = /^[a-f0-9]{40}$/
const sha256 = /^[a-f0-9]{64}$/
const relativeCheckout = /^[a-zA-Z0-9_.-]+(?:\/[a-zA-Z0-9_.-]+)*$/

function record(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('Expected a Forge or Tracker object')
  return value as Record<string, unknown>
}

function string(value: unknown, pattern: RegExp, message: string): string {
  if (typeof value !== 'string' || !pattern.test(value)) throw new Error(message)
  return value
}

export async function readAssignedForgeProfile(
  card: Record<string, unknown>, repositoryId: string, cli: (options: string[]) => Promise<CommandResult>,
) {
  const project = string(card.project_id, uuid, 'Forge returned no workspace project')
  const profiles = await cli(['dev-workspace', 'profiles', '--project', project])
  if (profiles.exit_code !== 0) return { failure: profiles } as const
  const profile = list(record(JSON.parse(profiles.output)).items).find(item =>
    item.id === card.catalog_target_id && item.profile_hash === card.profile_hash && item.repository_id === repositoryId)
  if (!profile) throw new Error('Forge published workspace profile changed')
  return { profile } as const
}

export async function readAssignedForgeWorkspace(
  source: Record<string, unknown>, scope: FleetTaskScope, cli: (options: string[]) => Promise<CommandResult>,
) {
  if (source.task_id !== scope.tracker.task_id || source.project_id !== scope.tracker.project_id
    || source.tracker_instance_id !== scope.tracker.tracker_instance_id) {
    throw new Error('Tracker source binding does not match the current assignment')
  }
  const workspace = string(source.development_workspace_id, uuid, 'Tracker returned no assigned Forge workspace')
  const repository = string(source.repository_id, uuid, 'Tracker returned no assigned Forge repository')
  const response = await cli(['dev-workspace', 'show', '--workspace', workspace])
  if (response.exit_code !== 0) return { failure: response } as const
  const details = record(JSON.parse(response.output))
  const card = record(details.workspace)
  if (card.id !== workspace || card.repository_id !== repository || card.tracker_project_id !== scope.tracker.project_id) {
    throw new Error('Forge workspace differs from the accepted Tracker source')
  }
  // The Forge task catalog indexes PRs by Tracker's namespace identity.
  const tracker = string(card.tracker_instance_id, uuid, 'Forge returned no Tracker namespace instance')
  const trackerArgs = ['--tracker-instance-id', tracker, '--task-id', scope.tracker.task_id]
  return { workspace, repository, details, card, response, trackerArgs } as const
}

export function forgeSessionMatchesSource(assignment: Record<string, unknown>, source: Record<string, unknown>) {
  const saved = record(assignment.source)
  return typeof source.source_hash === 'string' && sha256.test(source.source_hash)
    && saved.source_hash === source.source_hash && saved.tracker_instance_id === source.tracker_instance_id
    && saved.project_id === source.project_id && saved.task_id === source.task_id
    && saved.repository_id === source.repository_id && saved.development_workspace_id === source.development_workspace_id
}

function checkSession(detail: Record<string, unknown>, scope: FleetTaskScope, workspace: string,
  source: Record<string, unknown>, stage: unknown,
) {
  const session = record(detail.session)
  const assignment = record(session.machine_assignment)
  if (session.id !== scope.tracker.forge_session_id || session.workspace_id !== workspace
    || session.task_id !== scope.tracker.task_id || session.owner_subject !== scope.tracker.machine_subject
    || session.ended_at !== null || assignment.assignment_id !== scope.tracker.assignment_id
    || assignment.execution_id !== scope.tracker.execution_id || assignment.agent_id !== scope.tracker.agent_id
    || assignment.task_id !== scope.tracker.task_id || assignment.machine_subject !== scope.tracker.machine_subject
    || assignment.version !== scope.tracker.assignment_version || assignment.stage !== stage
    || !forgeSessionMatchesSource(assignment, source)) {
    throw new Error('Forge workspace or session does not match the Developer assignment')
  }
  return session
}

function list(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) throw new Error('Forge returned no prepared source list')
  return value.map(record)
}

function operationSourceCommit(operation: Record<string, unknown>, card: Record<string, unknown>) {
  const request = record(operation.request)
  const source = request.action === 'prepare'
    ? list(request.sources).find(item => item.repository_id === card.repository_id)?.commit
    : request.source_commit
  return string(source, sha, 'Forge operation has no assigned source commit')
}

/** Read a bounded log page from a failed prepare or check of the admitted session. */
async function readFailedOperation(
  args: ForgeArgs, operation: Record<string, unknown>, card: Record<string, unknown>,
  session: Record<string, unknown>, cli: (options: string[]) => Promise<CommandResult>,
): Promise<CommandResult> {
  const request = record(operation.request)
  if (operation.id !== args.operation_id || operation.workspace_id !== card.id || operation.actor_id !== session.actor_id
    || operation.state !== 'failed' || (request.action !== 'check' && request.action !== 'prepare')
    || !(Date.parse(String(operation.created_at)) >= Date.parse(String(session.started_at)))) {
    throw new Error('Use a failed prepare or check from the current Developer session')
  }
  const commit = operationSourceCommit(operation, card)
  const pipelineId = string(operation.pipeline_id, uuid, 'Failed Forge operation has no pipeline')
  const detail = await cli(['pipeline', 'show', '--id', pipelineId])
  if (detail.exit_code !== 0) return detail
  const { pipeline, plan, stages } = record(JSON.parse(detail.output))
  const savedPipeline = record(pipeline)
  if (savedPipeline.id !== pipelineId || savedPipeline.project_id !== card.project_id
    || savedPipeline.git_ref !== commit || record(plan).resolved_commit_sha !== commit) {
    throw new Error('Forge operation pipeline differs from the assigned source')
  }
  const failed = list(stages).filter(stage => stage.pipeline_id === pipelineId).flatMap(stage =>
    list(stage.jobs).filter(job => job.stage_id === stage.id && job.status === 'failed'))
    .map(job => ({ id: string(job.id, uuid, 'Failed Forge job has no UUID'), name: job.name }))
  const selected = args.job_id === undefined ? failed[0] : failed.find(job => job.id === args.job_id)
  if (args.job_id !== undefined && !selected) throw new Error('Job is outside the failed operation')
  if (!selected) return { exit_code: 0, output: JSON.stringify({ ...operation, diagnostics: { failed_jobs: failed } }) }
  const options = ['job', 'logs-page', '--id', selected.id, '--limit', '30']
  if (args.before !== undefined) {
    if (!Number.isSafeInteger(args.before) || args.before < 1) throw new Error('Use a positive log sequence cursor')
    options.push('--before', String(args.before))
  }
  const attempts = await cli(['job', 'attempts', '--id', selected.id])
  if (attempts.exit_code !== 0) return attempts
  const latest = list(JSON.parse(attempts.output)).reduce<Record<string, unknown> | undefined>((current, attempt) => {
    if (attempt.job_id !== selected.id || !Number.isSafeInteger(attempt.attempt_no) || Number(attempt.attempt_no) < 1) {
      throw new Error('Forge returned another job or an invalid attempt')
    }
    return !current || Number(attempt.attempt_no) > Number(current.attempt_no) ? attempt : current
  }, undefined)
  const latestAttempt = latest ? {
    id: string(latest.id, uuid, 'Forge attempt has no UUID'), attempt_no: latest.attempt_no,
    status: latest.status, exit_code: latest.exit_code,
    error_tail: typeof latest.error_tail === 'string' ? latest.error_tail.slice(-4000) : null,
  } : null
  const logs = await cli(options)
  if (logs.exit_code !== 0) return logs
  const page = record(JSON.parse(logs.output))
  const items = list(page.items).map(item => {
    if (item.job_id !== selected.id) throw new Error('Forge returned another job log')
    return { sequence: item.sequence, message: String(item.message).slice(-2000) }
  })
  return { exit_code: 0, output: JSON.stringify({ ...operation, diagnostics: {
    failed_jobs: failed, job_id: selected.id, latest_attempt: latestAttempt, items, total: page.total, has_more_before: page.has_more_before,
  } }) }
}

async function readPublication(
  operationId: string, operation: Record<string, unknown>, card: Record<string, unknown>,
  session: Record<string, unknown>, cli: (options: string[]) => Promise<CommandResult>, signal: AbortSignal,
): Promise<CommandResult> {
  const request = record(operation.request)
  const commit = string(request.source_commit, sha, 'Forge publication has no source commit')
  const prepared = list(card.sources).find(source => source.repository_id === card.repository_id)
  const recipe = list(record(card.profile).checks).find(check => check.key === request.recipe)
  if (operation.id !== operationId || operation.workspace_id !== card.id || operation.actor_id !== session.actor_id
    || operation.state !== 'succeeded' || request.action !== 'check'
    || !(Date.parse(String(operation.created_at)) >= Date.parse(String(session.started_at)))
    || recipe?.executor !== 'forge-build' || recipe.kind !== 'build' || prepared?.commit !== commit) {
    throw new Error('Use a successful publication of the prepared commit from the current Developer session')
  }
  const pipelineId = string(operation.pipeline_id, uuid, 'Forge publication has no pipeline')
  const detail = await cli(['pipeline', 'show', '--id', pipelineId])
  if (detail.exit_code !== 0) return detail
  const { pipeline, plan, stages } = record(JSON.parse(detail.output))
  const savedPipeline = record(pipeline)
  const savedPlan = record(plan)
  if (savedPipeline.id !== pipelineId || savedPipeline.status !== 'success' || savedPipeline.project_id !== card.project_id
    || savedPipeline.git_ref !== commit || savedPlan.resolved_commit_sha !== commit) {
    throw new Error('Forge publication pipeline differs from the checked source')
  }
  const publishers = list(record(savedPlan.plan).jobs).filter(job => job.image_publish != null)
  if (publishers.length !== 1) throw new Error('Forge plan does not contain one image publication job')
  const publisher = publishers[0]!
  const image = record(publisher.image_publish)
  const jobs = list(stages).filter(stage => stage.pipeline_id === pipelineId).flatMap(stage =>
    list(stage.jobs).filter(job => job.stage_id === stage.id && job.name === publisher.key && job.status === 'success'))
  if (jobs.length !== 1) throw new Error('Forge pipeline does not contain the successful image publication job')
  const jobId = string(jobs[0]!.id, uuid, 'Forge publication job has no UUID')
  const response = await cli(['artifact', 'list', '--job', jobId])
  if (response.exit_code !== 0) return response
  const artifacts = list(JSON.parse(response.output)).filter(artifact => artifact.job_id === jobId && artifact.purged_at === null)
  const artifactName = (path: unknown) =>
    string(path, /^[^\p{Cc}]+$/u, 'Forge plan has no publication artifact').replaceAll(/[\\/]/g, '__')
  const publishedName = artifactName(image.published_artifact)
  const descriptorName = artifactName(image.descriptor_artifact)
  const matches = artifacts.filter(artifact => artifact.name === publishedName)
  const descriptors = artifacts.filter(artifact => artifact.name === descriptorName)
  if (matches.length !== 1 || descriptors.length !== 1) throw new Error('Forge publication and build descriptor artifacts are required')
  const artifact = matches[0]!
  const descriptor = descriptors[0]!
  if (string(artifact.attempt_id, uuid, 'Forge publication artifact has no job attempt') !== descriptor.attempt_id) {
    throw new Error('Forge publication and build descriptor differ in job attempt')
  }
  const artifactId = string(artifact.id, uuid, 'Forge publication artifact has no UUID')
  const receiptHash = string(artifact.sha256, sha256, 'Forge publication artifact has no checksum')
  const descriptorHash = string(descriptor.sha256, sha256, 'Forge build descriptor has no checksum')
  // PublishedImage v1 permits an image reference of at most 1024 bytes.
  if (!Number.isSafeInteger(artifact.size_bytes) || Number(artifact.size_bytes) < 1 || Number(artifact.size_bytes) > 2048) {
    throw new Error('Invalid size for a Forge publication artifact')
  }
  const directory = await mkdtemp(join(tmpdir(), 'dsh-forge-publication-'))
  try {
    const path = join(directory, 'image.json')
    const downloaded = await cli(['artifact', 'download', '--id', artifactId, '--output', path])
    if (downloaded.exit_code !== 0) return downloaded
    const bytes = await readFile(path, { signal })
    if (bytes.length !== artifact.size_bytes || createHash('sha256').update(bytes).digest('hex') !== receiptHash) {
      throw new Error('Forge publication artifact checksum differs from its receipt')
    }
    const published = record(JSON.parse(bytes.toString('utf8')))
    const imageRef = string(published.imageRef, /^[^@\s]+@sha256:[a-f0-9]{64}$/, 'Forge publication has no immutable image')
    if (published.schema !== 'forge/published-image/v1' || published.sourceCommit !== commit
      || imageRef.split('@')[0] !== image.repository || published.descriptorSha256 !== descriptorHash) {
      throw new Error('Forge publication artifact differs from the original build and source commit')
    }
    return { exit_code: 0, output: JSON.stringify({
      operation_id: operationId, pipeline_id: pipelineId, job_id: jobId, artifact_id: artifactId,
      artifact_sha256: receiptHash, source_commit: commit, image_ref: imageRef, descriptor_sha256: descriptorHash,
    }) }
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

async function gitEnvironment(token: string, signal: AbortSignal): Promise<NodeJS.ProcessEnv> {
  const descriptor = record(JSON.parse(await readFile('/etc/dsh/fleet.json', { encoding: 'utf8', signal })))
  const config = record(descriptor.workspaceGitEnv)
  const env: NodeJS.ProcessEnv = { CICD_API_TOKEN: token, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' }
  for (const key of ['GIT_CONFIG_COUNT', 'GIT_TERMINAL_PROMPT',
    ...Array.from({ length: 5 }, (_, i) => [`GIT_CONFIG_KEY_${i}`, `GIT_CONFIG_VALUE_${i}`]).flat()]) {
    const value = config[key]
    if (typeof value !== 'string') throw new Error('Developer Git credential helper is not configured')
    env[key] = value
  }
  return env
}

export async function executeForgeWorkspace(
  args: ForgeArgs, scope: FleetTaskScope, context: Record<string, unknown>, token: string, signal: AbortSignal, execute: Execute,
): Promise<CommandResult> {
  if (!scope.tracker.forge_session_id || context.status !== 'InProgress'
    || (context.stage !== 'Development' && context.stage !== 'Rework')) {
    throw new Error('Forge commands require an active Developer assignment')
  }
  const taskSource = record(context.source_binding)
  const candidate = `refs/heads/sdlc/${scope.tracker.task_id}`
  if (taskSource.root_task_id !== context.root_task_id || taskSource.candidate_ref !== candidate) {
    throw new Error('Tracker source binding does not match the Developer assignment')
  }
  const base = string(taskSource.base_ref, /^refs\/heads\/[^\p{Cc}]+$/u, 'Tracker returned no Forge base branch')
  const forgeEnv = { CICD_API_TOKEN: token }
  const cli = (options: string[], input?: string) => execute([forge, '--output', 'json', ...options], forgeEnv, input, signal)
  const found = await readAssignedForgeWorkspace(taskSource, scope, cli)
  if ('failure' in found) return found.failure
  const { workspace, repository: repositoryId, details, card, trackerArgs } = found
  const workspaceRoot = posix.join('/workspace', workspace)
  const session = checkSession(details, scope, workspace, taskSource, context.stage)
  const workspaceCli = (action: string, options: string[] = []) =>
    cli(['dev-workspace', action, '--workspace', workspace, ...options])
  if (args.action === 'workspace' || args.action === 'profiles' || args.action === 'environments') {
    const repository = await cli(['repository', 'get', '--id', repositoryId])
    if (repository.exit_code !== 0) return repository
    const metadata = record(JSON.parse(repository.output))
    const namespace = record(metadata.namespace)
    const assignedNamespace = record(taskSource.namespace)
    const instance = string(taskSource.forge_instance_id, uuid, 'Tracker returned no assigned Forge instance')
    if (metadata.id !== repositoryId || metadata.forge_instance_id !== instance
      || namespace.namespace_id !== assignedNamespace.namespace_id
      || namespace.registry_instance_id !== assignedNamespace.registry_instance_id) {
      throw new Error('Forge repository differs from the Tracker source binding')
    }
    if (args.action === 'workspace') {
      return { exit_code: 0, output: JSON.stringify({ ...details, forge_instance_id: metadata.forge_instance_id }) }
    }
    if (args.action === 'environments') {
      return cli(['environment', 'list', '--project', string(card.project_id, uuid, 'Forge returned no workspace project')])
    }
    const selected = await readAssignedForgeProfile(card, repositoryId, cli)
    if ('failure' in selected) return selected.failure
    return { exit_code: 0, output: JSON.stringify({ ...selected.profile, development_workspace_id: workspace,
      forge_instance_id: metadata.forge_instance_id }) }
  }

  if (args.action === 'operation' || args.action === 'wait' || args.action === 'publication') {
    const id = string(args.operation_id, uuid, 'Use the original Forge operation UUID')
    let operation = await workspaceCli('operation', ['--operation-id', id])
    if (operation.exit_code !== 0) return operation
    let observed = record(JSON.parse(operation.output))
    const current = (value: Record<string, unknown>) =>
      value.id === id && value.workspace_id === workspace && value.actor_id === session.actor_id
      && Date.parse(String(value.created_at)) >= Date.parse(String(session.started_at))
      && ['check', 'prepare'].includes(String(record(value.request).action))
    if (args.action === 'wait') {
      if (args.job_id !== undefined || args.before !== undefined || !current(observed)) {
        throw new Error('Wait requires a prepare or check from the current Developer session; use operation for log paging')
      }
      const sourceCommit = operationSourceCommit(observed, card)
      if (!['succeeded', 'failed', 'unknown'].includes(String(observed.state))) {
        operation = await workspaceCli('wait', ['--operation-id', id, '--timeout-seconds', '90'])
        if (operation.exit_code !== 0) return operation
        observed = record(JSON.parse(operation.output))
        if (!current(observed) || operationSourceCommit(observed, card) !== sourceCommit) {
          throw new Error('Forge returned another operation after waiting')
        }
      }
    }
    if (args.action !== 'publication') {
      if (current(observed) && observed.state === 'failed' && observed.pipeline_id != null) {
        return readFailedOperation(args, observed, card, session, cli)
      }
      if (args.job_id !== undefined || args.before !== undefined) throw new Error('Log paging requires a failed prepare or check from the current Developer session')
      return operation
    }
    return readPublication(id, observed, card, session, cli, signal)
  }
  if (args.action === 'pull_requests' || args.action === 'create_pr') {
    const sourceBranch = candidate.slice('refs/heads/'.length)
    const targetBranch = base.slice('refs/heads/'.length)
    const matchesCandidate = (pull: Record<string, unknown>) =>
      pull.repository_id === repositoryId && pull.primary_tracker_instance_id === card.tracker_instance_id
      && pull.primary_task_id === scope.tracker.task_id && pull.source_branch === sourceBranch
      && pull.target_branch === targetBranch && pull.status === 'open'
    const readHead = async (pull: Record<string, unknown>): Promise<CommandResult> => {
      if (!matchesCandidate(pull) || typeof pull.id !== 'string' || !uuid.test(pull.id)
        || !Number.isSafeInteger(pull.number) || Number(pull.number) < 1) {
        throw new Error('Forge returned a pull request outside the assigned candidate')
      }
      const pinned = await cli(['pr', 'review-context', '--repository-id', repositoryId, '--number', String(pull.number)])
      if (pinned.exit_code !== 0) return pinned
      const proof = record(JSON.parse(pinned.output))
      if (proof.pull_request_id !== pull.id) throw new Error('Forge review context differs from the linked pull request')
      return { exit_code: 0, output: JSON.stringify({ ...pull,
        head_sha: string(proof.head_sha, sha, 'Forge returned no exact PR head'),
        base_sha: string(proof.base_sha, sha, 'Forge returned no exact PR base'),
      }) }
    }
    const listed = await cli(['pr', 'for-task', ...trackerArgs])
    if (listed.exit_code !== 0) return listed
    const result = record(JSON.parse(listed.output))
    const pulls = list(result.items)
    if (args.action === 'pull_requests') {
      const items = []
      for (const pull of pulls) {
        if (!matchesCandidate(pull)) {
          items.push(pull)
          continue
        }
        const pinned = await readHead(pull)
        if (pinned.exit_code !== 0) return pinned
        items.push(record(JSON.parse(pinned.output)))
      }
      return { exit_code: 0, output: JSON.stringify({ ...result, items }) }
    }
    // Reconcile an earlier create (including a lost response) before writing another PR.
    const existing = pulls.filter(matchesCandidate).sort((a, b) => Number(a.number) - Number(b.number))[0]
    if (existing) return readHead(existing)
    const repository = await cli(['repository', 'get', '--id', repositoryId])
    if (repository.exit_code !== 0) return repository
    const metadata = record(JSON.parse(repository.output))
    if (metadata.id !== repositoryId) throw new Error('Forge returned a different repository')
    const name = string(metadata.public_name, /^[\w.-]+\/[\w.-]+$/, 'Forge returned no qualified repository name')
    const title = string(args.title, /^[^\p{Cc}]{1,250}$/u, 'Use a nonempty pull request title')
    const created = await cli(['pr', 'create', '--repo', name, ...trackerArgs, '--title', title,
      `--source-branch=${sourceBranch}`, `--target-branch=${targetBranch}`, '--from-file', '-'], args.description ?? '')
    if (created.exit_code !== 0) return created
    return readHead(record(JSON.parse(created.output)))
  }

  if (args.action === 'prepare' || args.action === 'check') {
    const operation = string(args.operation_id, uuid, 'Supply the original Forge operation UUID')
    if (!Number.isSafeInteger(args.expected_version) || Number(args.expected_version) < 1) {
      throw new Error('Supply the expected Forge workspace version')
    }
    const options = ['--operation-id', operation, '--expected-version', String(args.expected_version)]
    const commit = string(args.commit, sha, 'Use the exact published candidate commit')
    if (args.action === 'check') {
      const recipe = string(args.recipe, /^[\w.-]{1,128}$/, 'Use a published Forge recipe name')
      return workspaceCli('check', [...options, '--recipe', recipe, '--commit', commit])
    }
    if (await realpath(workspaceRoot) !== workspaceRoot) throw new Error('Assigned Forge workspace directory has changed')
    const prepared = list(card.sources)
    if (!prepared.some(source => source.repository_id === repositoryId)) {
      throw new Error('Forge workspace has no prepared candidate repository')
    }
    const sources = prepared.flatMap(source => {
      const key = string(source.key, /^[\w.-]{1,128}$/, 'Forge returned an invalid source key')
      const selected = source.repository_id === repositoryId ? commit : string(source.commit, sha, 'Forge source SHA missing')
      return ['--source', `${key}=${selected}`]
    })
    return execute([forge, '--output', 'json', 'dev-workspace', 'prepare', '--workspace', workspace, ...options,
      '--root', workspaceRoot, '--source-helper', '/opt/pdlc-workspace/bin/pdlc-dev-workspace-operator', ...sources],
    await gitEnvironment(token, signal), undefined, signal)
  }

  const selected = await readAssignedForgeProfile(card, repositoryId, cli)
  if ('failure' in selected) return selected.failure
  const { profile } = selected
  const source = list(profile.repositories).find(item => item.repository_id === repositoryId)
  if (!source) throw new Error('Forge profile has no candidate repository')
  const remote = new URL(String(source.clone_url))
  if (remote.origin !== process.env.CICD_GIT_ORIGIN?.replace(/\/$/, '') || remote.username || remote.password
    || remote.search || remote.hash || !/^\/git\/[\w.-]+\/[\w.-]+\.git$/.test(remote.pathname)) {
    throw new Error('Forge candidate remote differs from the configured Git origin')
  }
  const env = await gitEnvironment(token, signal)
  const directory = await mkdtemp(join(tmpdir(), 'dsh-forge-push-'))
  try {
    // The local checkout may contain user Git configuration. Give the
    // credential only to a fresh bare repository using that checkout's objects.
    const initEnv = { GIT_CONFIG_GLOBAL: env.GIT_CONFIG_GLOBAL, GIT_CONFIG_SYSTEM: env.GIT_CONFIG_SYSTEM }
    const initialized = await execute([git, 'init', '--bare', '--template=', directory], initEnv, undefined, signal)
    if (initialized.exit_code !== 0) return initialized
    const command = [git, `--git-dir=${directory}`, '-c', `credential.username=workspace-${workspace}`]
    if (args.action === 'remote_head') {
      return await execute([...command, 'ls-remote', '--refs', remote.href, candidate], env, undefined, signal)
    }
    const commit = string(args.commit, sha, 'Push the exact local candidate commit')
    const relative = string(source.checkout_path, relativeCheckout, 'Forge returned an invalid checkout path')
    if (relative.split('/').some(part => part === '.' || part === '..')) throw new Error('Forge checkout escapes the workspace')
    const objects = posix.join(workspaceRoot, relative, '.git', 'objects')
    if (await realpath(objects) !== objects) throw new Error('Forge checkout object directory has changed')
    const isolated = { ...env, GIT_ALTERNATE_OBJECT_DIRECTORIES: objects }
    return await execute([...command, 'push', remote.href, `${commit}:${candidate}`],
      isolated, undefined, signal)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}
