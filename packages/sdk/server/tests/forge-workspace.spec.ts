import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { expect, it, vi } from 'vitest'
import { executeForgeWorkspace } from '../src/fleet/forge-workspace.mjs'
import type { FleetTaskScope } from '../src/fleet/task-scope.mjs'
vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs/promises')>()
  return { ...fs, readFile: vi.fn(fs.readFile), realpath: vi.fn(fs.realpath) }
})

it('reads the immutable publication only from the active Developer session and checks the downloaded bytes', async () => {
  const task = '11111111-1111-4111-8111-111111111111'
  const workspace = '22222222-2222-4222-8222-222222222222'
  const repository = '33333333-3333-4333-8333-333333333333'
  const project = '44444444-4444-4444-8444-444444444444'
  const actor = '55555555-5555-4555-8555-555555555555'
  const sessionId = '66666666-6666-4666-8666-666666666666'
  const operationId = '77777777-7777-4777-8777-777777777777'
  const pipelineId = '88888888-8888-4888-8888-888888888888'
  const jobId = '99999999-9999-4999-8999-999999999999'
  const artifactId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
  const attempt = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
  const sha = '1'.repeat(40)
  const hash = '2'.repeat(64)
  const registry = 'registry.example:5000/project/app'
  const image = `${registry}@sha256:${'3'.repeat(64)}`
  const stage = 'Development'
  const scope: FleetTaskScope = { workflow: 'developer', tracker: {
    task_id: task, project_id: project, tracker_instance_id: project, agent_id: actor, assignment_id: actor,
    execution_id: actor, machine_subject: actor, assignment_version: 7, forge_session_id: sessionId,
  } }
  const source = { task_id: task, root_task_id: task, project_id: project, tracker_instance_id: project,
    development_workspace_id: workspace, repository_id: repository, source_hash: '4'.repeat(64),
    candidate_ref: `refs/heads/sdlc/${task}`, base_ref: 'refs/heads/main' }
  const context = { stage, status: 'InProgress', root_task_id: task, source_binding: source }
  const card = { id: workspace, project_id: project, tracker_project_id: project, tracker_instance_id: project,
    repository_id: repository, sources: [{ repository_id: repository, commit: sha }],
    profile: { checks: [{ key: 'publish', executor: 'forge-build', kind: 'build' }] } }
  const session = { id: sessionId, workspace_id: workspace, task_id: task, owner_subject: actor, actor_id: actor,
    ended_at: null, started_at: '2026-01-01T10:00:00Z', machine_assignment: {
      assignment_id: actor, execution_id: actor, agent_id: actor, task_id: task, machine_subject: actor,
      version: 7, stage, source,
    } }
  const operation = { id: operationId, workspace_id: workspace, actor_id: actor, state: 'succeeded',
    created_at: '2026-01-01T10:01:00Z', pipeline_id: pipelineId,
    request: { action: 'check', recipe: 'publish', source_commit: sha } }
  const pipeline = { pipeline: { id: pipelineId, project_id: project, git_ref: sha, status: 'success' },
    plan: { resolved_commit_sha: sha, plan: { jobs: [{ key: 'build', image_publish: {
      repository: registry, published_artifact: 'out/release.json', descriptor_artifact: 'out/build.json',
    } }] } }, stages: [{ id: 'stage', pipeline_id: pipelineId, jobs: [{
      id: jobId, stage_id: 'stage', name: 'build', status: 'success',
    }] }] }
  const bytes = JSON.stringify({ schema: 'forge/published-image/v1', sourceCommit: sha, imageRef: image, descriptorSha256: hash })
  const checksum = createHash('sha256').update(bytes).digest('hex')
  const metadata = [{ id: artifactId, job_id: jobId, attempt_id: attempt, purged_at: null, name: 'out__release.json',
    sha256: checksum, size_bytes: bytes.length }, {
    job_id: jobId, attempt_id: attempt, purged_at: null, name: 'out__build.json', sha256: hash,
  }]

  const reply = (value: unknown) => ({ exit_code: 0, output: JSON.stringify(value) })
  let downloaded: string | undefined
  let returned = bytes
  const execute = vi.fn(async (argv: string[]) => {
    const [entity, action] = argv.slice(3)
    if (entity === 'dev-workspace' && action === 'show') return reply({ workspace: card, session })
    if (entity === 'dev-workspace' && action === 'operation') return reply(operation)
    if (entity === 'pipeline' && action === 'show') return reply(pipeline)
    if (entity === 'artifact' && action === 'list') return reply(metadata)
    if (entity === 'artifact' && action === 'download') {
      expect(argv.slice(3, -1)).toEqual(['artifact', 'download', '--id', artifactId, '--output'])
      downloaded = argv.at(-1)!
      await writeFile(downloaded, returned)
      return reply({ bytes: returned.length })
    }
    throw new Error(`Unexpected Forge arguments ${argv.join(' ')}`)
  })
  const signal = new AbortController().signal
  const read = () => executeForgeWorkspace({ action: 'publication', operation_id: operationId }, scope, context, 'key', signal, execute)

  operation.created_at = '2026-01-01T09:59:00Z'
  await expect(read()).rejects.toThrow('current Developer session')
  expect(execute.mock.calls.flat(2)).not.toContain('download')

  operation.created_at = '2026-01-01T10:01:00Z'
  await expect(read()).resolves.toEqual(reply({ operation_id: operationId, pipeline_id: pipelineId, job_id: jobId,
    artifact_id: artifactId, artifact_sha256: checksum, source_commit: sha, image_ref: image, descriptor_sha256: hash }))
  expect(downloaded && existsSync(downloaded)).toBe(false)

  returned = bytes.replace(sha, '5'.repeat(40))
  await expect(read()).rejects.toThrow('artifact checksum')
  expect(downloaded && existsSync(downloaded)).toBe(false)
})


