import { writeFile } from 'node:fs/promises'
import { expect, it, vi } from 'vitest'
import { executeForgeReview } from '../src/fleet/forge-review.mjs'
import type { FleetTaskScope } from '../src/fleet/task-scope.mjs'

it('keeps review evidence on the linked PR and revision and reads a complete UTF-8 patch', async () => {
  const task = '11111111-1111-4111-8111-111111111111'
  const repository = '22222222-2222-4222-8222-222222222222'
  const id = '33333333-3333-4333-8333-333333333333'
  const review = { pull_request_id: id, base_sha: 'a'.repeat(40), head_sha: 'b'.repeat(40), merge_base: 'c'.repeat(40) }
  const scope: FleetTaskScope = { workflow: 'SDLC-1', tracker: {
    task_id: task, project_id: id, tracker_instance_id: id, agent_id: id, assignment_id: id,
    execution_id: id, machine_subject: id, assignment_version: 1,
  } }
  const workspace = '55555555-5555-4555-8555-555555555555'
  const trackerNamespace = '77777777-7777-4777-8777-777777777777'
  const source = { task_id: task, project_id: id, tracker_instance_id: id, development_workspace_id: workspace, repository_id: repository }
  const card = { id: workspace, repository_id: repository, tracker_project_id: id, tracker_instance_id: trackerNamespace }
  const context = { stage: 'Review', status: 'InProgress' }
  const patch = ['a'.repeat(24 * 1024 - 1) + '⇢', 'last line', ''].join('\n')
  const respond = (value: object) => ({ exit_code: 0, output: JSON.stringify(value) })
  const cli = vi.fn(async (options: string[], input?: string) => {
    switch (options[1]) {
      case 'show': return respond({ workspace: card })
      case 'for-task': return respond({ items: [{ id, repository_id: repository, number: 2, status: 'closed' }] })
      case 'review-context': return respond(review)
      case 'patch':
        await writeFile(options.at(-1)!, patch, 'utf8')
        return respond({ bytes: Buffer.byteLength(patch) })
      case 'comment': return respond({ id, ...JSON.parse(input!) as Record<string, unknown> })
      default: return respond({ ok: true })
    }
  })
  const run = (args: Parameters<typeof executeForgeReview>[0], stage = context) =>
    executeForgeReview(args, scope, stage, async () => ({ binding: source }), cli, value => value)
  const target = { repository_id: repository, number: 2, ...review }

  await expect(run({ action: 'pull_requests' }, { ...context, stage: 'Development' }))
    .rejects.toThrow('active Reviewer or Tester assignment')
  expect(cli).not.toHaveBeenCalled()
  await expect(run({ action: 'context', ...target, number: 3 })).rejects.toThrow('outside the assigned')
  expect(cli).toHaveBeenLastCalledWith(['pr', 'for-task', '--tracker-instance-id', trackerNamespace, '--task-id', task])
  card.repository_id = id
  await expect(run({ action: 'pull_requests' })).rejects.toThrow('Forge workspace differs from the accepted Tracker source')
  card.repository_id = repository
  await expect(run({ action: 'checks', ...target, head_sha: '0'.repeat(40) })).rejects.toThrow('revisions changed')

  const first = JSON.parse((await run({ action: 'patch', ...target })).output) as { next_offset: number; patch: string }
  expect(first.next_offset).toBe(24 * 1024 - 1)
  const second = JSON.parse((await run({ action: 'patch', ...target, offset: first.next_offset })).output) as {
    next_offset: number | null
    patch: string
  }
  expect(second.next_offset).toBeNull()
  expect(first.patch + second.patch).toBe(patch)

  const comment = { operation_id: task, base_sha: review.base_sha, head_sha: review.head_sha,
    body: 'Clarify the validation rule.', severity: 'P2', anchor: { path: 'example.md', side: 'new', line: 2 } }
  await expect(run({ action: 'comment', ...target, document: JSON.stringify({ ...comment, base_sha: 'd'.repeat(40) }) }))
    .rejects.toThrow('current Forge review SHAs')
  await expect(run({ action: 'comment', ...target, document: JSON.stringify(comment) })).resolves.toEqual(respond({ id, ...comment }))
  expect(cli).toHaveBeenLastCalledWith(
    ['pr', 'comment', '--repository-id', repository, '--number', '2', '--from-file', '-'],
    JSON.stringify(comment),
  )
  await run({ action: 'comments', ...target, operation_id: task })
  expect(cli).toHaveBeenLastCalledWith(
    ['pr', 'comments', '--repository-id', repository, '--number', '2', '--limit', '100', '--offset', '0', '--operation-id', task],
  )
})

