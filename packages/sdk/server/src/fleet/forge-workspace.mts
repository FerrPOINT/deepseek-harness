import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { SubprocessSpawnSpec } from '@deepseek-ai/dsh-subprocess'
import type { FleetTaskScope } from './task-scope.mjs'

export type CommandResult = { exit_code: number; output: string }
type Execute = (argv: string[], env: SubprocessSpawnSpec['env'], input: string | undefined, signal: AbortSignal) =>
Promise<CommandResult>
type ForgeAction = 'workspace' | 'profiles' | 'remote_head' | 'push' | 'prepare' | 'check' | 'operation' | 'pull_requests' | 'create_pr'
export const forgeActions: readonly ForgeAction[] = [
  'workspace', 'profiles', 'remote_head', 'push', 'prepare', 'check', 'operation', 'pull_requests', 'create_pr',
]
export type ForgeArgs = {
  action: ForgeAction
  operation_id?: string
  expected_version?: number
  commit?: string
  recipe?: string
  title?: string
  description?: string
}

const forge = '/usr/local/bin/cicd-cli'
const git = '/usr/bin/git'
const workspaceRoot = '/workspace'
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
}

function list(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) throw new Error('Forge returned no prepared source list')
  return value.map(record)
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
  const { workspace, repository: repositoryId, details, card, response, trackerArgs } = found
  checkSession(details, scope, workspace, taskSource, context.stage)
  const workspaceCli = (action: string, options: string[] = []) =>
    cli(['dev-workspace', action, '--workspace', workspace, ...options])
  if (args.action === 'workspace') return response

  if (args.action === 'operation') {
    return workspaceCli('operation', ['--operation-id', string(args.operation_id, uuid, 'Use the original Forge operation UUID')])
  }
  if (args.action === 'pull_requests') return cli(['pr', 'for-task', ...trackerArgs])
  if (args.action === 'create_pr') {
    const repository = await cli(['repository', 'get', '--id', repositoryId])
    if (repository.exit_code !== 0) return repository
    const metadata = record(JSON.parse(repository.output))
    if (metadata.id !== repositoryId) throw new Error('Forge returned a different repository')
    const name = string(metadata.public_name, /^[\w.-]+\/[\w.-]+$/, 'Forge returned no qualified repository name')
    const title = string(args.title, /^[^\p{Cc}]{1,250}$/u, 'Use a nonempty pull request title')
    return cli(['pr', 'create', '--repo', name, ...trackerArgs, '--title', title,
      `--source-branch=${candidate.slice('refs/heads/'.length)}`, `--target-branch=${base.slice('refs/heads/'.length)}`,
      '--from-file', '-'], args.description ?? '')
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
  if (args.action === 'profiles') return { exit_code: 0, output: JSON.stringify(profile) }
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
    const objects = join(workspaceRoot, relative, '.git', 'objects')
    if (await realpath(objects) !== objects) throw new Error('Forge checkout object directory has changed')
    const isolated = { ...env, GIT_ALTERNATE_OBJECT_DIRECTORIES: objects }
    return await execute([...command, 'push', remote.href, `${commit}:${candidate}`],
      isolated, undefined, signal)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}
