import { createHash } from 'node:crypto'
import { expect, it, vi } from 'vitest'
import { executeForgeDelivery } from '../src/fleet/forge-delivery.mjs'
import type { FleetTaskScope } from '../src/fleet/task-scope.mjs'

it('submits only the accepted immutable publication for the active DevOps session', async () => {
  const task = '11111111-1111-4111-8111-111111111111'
  const workspace = '22222222-2222-4222-8222-222222222222'
  const repository = '33333333-3333-4333-8333-333333333333'
  const pr = '44444444-4444-4444-8444-444444444444'
  const publication = '55555555-5555-4555-8555-555555555555'
  const pipeline = '66666666-6666-4666-8666-666666666666'
  const operation = '77777777-7777-4777-8777-777777777777'
  const project = '88888888-8888-4888-8888-888888888888'
  const actor = '99999999-9999-4999-8999-999999999999'
  const trackerNamespace = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
  const head = 'a'.repeat(40)
  const mergedHead = 'b'.repeat(40)
  const repoName = 'marketplace/example'
  const scope: FleetTaskScope = { workflow: 'devops', tracker: {
    task_id: task, project_id: project, tracker_instance_id: project, agent_id: actor, assignment_id: actor,
    execution_id: actor, machine_subject: actor, assignment_version: 7,
  } }
  const source = { task_id: task, project_id: project, tracker_instance_id: project, development_workspace_id: workspace,
    repository_id: repository, source_hash: 'd'.repeat(64) }
  const candidate = {
    tester: { output: { verdict: 'passed' } }, reviewer: { output: { verdict: 'approved' } }, developer: { result_id: task },
    pulls: [{ repository_id: repository, pull_request_id: pr, head_sha: head, publication_operation_id: publication }],
  }
  const card = { id: workspace, project_id: project, repository_id: repository, tracker_project_id: project,
    tracker_instance_id: trackerNamespace, profile: { checks: [
      { key: 'publish', executor: 'forge-build', kind: 'build' }, { key: 'demo', executor: 'forge-delivery' },
    ] } }
  const session = { workspace_id: workspace, task_id: task, ended_at: null, owner_subject: actor, actor_id: actor,
    started_at: '2026-01-01T10:00:00Z', machine_assignment: {
      assignment_id: actor, execution_id: actor, agent_id: actor, task_id: task, machine_subject: actor, version: 7, stage: 'Deployment',
      source: { ...source },
    } }
  const receipt = { id: operation, workspace_id: workspace, actor_id: actor, state: 'succeeded',
    created_at: '2026-01-01T10:04:00Z',
    request: { action: 'check', recipe: 'demo', source_commit: head, source_pipeline_id: pipeline },
    result: { deploymentObservation: { phase: 'deployed', receipt: { sourceCommit: head, sourcePipelineId: pipeline,
      cluster: 'cluster', namespace: 'namespace', release: 'app' } } } }
  const respond = (value: object) => ({ exit_code: 0, output: JSON.stringify(value) })
  const plan = vi.fn(async () => respond({ body_markdown: 'Ship the accepted artifact to the demo environment.' }))
  let visibleHead = head
  let mergeBase = head
  let prStatus = 'merged'
  let operations: object[] = []
  let component: Record<string, unknown> | undefined
  const pull = () => ({ id: pr, repository_id: repository, number: 2, status: prStatus,
    target_branch: 'main', merge_commit_sha: prStatus === 'merged' ? mergedHead : null })
  const forge = vi.fn(async (options: string[], input?: string) => {
    switch (options[1]) {
      case 'show':
        if (options[0] === 'pipeline') return respond({ pipeline: { id: pipeline, project_id: project, git_ref: head, status: 'success' },
          plan: { resolved_commit_sha: head } })
        return respond({ workspace: card, session })
      case 'for-task': return respond({ items: [pull()] })
      case 'review-context': return respond({ pull_request_id: pr, head_sha: visibleHead })
      case 'get':
        return options[0] === 'repository'
          ? respond({ id: repository, public_name: repoName })
          : { exit_code: 5, output: 'The DevOps assignment cannot read a PR through the repository route.' }
      case 'update': return respond(JSON.parse(input!))
      case 'list': return respond(component ? [component] : [{ id: project, purpose: 'stand', url: 'http://app.namespace.svc.cluster.local:8080',
        kubernetes_target: { cluster: 'cluster', namespace: 'namespace', release: 'app' } }])
      case 'tree': return respond({ items: [{ path: 'README.md' }] })
      case 'blob': return respond({ content: 'deployment instructions' })
      case 'compare':
        return respond({ head: mergedHead, merge_base: mergeBase, total: 0, patch_truncated: false, patch: '' })
      case 'merge':
        prStatus = 'merged'
        return { exit_code: 1, output: 'The merge response was lost.' }
      case 'operations': return respond(operations)
      case 'operation':
        if (options.at(-1) === publication) return respond({ id: publication, workspace_id: workspace, state: 'succeeded', pipeline_id: pipeline,
          request: { action: 'check', recipe: 'publish', source_commit: head } })
        return respond(receipt)
      case 'check': return respond(receipt)
      default: throw new Error(`Unexpected Forge arguments ${options.join(' ')}`)
    }
  })
  const run = (args: Parameters<typeof executeForgeDelivery>[0]) => executeForgeDelivery(args, scope, source, candidate, forge, plan)
  const deploy = { action: 'deploy', operation_id: operation, expected_version: 3, recipe: 'demo' } as const

  await expect(run({ action: 'source_tree' })).resolves.toEqual(respond({ items: [{ path: 'README.md' }] }))
  expect(forge).toHaveBeenLastCalledWith(['repository', 'tree', '--repo', repoName, '--git-ref', head,
    '--limit', '20', '--offset', '0'])
  await expect(run({ action: 'source_blob', path: 'README.md' })).resolves.toEqual(respond({ content: 'deployment instructions' }))
  expect(forge).toHaveBeenLastCalledWith(['repository', 'blob', '--repo', repoName, '--git-ref', head, '--path', 'README.md'])
  await expect(run({ action: 'source_blob', path: '../README.md' })).rejects.toThrow('Invalid repository path')
  expect(forge.mock.calls.every(([options]) => options[1] !== 'merge' && options[1] !== 'check')).toBe(true)
  forge.mockClear()

  candidate.tester.output.verdict = 'rework'
  await expect(run(deploy)).rejects.toThrow('passing Tester')
  candidate.tester.output.verdict = 'passed'
  visibleHead = 'c'.repeat(40)
  await expect(run(deploy)).rejects.toThrow('accepted Developer commit')
  visibleHead = head
  session.machine_assignment.version = 6
  await expect(run(deploy)).rejects.toThrow('current DevOps assignment')
  session.machine_assignment.version = 7
  session.machine_assignment.source.source_hash = 'e'.repeat(64)
  await expect(run(deploy)).rejects.toThrow('current DevOps assignment')
  session.machine_assignment.source.source_hash = source.source_hash
  await expect(run({ ...deploy, recipe: 'publish' })).rejects.toThrow('published Forge delivery profile')
  expect(plan).not.toHaveBeenCalled()
  expect(forge.mock.calls.every(([options]) => options[1] !== 'check')).toBe(true)

  mergeBase = 'c'.repeat(40)
  await expect(run(deploy)).rejects.toThrow('merge content differs')
  mergeBase = head
  prStatus = 'open'
  await expect(run(deploy)).rejects.toThrow('cannot be confirmed')
  expect(forge.mock.calls.every(([options]) => options[1] !== 'merge')).toBe(true)
  forge.mockClear()
  const merged = await run({ action: 'merge' })
  expect(JSON.parse(merged.output) as unknown).toEqual(expect.objectContaining({
    merges: [expect.objectContaining({
      repository_id: repository, pull_request_id: pr, head_sha: head, merge_commit_sha: mergedHead,
    })],
  }))
  expect(forge.mock.calls.filter(([options]) => options[0] === 'pr' && options[1] === 'for-task')).toEqual([
    [['pr', 'for-task', '--tracker-instance-id', trackerNamespace, '--task-id', task]],
    [['pr', 'for-task', '--tracker-instance-id', trackerNamespace, '--task-id', task]],
  ])
  await run({ action: 'merge' })
  expect(forge.mock.calls.filter(([options]) => options[1] === 'merge')).toEqual([
    [['pr', 'merge', '--repo', repoName, '--number', '2']],
  ])
  expect(forge).toHaveBeenCalledWith(['repository', 'compare', '--repo', repoName, '--from', head, '--to', mergedHead])
  plan.mockClear()

  await expect(run(deploy)).resolves.toEqual(respond(receipt))
  expect(forge).toHaveBeenCalledWith(['pr', 'for-task', '--tracker-instance-id', trackerNamespace, '--task-id', task])
  expect(forge).toHaveBeenLastCalledWith(['dev-workspace', 'check', '--workspace', workspace, '--operation-id', operation,
    '--expected-version', '3', '--recipe', 'demo', '--commit', head, '--source-pipeline', pipeline])
  expect(plan).toHaveBeenCalledOnce()
  operations = [receipt]
  forge.mockClear()
  await expect(run({ ...deploy, operation_id: project, expected_version: 4 })).resolves.toEqual(respond(receipt))
  expect(forge).toHaveBeenLastCalledWith(['dev-workspace', 'operation', '--workspace', workspace, '--operation-id', operation])
  expect(forge.mock.calls.every(([options]) => options[1] !== 'check')).toBe(true)
  operations = [receipt, { ...receipt, id: project, created_at: '2026-01-01T10:05:00Z',
    request: { ...receipt.request, source_pipeline_id: project } }]
  forge.mockClear()
  await run({ ...deploy, operation_id: project, expected_version: 5 })
  expect(forge.mock.calls.some(([options]) => options[1] === 'check')).toBe(true)
  await expect(run({ action: 'reconcile', operation_id: operation })).resolves.toEqual(respond(receipt))
  expect(forge).toHaveBeenLastCalledWith(['dev-workspace', 'operation', '--workspace', workspace, '--operation-id', operation])
  const componentId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
  const binding = { stand_environment_id: project, cluster: 'cluster', namespace: 'namespace', release: 'forge-bbbbbbbbbbbb4bbb8bbbbbbbbbbbbbbb' }
  const target = { ...binding, health_service: { name: `${binding.release}-api`, port: 8081 } }
  component = { id: componentId, purpose: 'stand_component', stand_binding: binding, kubernetes_target: target }
  await expect(run({ action: 'configure_environment', environment_id: project, document: JSON.stringify(target) })).rejects.toThrow('assigned repository')
  await expect(run({ action: 'configure_environment', environment_id: componentId, document: JSON.stringify({ ...target, release: 'other' }) })).rejects.toThrow('registered physical stand')
  await expect(run({ action: 'configure_environment', environment_id: componentId, document: JSON.stringify(target) })).resolves.toEqual(respond(target))
  expect(forge).toHaveBeenLastCalledWith(['environment', 'update', '--id', componentId, '--kubernetes-target-file', '-'], JSON.stringify(target))
  component = undefined
  const fetchStand = vi.fn(async (_url: URL) => new Response('{"error":"not_found"}', { status: 404, headers: { 'content-type': 'application/json' } }))
  vi.stubGlobal('fetch', fetchStand)
  try {
    const request = { action: 'runtime_get', operation_id: operation, path: '/not-found' } as const
    await expect(run(request)).resolves.toEqual(respond({ operation_id: operation, environment_id: project, source_commit: head,
      url: 'http://app.namespace.svc.cluster.local:8080/not-found', status: 404, content_type: 'application/json',
      body_bytes: 21, body_sha256: createHash('sha256').update('{"error":"not_found"}').digest('hex'),
      body_truncated: false, body: '{"error":"not_found"}' }))
    expect(fetchStand).toHaveBeenCalledOnce()
    await expect(run({ ...request, path: '//other.example/' })).rejects.toThrow('published stand origin')
    expect(fetchStand).toHaveBeenCalledOnce()
    receipt.result.deploymentObservation.receipt.sourceCommit = 'e'.repeat(40)
    await expect(run(request)).rejects.toThrow('receipt differs')
    expect(fetchStand).toHaveBeenCalledOnce()
    receipt.result.deploymentObservation.receipt.sourceCommit = head
    const asset = 'x'.repeat(80_000)
    fetchStand.mockResolvedValueOnce(new Response(asset, { status: 200, headers: { 'content-type': 'text/javascript' } }))
    // A resumed assignment can verify the exact successful publication without a new rollout.
    session.started_at = '2026-01-01T11:00:00Z'
    const observed = JSON.parse((await run({ ...request, path: '/assets/index.js' })).output)
    expect(observed).toMatchObject({ status: 200, body: asset.slice(0, 32 * 1024), body_bytes: asset.length,
      body_truncated: true, body_sha256: createHash('sha256').update(asset).digest('hex') })
    await expect(run({ action: 'reconcile', operation_id: operation })).rejects.toThrow('accepted deployment')
    component = { id: componentId, purpose: 'stand_component', stand_binding: binding, kubernetes_target: target }
    receipt.result.deploymentObservation.receipt.release = binding.release
    await expect(run(request)).resolves.toEqual(expect.objectContaining({ exit_code: 0 }))
    const componentUrl = fetchStand.mock.calls.at(-1)?.[0] as unknown as URL
    expect(String(componentUrl)).toBe(`http://${binding.release}-api.namespace.svc.cluster.local:8081/not-found`)
    receipt.actor_id = project
    await expect(run(request)).rejects.toThrow('accepted deployment')
    expect(fetchStand).toHaveBeenCalledTimes(3)
  } finally {
    vi.unstubAllGlobals()
  }
  receipt.actor_id = project
  await expect(run({ action: 'reconcile', operation_id: operation })).rejects.toThrow('accepted deployment')
})