it('gives Tester read-only Forge evidence from the accepted candidate commit and job', async () => {
  const task = '11111111-1111-4111-8111-111111111111'
  const repository = '22222222-2222-4222-8222-222222222222'
  const pr = '33333333-3333-4333-8333-333333333333'
  const pipeline = '44444444-4444-4444-8444-444444444444'
  const stage = '55555555-5555-4555-8555-555555555555'
  const job = '66666666-6666-4666-8666-666666666666'
  const workspace = '77777777-7777-4777-8777-777777777777'
  const trackerNamespace = '88888888-8888-4888-8888-888888888888'
  const source = { task_id: task, project_id: pr, tracker_instance_id: pr, development_workspace_id: workspace, repository_id: repository }
  const card = { id: workspace, repository_id: repository, tracker_project_id: pr, tracker_instance_id: trackerNamespace }
  const scope: FleetTaskScope = { workflow: 'SDLC-1', tracker: {
    task_id: task, project_id: pr, tracker_instance_id: pr, agent_id: pr, assignment_id: pr,
    execution_id: pr, machine_subject: pr, assignment_version: 1,
  } }
  const base = 'a'.repeat(40)
  const head = 'b'.repeat(40)
  const target = { repository_id: repository, number: 2, base_sha: base, head_sha: head }
  const response = (value: object) => ({ exit_code: 0, output: JSON.stringify(value) })
  const details = { pipeline: { id: pipeline, status: 'success' }, plan: { resolved_commit_sha: head },
    stages: [{ id: stage, pipeline_id: pipeline, jobs: [{ id: job, stage_id: stage }] }] }
  const candidate = { reviewer: { verdict: 'approved' }, developer: { result_id: task },
    pulls: [{ repository_id: repository, pull_request_id: pr, head_sha: head }] }
  let visibleHead = head
  let pipelineCommit = head
  let checkCommit = head
  const checkPage = () => ({ items: [{ pipeline_id: pipeline, commit_sha: checkCommit, status: 'success' }], total: 1 })
  const cli = vi.fn(async (options: string[]) => {
    switch (options[1]) {
      case 'for-task': return response({ items: [{ id: pr, repository_id: repository, number: 2 }] })
      case 'review-context': return response({ pull_request_id: pr, base_sha: base, head_sha: visibleHead })
      case 'checks': return response(checkPage())
      case 'show': return options[0] === 'dev-workspace'
        ? response({ workspace: card }) : response({ ...details, plan: { resolved_commit_sha: pipelineCommit } })
      case 'list': return response([{ job_id: job, sha256: 'd'.repeat(64) }])
      default: throw new Error('Unexpected Forge command')
    }
  })
  const run = (args: Parameters<typeof executeForgeReview>[0]) =>
    executeForgeReview(args, scope, { stage: 'Testing', status: 'InProgress' },
      async () => ({ binding: source }), cli, value => value, candidate)
  await expect(run({ action: 'candidate' })).resolves.toEqual(response({ reviewer: candidate.reviewer, developer: candidate.developer }))
  await expect(run({ action: 'comment', ...target })).rejects.toThrow('Only the active Reviewer')
  expect(cli).not.toHaveBeenCalled()
  await expect(run({ action: 'checks', ...target })).resolves.toEqual(response(checkPage()))
  checkCommit = '0'.repeat(40)
  await expect(run({ action: 'checks', ...target })).rejects.toThrow('checks do not match')
  checkCommit = head
  await expect(run({ action: 'pipeline', ...target, pipeline_id: job })).rejects.toThrow('candidate check page')
  await expect(run({ action: 'artifacts', ...target, pipeline_id: pipeline, job_id: stage })).rejects.toThrow('candidate pipeline')
  expect(cli.mock.calls.some(([options]) => options[0] === 'artifact')).toBe(false)
  await expect(run({ action: 'artifacts', ...target, pipeline_id: pipeline, job_id: job }))
    .resolves.toEqual(response([{ job_id: job, sha256: 'd'.repeat(64) }]))
  expect(cli).toHaveBeenLastCalledWith(['artifact', 'list', '--job', job])
  pipelineCommit = 'e'.repeat(40)
  await expect(run({ action: 'pipeline', ...target, pipeline_id: pipeline })).rejects.toThrow('pipeline does not match')
  visibleHead = 'f'.repeat(40)
  await expect(run({ action: 'context', ...target })).rejects.toThrow('accepted Developer commit')
})