it('reuses the assigned open PR and returns the verified head from Forge', async () => {
  const task = '11111111-1111-4111-8111-111111111111'
  const workspace = '22222222-2222-4222-8222-222222222222'
  const repository = '33333333-3333-4333-8333-333333333333'
  const project = '44444444-4444-4444-8444-444444444444'
  const actor = '55555555-5555-4555-8555-555555555555'
  const sessionId = '66666666-6666-4666-8666-666666666666'
  const catalogTracker = '77777777-7777-4777-8777-777777777777'
  const pullId = '88888888-8888-4888-8888-888888888888'
  const lifecycleTracker = '99999999-9999-4999-8999-999999999999'
  const head = 'a'.repeat(40)
  const base = 'b'.repeat(40)
  const stage = 'Development'
  const sourceBranch = `sdlc/${task}`
  const scope: FleetTaskScope = { workflow: 'developer', tracker: {
    task_id: task, project_id: project, tracker_instance_id: lifecycleTracker, agent_id: actor, assignment_id: actor,
    execution_id: actor, machine_subject: actor, assignment_version: 7, forge_session_id: sessionId,
  } }
  const source = { task_id: task, root_task_id: task, project_id: project, tracker_instance_id: lifecycleTracker,
    development_workspace_id: workspace, repository_id: repository, source_hash: '4'.repeat(64),
    candidate_ref: `refs/heads/${sourceBranch}`, base_ref: 'refs/heads/main' }
  const context = { stage, status: 'InProgress', root_task_id: task, source_binding: source }
  const card = { id: workspace, project_id: project, tracker_project_id: project,
    tracker_instance_id: catalogTracker, repository_id: repository }
  const session = { id: sessionId, workspace_id: workspace, task_id: task, owner_subject: actor, actor_id: actor,
    ended_at: null, machine_assignment: { assignment_id: actor, execution_id: actor, agent_id: actor,
      task_id: task, machine_subject: actor, version: 7, stage, source } }
  const open = { id: pullId, number: 7, repository_id: repository, primary_tracker_instance_id: catalogTracker,
    primary_task_id: task, source_branch: sourceBranch, target_branch: 'main', status: 'open' }
  const closed = { ...open, id: actor, number: 6, status: 'closed' }
  const items = [closed]
  const reply = (value: unknown) => ({ exit_code: 0, output: JSON.stringify(value) })
  let creates = 0
  let contextId = pullId
  const execute = vi.fn(async (argv: string[]) => {
    const [entity, action] = argv.slice(3)
    if (entity === 'dev-workspace' && action === 'show') return reply({ workspace: card, session })
    if (entity === 'pr' && action === 'for-task') {
      expect(argv.slice(5)).toEqual(['--tracker-instance-id', catalogTracker, '--task-id', task])
      return reply({ items })
    }
    if (entity === 'repository' && action === 'get') return reply({ id: repository, public_name: 'space/repo' })
    if (entity === 'pr' && action === 'create') {
      creates++
      items.push(open)
      return reply(open)
    }
    if (entity === 'pr' && action === 'review-context') {
      expect(argv.slice(5)).toEqual(['--repository-id', repository, '--number', '7'])
      return reply({ pull_request_id: contextId, head_sha: head, base_sha: base })
    }
    throw new Error(`Unexpected Forge arguments ${argv.join(' ')}`)
  })
  const signal = new AbortController().signal
  const create = () => executeForgeWorkspace({ action: 'create_pr', title: 'Update endpoint' }, scope, context, 'key', signal, execute)
  const verified = { ...open, head_sha: head, base_sha: base }
  await expect(create()).resolves.toEqual(reply(verified))
  await expect(create()).resolves.toEqual(reply(verified))
  expect(creates).toBe(1)
  await expect(executeForgeWorkspace({ action: 'pull_requests' }, scope, context, 'key', signal, execute))
    .resolves.toEqual(reply({ items: [closed, verified] }))
  contextId = actor
  await expect(create()).rejects.toThrow('review context differs')
  expect(creates).toBe(1)
})

