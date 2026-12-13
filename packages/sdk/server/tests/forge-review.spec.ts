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
  const context = { stage: 'Review', status: 'InProgress' }
  const patch = ['a'.repeat(24 * 1024 - 1) + '⇢', 'last line', ''].join('\n')
  const respond = (value: object) => ({ exit_code: 0, output: JSON.stringify(value) })
  const cli = vi.fn(async (options: string[], input?: string) => {
    switch (options[1]) {
      case 'for-task': return respond({ items: [{ id, repository_id: repository, number: 2, status: 'closed' }] })
      case 'review-context': return respond(review)
      case 'patch':
        await writeFile(options.at(-1)!, patch, 'utf8')
        return respond({ bytes: Buffer.byteLength(patch) })
      case 'comment': return respond({ id, ...JSON.parse(input!) })
      default: return respond({ ok: true })
    }
  })
  const run = (args: Parameters<typeof executeForgeReview>[0], stage = context) =>
    executeForgeReview(args, scope, stage, cli, value => value)
  const target = { repository_id: repository, number: 2, ...review }

  await expect(run({ action: 'pull_requests' }, { ...context, stage: 'Development' }))
    .rejects.toThrow('active Reviewer assignment')
  expect(cli).not.toHaveBeenCalled()
  await expect(run({ action: 'context', ...target, number: 3 })).rejects.toThrow('outside the assigned')
  expect(cli).toHaveBeenLastCalledWith(['pr', 'for-task', '--tracker-instance-id', id, '--task-id', task])
  await expect(run({ action: 'checks', ...target, head_sha: '0'.repeat(40) })).rejects.toThrow('revisions changed')

  const first = JSON.parse((await run({ action: 'patch', ...target })).output)
  expect(first.next_offset).toBe(24 * 1024 - 1)
  const second = JSON.parse((await run({ action: 'patch', ...target, offset: first.next_offset })).output)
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
