import type { Context } from '@deepseek-ai/cordis'
import type { ToolDefinition, ToolRegistrationOptions, ToolRunContext } from '@deepseek-ai/dsh-tools'
import { afterEach, expect, it, vi } from 'vitest'
import { apply } from '../src/fleet/workflow-tools.mjs'

afterEach(() => vi.unstubAllEnvs())

it('runs only an assigned CLI and keeps its service identity out of other commands and results', async () => {
  const agentId = '11111111-1111-4111-8111-111111111111'
  const trackerToken = 'fixture-tracker-token'
  const workflowToken = 'fixture-workflow-token'
  vi.stubEnv('FLEET_AGENT_ID', agentId)
  vi.stubEnv('TASKTRACKER_TOKEN', trackerToken)
  vi.stubEnv('PROJECT_WORKFLOW_API_TOKEN', workflowToken)
  const tools = new Map<string, { tool: ToolDefinition; options: ToolRegistrationOptions }>()
  const register = (tool: ToolDefinition, options: ToolRegistrationOptions) => {
    tools.set(tool.name, { tool, options })
    return () => { tools.delete(tool.name) }
  }
  const text = vi.fn(() => ({ text: '{}', lossy: false }))
  const spawn = vi.fn(() => ({
    done: Promise.resolve({ exitCode: 0 }),
    collected: { stdout: { readFrom: text } },
  }))
  apply({ tools: { register }, subprocess: { spawn } } as unknown as Context)
  const tracker = tools.get('task_tracker')!
  const workflow = tools.get('project_workflow')!
  const scope = {
    workflow: 'MARKET-3',
    tracker: {
      task_id: '22222222-2222-4222-8222-222222222222',
      project_id: '33333333-3333-4333-8333-333333333333',
      agent_id: agentId,
      assignment_id: '44444444-4444-4444-8444-444444444444',
      execution_id: '55555555-5555-4555-8555-555555555555',
      machine_subject: '66666666-6666-4666-8666-666666666666',
      tracker_instance_id: 'fixture-tracker',
      assignment_version: 7,
    },
  }
  const signal = new AbortController().signal
  const run = (withScope: boolean): ToolRunContext => ({
    signal,
    agent: {
      session: {
        id: 'fleet-run-' + 'a'.repeat(64),
        ownEvents: () => withScope ? [{
          type: 'agent/inbox/spliced',
          data: { target: 'next-turn', inserted: [{
            source: { kind: 'user', fleetRun: { deploymentId: agentId, taskScope: scope } },
          }] },
        }] : [],
      },
    },
  }) as unknown as ToolRunContext
  await expect(tracker.tool.execute({ action: 'context' }, run(false))).rejects.toThrow('No Fleet task assignment')
  expect(spawn).not.toHaveBeenCalled()
  const pmContext = { stage: 'Draft', assignment: { ...scope.tracker, version: 7 } }
  text.mockReturnValueOnce({ text: JSON.stringify(pmContext), lossy: false })
  await tracker.tool.execute({ action: 'start', document: '{"idempotency_key":"start","fence":{"agent_id":"other"}}' }, run(true))
  const start = spawn.mock.lastCall as unknown as [{
    argv: string[]
    env: Record<string, string>
    stdio: { stdin: { data: string } }
  }]
  expect(start[0].argv).toEqual(['/usr/local/bin/task-tracker', 'sdlc', 'stage', 'start',
    '--task', scope.tracker.task_id, '--from-file', '-'])
  expect(start[0].env).toEqual({ TASKTRACKER_TOKEN: trackerToken })
  expect(JSON.parse(start[0].stdio.stdin.data)).toEqual({
    idempotency_key: 'start',
    fence: {
      kind: 'pm', agent_id: agentId, assignment_id: scope.tracker.assignment_id,
      execution_id: scope.tracker.execution_id, assignment_version: 7,
    },
  })

  text.mockReturnValueOnce({ text: JSON.stringify({
    assignment: { ...scope.tracker, version: 8 },
  }), lossy: false })
  await expect(workflow.tool.execute({ report: '{}', operation_key: 'step', expected_version: 1 }, run(true)))
    .rejects.toThrow('Tracker assignment changed')
  expect(spawn).toHaveBeenCalledTimes(3)
  text.mockReturnValueOnce({ text: workflowToken, lossy: false })
  await expect(workflow.tool.execute({}, run(true))).resolves.toEqual({ exit_code: 0, output: '[credential]' })
  expect(spawn).toHaveBeenLastCalledWith(expect.objectContaining({
    argv: ['/usr/local/bin/project-workflow', '--json', 'step', '--task=MARKET-3'],
    env: { PROJECT_WORKFLOW_API_TOKEN: workflowToken, PROJECT_WORKFLOW_MODE: 'platform' },
  }))

  const leaseId = '77777777-7777-4777-8777-777777777777'
  const current = { stage: 'Analysis', assignment: { ...scope.tracker, version: 7 } }
  const delivery = {
    receipt: {
      task: { task_id: scope.tracker.task_id },
      assignment: { ...scope.tracker, fencing_token: 7, lease_id: leaseId },
      lease: { lease_id: leaseId, version: 3, holder_subject: scope.tracker.machine_subject },
    },
  }
  spawn.mockClear()
  text.mockReturnValueOnce({ text: JSON.stringify(current), lossy: false })
    .mockReturnValueOnce({ text: JSON.stringify(delivery), lossy: false })
  await tracker.tool.execute({ action: 'start', document: '{"idempotency_key":"analysis-start"}' }, run(true))
  expect(spawn).toHaveBeenCalledTimes(3)
  expect(spawn).toHaveBeenNthCalledWith(2, expect.objectContaining({
    argv: ['/usr/local/bin/task-tracker', 'sdlc', 'lifecycle', '--task', scope.tracker.task_id],
    env: { TASKTRACKER_TOKEN: trackerToken },
  }))
  const technicalStart = spawn.mock.lastCall as unknown as typeof start
  expect(JSON.parse(technicalStart[0].stdio.stdin.data)).toEqual({
    idempotency_key: 'analysis-start',
    fence: {
      kind: 'delivery', assignment_id: scope.tracker.assignment_id, execution_id: scope.tracker.execution_id,
      fencing_token: 7, lease_id: leaseId, expected_lease_version: 3,
    },
  })

  const proposal = {
    idempotency_key: 'analysis-result',
    workflow_receipt: { reference: 'workflow-result', sha256: 'a'.repeat(64) },
    result: { role: 'analyst', analysis: { reference: 'analysis.md', sha256: 'b'.repeat(64) } },
  }
  text.mockReturnValueOnce({ text: JSON.stringify(current), lossy: false })
    .mockReturnValueOnce({ text: JSON.stringify(delivery), lossy: false })
  await tracker.tool.execute({ action: 'propose_result', document: JSON.stringify(proposal) }, run(true))
  const proposed = spawn.mock.lastCall as unknown as typeof start
  expect(proposed[0].argv).toEqual(['/usr/local/bin/task-tracker', 'sdlc', 'result', 'propose',
    '--task', scope.tracker.task_id, '--from-file', '-'])
  expect(JSON.parse(proposed[0].stdio.stdin.data)).toEqual({
    ...proposal, fence: {
      assignment_id: scope.tracker.assignment_id, execution_id: scope.tracker.execution_id,
      fencing_token: 7, lease_id: leaseId, expected_lease_version: 3,
    },
  })

  delivery.receipt.assignment.fencing_token = 8
  spawn.mockClear()
  text.mockReturnValueOnce({ text: JSON.stringify(current), lossy: false })
    .mockReturnValueOnce({ text: JSON.stringify(delivery), lossy: false })
  await expect(tracker.tool.execute({ action: 'start', document: '{"idempotency_key":"stale-start"}' }, run(true)))
    .rejects.toThrow('The current Tracker delivery assignment or binding changed')
  expect(spawn).toHaveBeenCalledTimes(2)
})