it('prepares and pushes using the assigned workspace UUID with a shared agent volume', async () => {
  const task = '11111111-1111-4111-8111-111111111111'
  const repository = '33333333-3333-4333-8333-333333333333'
  const project = '44444444-4444-4444-8444-444444444444'
  const actor = '55555555-5555-4555-8555-555555555555'
  const sessionId = '66666666-6666-4666-8666-666666666666'
  const operationId = '77777777-7777-4777-8777-777777777777'
  const commit = '1'.repeat(40)
  const profileHash = '2'.repeat(64)
  const descriptor = { workspaceGitEnv: Object.fromEntries([
    'GIT_CONFIG_COUNT', 'GIT_TERMINAL_PROMPT',
    ...Array.from({ length: 5 }, (_, i) => [`GIT_CONFIG_KEY_${i}`, `GIT_CONFIG_VALUE_${i}`]).flat(),
  ].map(key => [key, 'fixture'])) }

  const fs = await import('node:fs/promises')
  const originalFs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
  vi.mocked(fs.readFile).mockImplementation((async (path, options) => {
    if (path === '/etc/dsh/fleet.json') return JSON.stringify(descriptor)
    return originalFs.readFile(path, options)
  }) as typeof fs.readFile)
  vi.mocked(fs.realpath).mockImplementation((async path => String(path)) as typeof fs.realpath)
  vi.stubEnv('CICD_GIT_ORIGIN', 'https://forge.example')
  try {
    for (const workspace of ['22222222-2222-4222-8222-222222222222', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa']) {
      const scope: FleetTaskScope = { workflow: 'developer', tracker: {
        task_id: task, project_id: project, tracker_instance_id: project, agent_id: actor, assignment_id: actor,
        execution_id: actor, machine_subject: actor, assignment_version: 7, forge_session_id: sessionId,
      } }
      const source = { task_id: task, root_task_id: task, project_id: project, tracker_instance_id: project,
        development_workspace_id: workspace, repository_id: repository, source_hash: '4'.repeat(64),
        candidate_ref: `refs/heads/sdlc/${task}`, base_ref: 'refs/heads/main' }
      const stage = 'Development'
      const context = { stage, status: 'InProgress', root_task_id: task, source_binding: source }
      const card = { id: workspace, project_id: project, tracker_project_id: project, tracker_instance_id: project,
        repository_id: repository, catalog_target_id: project, profile_hash: profileHash,
        sources: [{ key: 'source', repository_id: repository, commit }] }
      const session = { id: sessionId, workspace_id: workspace, task_id: task, owner_subject: actor, actor_id: actor,
        ended_at: null, machine_assignment: { assignment_id: actor, execution_id: actor, agent_id: actor,
          task_id: task, machine_subject: actor, version: 7, stage, source } }
      const profile = { id: project, profile_hash: profileHash, repository_id: repository, repositories: [{
        repository_id: repository, checkout_path: 'source', clone_url: 'https://forge.example/git/project/source.git',
      }] }
      const reply = (value: unknown) => ({ exit_code: 0, output: JSON.stringify(value) })
      const execute = vi.fn(async (argv: string[], env: NodeJS.ProcessEnv | undefined) => {
        const [, action] = argv.slice(3)
        if (action === 'show') return reply({ workspace: card, session })
        if (action === 'profiles') return reply({ items: [profile] })
        if (action === 'prepare') {
          expect(argv[argv.indexOf('--root') + 1]).toBe(`/workspace/${workspace}`)
          return reply({ state: 'succeeded' })
        }
        if (argv.includes('init')) return reply({})
        if (argv.includes('push')) {
          expect(env?.GIT_ALTERNATE_OBJECT_DIRECTORIES).toBe(`/workspace/${workspace}/source/.git/objects`)
          return reply({})
        }
        throw new Error('Unexpected Forge command')
      })
      const signal = new AbortController().signal
      await expect(executeForgeWorkspace({ action: 'prepare', operation_id: operationId, expected_version: 3, commit },
        scope, context, 'key', signal, execute)).resolves.toEqual(reply({ state: 'succeeded' }))
      await expect(executeForgeWorkspace({ action: 'push', commit }, scope, context, 'key', signal, execute)).resolves.toEqual(reply({}))
      expect(execute).toHaveBeenCalledTimes(6)
    }
  } finally {
    vi.unstubAllEnvs()
    vi.mocked(fs.readFile).mockImplementation(originalFs.readFile)
    vi.mocked(fs.realpath).mockImplementation(originalFs.realpath)
  }
})

it('returns failed prepare and check diagnostics only for jobs of the assigned session and supports earlier log pages', async () => {
  const task = '11111111-1111-4111-8111-111111111111'
  const workspace = '22222222-2222-4222-8222-222222222222'
  const repository = '33333333-3333-4333-8333-333333333333'
  const project = '44444444-4444-4444-8444-444444444444'
  const actor = '55555555-5555-4555-8555-555555555555'
  const sessionId = '66666666-6666-4666-8666-666666666666'
  const operationId = '77777777-7777-4777-8777-777777777777'
  const pipelineId = '88888888-8888-4888-8888-888888888888'
  const jobId = '99999999-9999-4999-8999-999999999999'
  const commit = '1'.repeat(40)
  const stage = 'Development'
  const scope: FleetTaskScope = { workflow: 'developer', tracker: {
    task_id: task, project_id: project, tracker_instance_id: project, agent_id: actor, assignment_id: actor,
    execution_id: actor, machine_subject: actor, assignment_version: 7, forge_session_id: sessionId,
  } }
  const source = { task_id: task, root_task_id: task, project_id: project, tracker_instance_id: project,
    development_workspace_id: workspace, repository_id: repository, source_hash: '4'.repeat(64),
    candidate_ref: `refs/heads/sdlc/${task}`, base_ref: 'refs/heads/main' }
  const context = { stage, status: 'InProgress', root_task_id: task, source_binding: source }
  const card = { id: workspace, project_id: project, tracker_project_id: project, tracker_instance_id: project, repository_id: repository }
  const session = { id: sessionId, workspace_id: workspace, task_id: task, owner_subject: actor, actor_id: actor,
    ended_at: null, started_at: '2026-01-01T10:00:00Z', machine_assignment: {
      assignment_id: actor, execution_id: actor, agent_id: actor, task_id: task, machine_subject: actor, version: 7, stage, source,
    } }
  const operation = { id: operationId, workspace_id: workspace, actor_id: actor, state: 'failed',
    created_at: '2026-01-01T10:01:00Z', pipeline_id: pipelineId,
    request: { action: 'check', recipe: 'quality', source_commit: commit } as Record<string, unknown> }
  let waitReply: { exit_code: number; output: string } | undefined
  const pipeline = { pipeline: { id: pipelineId, project_id: project, git_ref: commit, status: 'failed' },
    plan: { resolved_commit_sha: commit }, stages: [{ id: 'stage', pipeline_id: pipelineId, jobs: [
      { id: jobId, stage_id: 'stage', name: 'quality', status: 'failed' },
    ] }] }
  const log = { job_id: jobId, sequence: 10, message: 'format check failed' }
  const attempt = { id: actor, job_id: jobId, attempt_no: 2, status: 'failed', exit_code: 1, error_tail: 'format check failed' }
  let attemptRows = [attempt, { ...attempt, attempt_no: 1, error_tail: 'older failure' }]
  let logRows = [log]
  const reply = (value: unknown) => ({ exit_code: 0, output: JSON.stringify(value) })
  const execute = vi.fn(async (argv: string[], _env: unknown, _input: unknown, execSignal: AbortSignal) => {
    const [entity, action] = argv.slice(3)
    if (entity === 'dev-workspace' && action === 'show') return reply({ workspace: card, session })
    if (entity === 'dev-workspace' && action === 'operation') return reply(operation)
    if (entity === 'dev-workspace' && action === 'wait') {
      expect(execSignal).toBe(signal)
      expect(argv.slice(3)).toEqual(['dev-workspace', 'wait', '--workspace', workspace, '--operation-id', operationId, '--timeout-seconds', '90'])
      if (!waitReply) throw new Error('Unexpected wait')
      return waitReply
    }
    if (entity === 'pipeline' && action === 'show') return reply(pipeline)
    if (entity === 'job' && action === 'attempts') {
      expect(argv.slice(3, 7)).toEqual(['job', 'attempts', '--id', jobId])
      return reply(attemptRows)
    }
    if (entity === 'job' && action === 'logs-page') {
      expect(argv.slice(3, 7)).toEqual(['job', 'logs-page', '--id', jobId])
      if (argv.includes('--before')) expect(argv.at(-1)).toBe('10')
      return reply({ items: logRows, has_more_before: true, total: 15 })
    }
    throw new Error('Unexpected Forge command')
  })
  const signal = new AbortController().signal
  const args = { action: 'operation' as const, operation_id: operationId }
  const result = await executeForgeWorkspace(args, scope, context, 'key', signal, execute)
  expect(JSON.parse(result.output).diagnostics).toEqual({ failed_jobs: [{ id: jobId, name: 'quality' }], job_id: jobId,
    latest_attempt: { id: actor, attempt_no: 2, status: 'failed', exit_code: 1, error_tail: 'format check failed' },
    items: [{ sequence: 10, message: 'format check failed' }], has_more_before: true, total: 15 })
  await expect(executeForgeWorkspace({ ...args, job_id: jobId, before: 10 }, scope, context, 'key', signal, execute)).resolves.toMatchObject({ exit_code: 0 })
  await expect(executeForgeWorkspace({ ...args, job_id: actor }, scope, context, 'key', signal, execute)).rejects.toThrow('outside the failed operation')
  operation.request = { action: 'prepare', sources: [{ repository_id: repository, commit }] }
  logRows = []
  attemptRows = [{ ...attempt, error_tail: 'Pod not admitted' }]
  const prepared = await executeForgeWorkspace(args, scope, context, 'key', signal, execute)
  expect(JSON.parse(prepared.output).diagnostics).toMatchObject({ items: [], latest_attempt: { error_tail: 'Pod not admitted' } })
  attemptRows = [{ ...attempt, job_id: actor }]
  await expect(executeForgeWorkspace(args, scope, context, 'key', signal, execute)).rejects.toThrow('another job')
  operation.request = { action: 'prepare', sources: [{ repository_id: actor, commit }] }
  await expect(executeForgeWorkspace(args, scope, context, 'key', signal, execute)).rejects.toThrow('no assigned source commit')
  operation.created_at = '2026-01-01T09:59:00Z'
  await expect(executeForgeWorkspace(args, scope, context, 'key', signal, execute)).resolves.toEqual(reply(operation))
  await expect(executeForgeWorkspace({ ...args, job_id: jobId }, scope, context, 'key', signal, execute)).rejects.toThrow('current Developer session')
  expect(execute.mock.calls.filter(([argv]) => argv.includes('logs-page'))).toHaveLength(3)
  const wait = { action: 'wait' as const, operation_id: operationId }
  await expect(executeForgeWorkspace(wait, scope, context, 'key', signal, execute)).rejects.toThrow('current Developer session')
  expect(execute.mock.calls.filter(([argv]) => argv.includes('wait'))).toHaveLength(0)
  operation.created_at = '2026-01-01T10:01:00Z'
  operation.request = { action: 'prepare', sources: [{ repository_id: repository, commit }] }
  operation.state = 'running'
  waitReply = reply({ ...operation, state: 'succeeded' })
  await expect(executeForgeWorkspace(wait, scope, context, 'key', signal, execute)).resolves.toEqual(waitReply)
  waitReply = { exit_code: 1, output: `Operation ${operationId} is not yet confirmed` }
  await expect(executeForgeWorkspace(wait, scope, context, 'key', signal, execute)).resolves.toEqual(waitReply)
  waitReply = reply({ ...operation, state: 'failed' })
  attemptRows = [{ ...attempt, error_tail: 'Pod not admitted' }]
  const failed = await executeForgeWorkspace(wait, scope, context, 'key', signal, execute)
  expect(JSON.parse(failed.output).diagnostics.latest_attempt.error_tail).toBe('Pod not admitted')
  waitReply = reply({ ...operation, id: actor, state: 'succeeded' })
  await expect(executeForgeWorkspace(wait, scope, context, 'key', signal, execute)).rejects.toThrow('another operation')
  waitReply = reply({ ...operation, state: 'succeeded', request: { action: 'prepare', sources: [{ repository_id: repository, commit: '2'.repeat(40) }] } })
  await expect(executeForgeWorkspace(wait, scope, context, 'key', signal, execute)).rejects.toThrow('another operation')
  operation.actor_id = jobId
  await expect(executeForgeWorkspace(wait, scope, context, 'key', signal, execute)).rejects.toThrow('current Developer session')
  expect(execute.mock.calls.filter(([argv]) => argv.includes('wait'))).toHaveLength(5)
})
