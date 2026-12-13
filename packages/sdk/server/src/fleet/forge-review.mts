import { mkdtemp, open, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { CommandResult } from './forge-workspace.mjs'
import type { FleetTaskScope } from './task-scope.mjs'

type ReviewAction = 'pull_requests' | 'context' | 'patch' | 'tree' | 'blob' | 'checks' | 'comment' | 'comments'
export const reviewActions: readonly ReviewAction[] = [
  'pull_requests', 'context', 'patch', 'tree', 'blob', 'checks', 'comment', 'comments',
]
export type ReviewArgs = {
  action: ReviewAction
  repository_id?: string
  number?: number
  base_sha?: string
  head_sha?: string
  commit?: string
  path?: string
  offset?: number
  document?: string
  operation_id?: string
}

type ForgeCli = (options: string[], input?: string) => Promise<CommandResult>
const patchPageBytes = 24 * 1024
const sha = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/

function record(value: unknown): Record<string, unknown> {
  if (!value || Array.isArray(value) || typeof value !== 'object') throw new Error('Expected a Forge JSON object')
  return value as Record<string, unknown>
}

function json(result: CommandResult) {
  return record(JSON.parse(result.output))
}

function pathFlag(value: string | undefined) {
  if (value === undefined) return []
  if (!value || /[\p{Cc}]/u.test(value)) throw new Error('Use an exact repository path')
  return [`--path=${value}`]
}

async function patchPage(cli: ForgeCli, options: string[], args: ReviewArgs, offset: number, redact: (text: string) => string) {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-forge-review-'))
  try {
    const path = join(directory, 'pull.patch')
    const fetched = await cli(['pr', 'patch', ...options, '--base-sha', args.base_sha!, '--head-sha', args.head_sha!,
      ...pathFlag(args.path), '--output', path])
    if (fetched.exit_code !== 0) return fetched
    const file = await open(path, 'r')
    try {
      const { size } = await file.stat()
      if (json(fetched).bytes !== size || offset > size) throw new Error('Forge patch size or offset does not match')
      const bytes = Buffer.alloc(Math.min(size - offset, patchPageBytes + 1))
      const read = await file.read(bytes, 0, bytes.length, offset)
      if (read.bytesRead !== bytes.length) throw new Error('Forge patch changed during read')
      let end = Math.min(read.bytesRead, patchPageBytes)
      while (end < read.bytesRead && (bytes[end]! & 0xc0) === 0x80) end--
      const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, end))
      return { exit_code: 0, output: JSON.stringify({ base_sha: args.base_sha, head_sha: args.head_sha,
        path: args.path, offset, total_bytes: size, next_offset: offset + end < size ? offset + end : null, patch: redact(text) }) }
    } finally {
      await file.close()
    }
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

export async function executeForgeReview(
  args: ReviewArgs, scope: FleetTaskScope, context: Record<string, unknown>, cli: ForgeCli, redact: (text: string) => string,
): Promise<CommandResult> {
  if (context.stage !== 'Review' || context.status !== 'InProgress' || scope.tracker.forge_session_id) {
    throw new Error('Forge review requires an active Reviewer assignment')
  }
  const listed = await cli(['pr', 'for-task', '--tracker-instance-id', scope.tracker.tracker_instance_id, '--task-id', scope.tracker.task_id])
  if (listed.exit_code !== 0 || args.action === 'pull_requests') return listed
  if (!args.repository_id || !uuid.test(args.repository_id) || !Number.isSafeInteger(args.number)
    || Number(args.number) < 1 || Number(args.number) > 0x7fff_ffff) {
    throw new Error('Use the Forge repository UUID and pull request number from the assigned task')
  }
  const { items } = json(listed)
  const linked = Array.isArray(items) && items.map(record).find(item =>
    item.repository_id === args.repository_id && item.number === args.number)
  if (!linked) throw new Error('Pull request is outside the assigned Tracker task')
  const pr = ['--repository-id', args.repository_id, '--number', String(args.number)]
  const offset = args.offset ?? 0
  if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('Use a nonnegative offset')
  const page = ['--limit', '100', '--offset', String(offset)]
  if (args.action === 'comments') {
    const operation = args.operation_id
    if (operation !== undefined && !uuid.test(operation)) throw new Error('Use the original Forge comment operation UUID')
    return cli(['pr', 'comments', ...pr, ...page, ...(operation ? ['--operation-id', operation] : [])])
  }
  const pinned = await cli(['pr', 'review-context', ...pr])
  if (pinned.exit_code !== 0) return pinned
  const { pull_request_id: id, base_sha: base, head_sha: head, merge_base: mergeBase } = json(pinned)
  if (id !== linked.id || typeof base !== 'string' || typeof head !== 'string' || !sha.test(base) || !sha.test(head)) {
    throw new Error('Forge review context does not match the linked pull request')
  }
  if (args.action === 'context') return pinned
  if (args.base_sha !== base || args.head_sha !== head) throw new Error('Review revisions changed. Read the current Forge review context.')
  switch (args.action) {
    case 'patch':
      return patchPage(cli, pr, args, offset, redact)
    case 'checks':
      return cli(['pr', 'checks', ...pr, '--head-sha', head, ...page])
    case 'comment': {
      if (!args.document) throw new Error('Use the original Forge comment JSON')
      const body = record(JSON.parse(args.document))
      if (body.base_sha !== base || body.head_sha !== head || typeof body.operation_id !== 'string' || !uuid.test(body.operation_id)) {
        throw new Error('Use a comment operation UUID and both current Forge review SHAs')
      }
      return cli(['pr', 'comment', ...pr, '--from-file', '-'], args.document)
    }
    case 'tree':
    case 'blob': {
      const commit = args.commit
      if (!commit || !sha.test(commit) || ![base, head, mergeBase].includes(commit)) {
        throw new Error('Read source from an exact commit in the current Forge review context')
      }
      const path = pathFlag(args.path)
      if (args.action === 'blob' && !path.length) throw new Error('Use an exact path for the Forge source file')
      const repository = await cli(['repository', 'get', '--id', args.repository_id])
      if (repository.exit_code !== 0) return repository
      const { id: repositoryId, public_name: name } = json(repository)
      if (repositoryId !== args.repository_id || typeof name !== 'string' || !/^[\w.-]+\/[\w.-]+$/.test(name)) {
        throw new Error('Forge returned a different reviewed repository')
      }
      return cli(['repository', args.action, '--repo', name, '--git-ref', commit, ...path, ...(args.action === 'tree' ? page : [])])
    }
  }
}
