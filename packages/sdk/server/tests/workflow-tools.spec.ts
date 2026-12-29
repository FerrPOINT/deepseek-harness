import { createHash } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, dirname } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { SubprocessSpawnSpec } from '@deepseek-ai/dsh-subprocess'
import type { ToolDefinition, ToolRegistrationOptions, ToolRunContext } from '@deepseek-ai/dsh-tools'
import { afterEach, expect, it, vi } from 'vitest'
import { apply } from '../src/fleet/workflow-tools.mjs'

afterEach(() => vi.unstubAllEnvs())

it('gives only the admitted creation card the bounded Tracker creation commands', async () => {
  const agentId = '11111111-1111-4111-8111-111111111111'
  const taskId = '22222222-2222-4222-8222-222222222222'
  const creation = { task_id: taskId, project_id: '33333333-3333-4333-8333-333333333333',
    tracker_instance_id: 'fixture-tracker', agent_id: agentId, config_revision: 7 }
  vi.stubEnv('FLEET_AGENT_ID', agentId)
  vi.stubEnv('TASKTRACKER_TOKEN', 'fixture-tracker-token')
  vi.stubEnv('PROJECT_WORKFLOW_API_TOKEN', 'fixture-workflow-token')
  const tools = new Map<string, { tool: ToolDefinition; options: ToolRegistrationOptions }>()
  const spawn = vi.fn((spec: SubprocessSpawnSpec) => {
    if (spec.argv.includes('--input')) {
      expect(JSON.parse(readFileSync(spec.argv.at(-1)!, 'utf8'))).toEqual({ expected_revision: 1, draft: {} })
    }
    if (spec.argv.includes('--file')) {
      expect(readFileSync(spec.argv[spec.argv.indexOf('--file') + 1]!, 'utf8')).toBe('Project material')
    }
    return { done: Promise.resolve({ exitCode: 0 }), collected: {
      stdout: { readFrom: () => ({ text: '{"stage":"Registration"}', lossy: false }) },
      stderr: { readFrom: () => ({ text: '', lossy: false }) },
    } }
  })
  apply({ on: vi.fn(), tools: { register: (tool: ToolDefinition, options: ToolRegistrationOptions) => {
    tools.set(tool.name, { tool, options }); return () => { tools.delete(tool.name) }
  } }, subprocess: { spawn } } as unknown as Context)
  const tool = tools.get('project_creation')!
  const signal = new AbortController().signal
  const run = (scope: unknown): ToolRunContext => ({ signal, agent: { session: {
    id: 'fleet-run-' + 'a'.repeat(64), ownEvents: () => [{ type: 'agent/inbox/spliced', data: {
      target: 'next-turn', inserted: [{ source: { kind: 'user', fleetRun: { deploymentId: agentId, creationScope: scope } } }],
    } }],
  } } }) as unknown as ToolRunContext
  await expect(tool.tool.execute({ action: 'read' }, run(undefined))).rejects.toThrow('No Fleet Project Creation')
  await expect(tool.tool.execute({ action: 'read' }, run({ ...creation, agent_id: creation.project_id }))).rejects.toThrow('Invalid Fleet creation scope')
  expect(spawn).not.toHaveBeenCalled()
  await expect(tool.tool.execute({ action: 'read' }, run(creation))).resolves.toMatchObject({ exit_code: 0 })
  expect(spawn.mock.lastCall?.[0].argv).toEqual(['/usr/local/bin/task-tracker', 'project', 'creation', '--task', taskId, 'read'])
  expect(spawn.mock.lastCall?.[0].env).toEqual({ TASKTRACKER_TOKEN: 'fixture-tracker-token' })
  await tool.tool.execute({ action: 'save_draft', document: JSON.stringify({ expected_revision: 1, draft: {} }) }, run(creation))
  expect(spawn.mock.lastCall?.[0].argv.slice(0, -1)).toEqual(['/usr/local/bin/task-tracker', 'project', 'creation', '--task', taskId, 'save-draft', '--input'])
  const operation = '44444444-4444-4444-8444-444444444444'
  await expect(tool.tool.execute({ action: 'material', operation_id: operation, file_name: '../foreign.md', content: 'Project material' }, run(creation)))
    .rejects.toThrow('file name without path separators')
  await tool.tool.execute({ action: 'material', operation_id: operation, file_name: 'material.md', content: 'Project material' }, run(creation))
  expect(spawn.mock.lastCall?.[0].argv).toEqual(['/usr/local/bin/task-tracker', 'project', 'creation', '--task', taskId, 'material', '--file', expect.stringContaining('material.md'), '--operation-id', operation])
  expect(spawn.mock.lastCall?.[0].env).toEqual({ TASKTRACKER_TOKEN: 'fixture-tracker-token' })
  await expect(tools.get('task_tracker')!.tool.execute({ action: 'context' }, run(creation))).rejects.toThrow('No Fleet task assignment')
  expect(spawn).toHaveBeenCalledTimes(3)
})

it('runs only an assigned CLI and keeps its service identity out of other commands and results', async () => {
  const agentId = '11111111-1111-4111-8111-111111111111'
  const trackerToken = 'fixture-tracker-token'
  const workflowToken = 'fixture-workflow-token'
  const forgeToken = 'fixture-forge-token'
  vi.stubEnv('FLEET_AGENT_ID', agentId)
  vi.stubEnv('TASKTRACKER_TOKEN', trackerToken)
  vi.stubEnv('PROJECT_WORKFLOW_API_TOKEN', workflowToken)
  vi.stubEnv('CICD_API_TOKEN', forgeToken)
  vi.stubEnv('WIKI_TOKEN', 'fixture-wiki-token')
  const tools = new Map<string, { tool: ToolDefinition; options: ToolRegistrationOptions }>()
  const register = (tool: ToolDefinition, options: ToolRegistrationOptions) => {
    tools.set(tool.name, { tool, options })
    return () => { tools.delete(tool.name) }
  }
  const text = vi.fn(() => ({ text: '{}', lossy: false }))
  const originalSpawn = (_spec: SubprocessSpawnSpec) => ({
    done: Promise.resolve({ exitCode: 0 }),
    collected: { stdout: { readFrom: text }, stderr: { readFrom: () => ({ text: '', lossy: false }) } },
  })
  const spawn = vi.fn(originalSpawn)
  apply({ on: vi.fn(), tools: { register }, subprocess: { spawn } } as unknown as Context)
  const tracker = tools.get('task_tracker')!
  const workflow = tools.get('project_workflow')!
  const forge = tools.get('forge_workspace')!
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
  const run = (withScope: boolean, task = scope): ToolRunContext => ({
    signal,
    agent: {
      session: {
        id: 'fleet-run-' + 'a'.repeat(64),
        ownEvents: () => withScope ? [{
          type: 'agent/inbox/spliced',
          data: { target: 'next-turn', inserted: [{
            source: { kind: 'user', fleetRun: { deploymentId: agentId, taskScope: task } },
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
    idempotency_key: `stage-start:${scope.tracker.execution_id}`,
    fence: {
      kind: 'pm', agent_id: agentId, assignment_id: scope.tracker.assignment_id,
      execution_id: scope.tracker.execution_id, assignment_version: 7,
    },
  })

  const report = {
    source: { request: 'Проверить «результат»', decisions: [{ subject: 'criteria', value: [true, null, 2] }] },
    result: { artifacts: [{ name: 'design', content: { text: 'Кавычки "и" перенос\nстроки' } }, { name: 'receipt', content: 'fixture' }], assumptions: ['fixture assumption'] },
    unresolved: [],
  }
  const reportInput = { ...report.source, ...report.result, unresolved: report.unresolved }
  const misplaced = { ...reportInput, artifacts: [{ name: 'design', content: 'fixture', assumptions: [] }] }
  await expect(workflow.tool.execute({ action: 'report', report: misplaced, operation_key: 'bad1', expected_version: 1 }, run(true)))
    .rejects.toThrow(/artifacts/)
  const arrayArtifact = { ...reportInput, artifacts: [{ name: 'list', content: [] }] }
  await expect(workflow.tool.execute({ action: 'report', report: arrayArtifact, operation_key: 'bad2', expected_version: 1 }, run(true)))
    .rejects.toThrow(/content/)
  const missingUnresolved = { ...report.source, ...report.result }
  await expect(workflow.tool.execute({ action: 'report', report: missingUnresolved, operation_key: 'bad3', expected_version: 1 }, run(true)))
    .rejects.toThrow(/unresolved/)
  await expect(workflow.tool.execute({ action: 'report', report, operation_key: 'old', expected_version: 1 }, run(true)))
    .rejects.toThrow(/report/)
  await expect(workflow.tool.execute({}, run(true)))
    .rejects.toThrow(/action/)
  await expect(workflow.tool.execute({ action: 'context', report: reportInput }, run(true)))
    .rejects.toThrow('Report fields require action=report')
  await expect(workflow.tool.execute({ action: 'context', operation_key: 'bad' }, run(true)))
    .rejects.toThrow('Read an operation key using action=receipt')
  await expect(workflow.tool.execute({ action: 'receipt' }, run(true)))
    .rejects.toThrow('Receipt requires the original operation key')
  await expect(workflow.tool.execute({ action: 'report', operation_key: 'bad', expected_version: 1 }, run(true)))
    .rejects.toThrow('Workflow reports require the report')
  await expect(workflow.tool.execute({ action: 'report', report: reportInput, operation_key: 'bad', expected_version: 1, requirements_revision: 1 }, run(true)))
    .rejects.toThrow('Owner confirmation requires the saved requirements revision and hash')
  expect(spawn).toHaveBeenCalledTimes(2)
  expect(workflow.tool.parameters).toMatchObject({ required: expect.arrayContaining(['action']), properties: { report: {
    required: ['request', 'decisions', 'assumptions', 'unresolved', 'artifacts'],
    additionalProperties: false,
    properties: {
      artifacts: { items: { required: ['name', 'content'], properties: { content: { oneOf: [
        { type: 'string' }, { type: 'object', additionalProperties: true },
      ] } } } },
      assumptions: { type: 'array', items: { type: 'string' } },
    },
  } } })

  text.mockReturnValueOnce({ text: JSON.stringify({
    assignment: { ...scope.tracker, version: 8 },
  }), lossy: false })
  await expect(workflow.tool.execute({ action: 'report', report: reportInput, operation_key: 'step', expected_version: 1 }, run(true)))
    .rejects.toThrow('Tracker assignment changed')
  expect(spawn).toHaveBeenCalledTimes(3)
  text.mockReturnValueOnce({ text: workflowToken, lossy: false })
  await expect(workflow.tool.execute({ action: 'context' }, run(true))).resolves.toEqual({ exit_code: 0, output: '[credential]' })
  expect(spawn).toHaveBeenLastCalledWith(expect.objectContaining({
    argv: ['/usr/local/bin/project-workflow', '--json', 'step', '--task=MARKET-3'],
    env: { PROJECT_WORKFLOW_API_TOKEN: workflowToken, PROJECT_WORKFLOW_MODE: 'platform' },
  }))

  const leaseId = '77777777-7777-4777-8777-777777777777'
  const current = { stage: 'Analysis', assignment: { ...scope.tracker, version: 7 } }
  const planning = { ...current, status: 'InProgress' }
  const namespace = { namespace_id: '88888888-6888-4888-8888-888888888888', registry_instance_id: '88888888-9888-4888-8888-888888888888' }
  const sourceId = '77777777-6777-4777-8777-777777777777'
  const forgeInstanceId = '88888888-7777-4888-8888-888888888888'
  const source = { binding: { ...scope.tracker, root_task_id: scope.tracker.task_id,
    repository_id: sourceId, forge_instance_id: forgeInstanceId, namespace, base_ref: 'refs/heads/main' } }
  const sourceRepo = { id: sourceId, forge_instance_id: forgeInstanceId, namespace, public_name: 'fixture/repository' }
  const sourceCommit = 'a'.repeat(40)
  const response = (value: object) => ({ text: JSON.stringify(value), lossy: false })
  // Start uses the current execution even if a stale caller remembers another key.
  text.mockReturnValueOnce(response(pmContext))
  await tracker.tool.execute({ action: 'start' }, run(true))
  const repeatedStart = spawn.mock.lastCall as unknown as typeof start
  expect(JSON.parse(repeatedStart[0].stdio.stdin.data)).toEqual(JSON.parse(start[0].stdio.stdin.data))
  const restarted = { ...scope, tracker: { ...scope.tracker,
    assignment_id: '44444444-4444-4444-8444-444444444445',
    execution_id: '55555555-5555-4555-8555-555555555556', assignment_version: 8 } }
  text.mockReturnValueOnce(response({ stage: 'Draft', assignment: { ...restarted.tracker, version: 8 } }))
  await tracker.tool.execute({ action: 'start', document: JSON.stringify({ idempotency_key: 'start' }) }, run(true, restarted))
  const restartedStart = spawn.mock.lastCall as unknown as typeof start
  expect(JSON.parse(restartedStart[0].stdio.stdin.data)).toEqual({
    idempotency_key: `stage-start:${restarted.tracker.execution_id}`,
    fence: { kind: 'pm', agent_id: agentId, assignment_id: restarted.tracker.assignment_id,
      execution_id: restarted.tracker.execution_id, assignment_version: 8 },
  })
  text.mockReturnValueOnce(response(current))
  await workflow.tool.execute({ action: 'report', report: reportInput, operation_key: 'step-2', expected_version: 2 }, run(true))
  const workflowWrite = spawn.mock.lastCall as unknown as typeof start
  expect(workflowWrite[0].argv).toEqual(['/usr/local/bin/project-workflow', '--json', 'step',
    '--task=MARKET-3', '--report', '-', '--operation-key=step-2', '--expected-version=2'])
  expect(JSON.parse(workflowWrite[0].stdio.stdin.data)).toEqual(report)
  text.mockReturnValueOnce(response(current))
  await workflow.tool.execute({ action: 'report', report: reportInput, operation_key: 'pm-proof',
    expected_version: 3, requirements_revision: 2, requirements_sha256: 'a'.repeat(64) }, run(true))
  const ownerReport = spawn.mock.lastCall as unknown as typeof start
  expect(ownerReport[0].argv).toEqual(['/usr/local/bin/project-workflow', '--json', 'step',
    '--task=MARKET-3', '--report', '-', '--operation-key=pm-proof', '--expected-version=3',
    '--requirements-revision=2', '--requirements-sha256=' + 'a'.repeat(64)])
  expect(JSON.parse(ownerReport[0].stdio.stdin.data)).toEqual(report)
  await workflow.tool.execute({ action: 'receipt', operation_key: 'step-2' }, run(true))
  expect(spawn).toHaveBeenLastCalledWith(expect.objectContaining({
    argv: ['/usr/local/bin/project-workflow', '--json', 'history', '--task=MARKET-3', '--operation-key=step-2'],
    env: { PROJECT_WORKFLOW_API_TOKEN: workflowToken, PROJECT_WORKFLOW_MODE: 'platform' },
  }))
  const commandError = JSON.stringify({ error_code: 'invalid-phase-report', http_status: null, request_id: workflowToken })
  spawn.mockImplementationOnce(() => ({
    done: Promise.resolve({ exitCode: 1 }),
    collected: {
      stdout: { readFrom: vi.fn(() => ({ text: commandError, lossy: false })) },
      stderr: { readFrom: () => ({ text: '', lossy: false }) },
    },
  }))
  await expect(workflow.tool.execute({ action: 'receipt', operation_key: 'step-2' }, run(true))).resolves.toEqual({
    exit_code: 1,
    output: commandError.replace(workflowToken, '[credential]'),
  })

  const forgeSource = tools.get('forge_source')!.tool
  text.mockReturnValueOnce(response(planning)).mockReturnValueOnce(response(source)).mockReturnValueOnce(response(sourceRepo))
    .mockReturnValueOnce(response({ items: [{ sha: sourceCommit }] })).mockReturnValueOnce(response({ content: 'fixture' }))
  await expect(forgeSource.execute({ action: 'blob', commit: sourceCommit, path: 'README.md' }, run(true)))
    .resolves.toEqual({ exit_code: 0, output: JSON.stringify({ content: 'fixture', source: {
      repository_id: sourceId, forge_instance_id: forgeInstanceId, ref: source.binding.base_ref,
      commit: sourceCommit, base_commit: sourceCommit, merge_base: sourceCommit,
    } }) })
  expect(spawn).toHaveBeenLastCalledWith(expect.objectContaining({
    argv: ['/usr/local/bin/cicd-cli', '--output', 'json', 'repository', 'blob', '--repo', sourceRepo.public_name,
      '--git-ref', sourceCommit, '--path', 'README.md'], env: { CICD_API_TOKEN: forgeToken },
  }))
  const historicalCommit = 'b'.repeat(40)
  text.mockReturnValueOnce(response(planning)).mockReturnValueOnce(response(source)).mockReturnValueOnce(response(sourceRepo))
    .mockReturnValueOnce(response({ items: [{ sha: sourceCommit }] }))
    .mockReturnValueOnce(response({ head: sourceCommit, merge_base: historicalCommit }))
    .mockReturnValueOnce(response({ content: 'historical fixture' }))
  await expect(forgeSource.execute({ action: 'blob', commit: historicalCommit, path: 'README.md' }, run(true)))
    .resolves.toEqual({ exit_code: 0, output: JSON.stringify({ content: 'historical fixture', source: {
      repository_id: sourceId, forge_instance_id: forgeInstanceId, ref: source.binding.base_ref,
      commit: historicalCommit, base_commit: sourceCommit, merge_base: historicalCommit,
    } }) })
  expect(spawn).toHaveBeenLastCalledWith(expect.objectContaining({
    argv: ['/usr/local/bin/cicd-cli', '--output', 'json', 'repository', 'blob', '--repo', sourceRepo.public_name,
      '--git-ref', historicalCommit, '--path', 'README.md'], env: { CICD_API_TOKEN: forgeToken },
  }))
  for (const comparison of [{ head: sourceCommit, merge_base: 'c'.repeat(40) }, { head: 'c'.repeat(40), merge_base: historicalCommit }]) {
    text.mockReturnValueOnce(response(planning)).mockReturnValueOnce(response(source)).mockReturnValueOnce(response(sourceRepo))
      .mockReturnValueOnce(response({ items: [{ sha: sourceCommit }] })).mockReturnValueOnce(response(comparison))
    await expect(forgeSource.execute({ action: 'tree', commit: historicalCommit }, run(true)))
      .rejects.toThrow('not a confirmed ancestor')
    expect(spawn).toHaveBeenLastCalledWith(expect.objectContaining({
      argv: ['/usr/local/bin/cicd-cli', '--output', 'json', 'repository', 'compare', '--repo', sourceRepo.public_name,
        '--from', historicalCommit, '--to', sourceCommit], env: { CICD_API_TOKEN: forgeToken },
    }))
  }
  text.mockReturnValueOnce(response(planning)).mockReturnValueOnce(response(source)).mockReturnValueOnce(response(sourceRepo))
    .mockReturnValueOnce(response({ items: [{ sha: sourceCommit }] }))
  await expect(forgeSource.execute({ action: 'tree', commit: 'refs/heads/main' }, run(true))).rejects.toThrow('exact commit')

  text.mockReturnValueOnce(response(planning)).mockReturnValueOnce(response(source))
    .mockReturnValueOnce(response({ ...sourceRepo, namespace: { ...namespace, namespace_id: sourceId } }))
  await expect(forgeSource.execute({ action: 'context' }, run(true))).rejects.toThrow('differs from the Tracker source binding')
  text.mockReturnValueOnce(response(planning)).mockReturnValueOnce(response(source))
    .mockReturnValueOnce(response({ ...sourceRepo, forge_instance_id: sourceId }))
  await expect(forgeSource.execute({ action: 'context' }, run(true))).rejects.toThrow('differs from the Tracker source binding')

  const profileWorkspace = '77777777-7777-4777-8777-777777777777'
  const profileProject = '77777777-8777-4777-8777-777777777777'
  const profileTarget = '77777777-9777-4777-8777-777777777777'
  const profileHash = 'b'.repeat(64)
  const profileBinding = { binding: { ...source.binding, development_workspace_id: profileWorkspace } }
  const profileCard = { id: profileWorkspace, repository_id: sourceId, tracker_project_id: scope.tracker.project_id,
    tracker_instance_id: namespace.registry_instance_id, project_id: profileProject,
    catalog_target_id: profileTarget, profile_hash: profileHash }
  const chosenProfile = { id: profileTarget, profile_hash: profileHash, repository_id: sourceId, profile: { checks: ['build'] } }
  text.mockReturnValueOnce(response(planning)).mockReturnValueOnce(response(profileBinding)).mockReturnValueOnce(response(sourceRepo))
    .mockReturnValueOnce(response({ workspace: profileCard }))
    .mockReturnValueOnce(response({ items: [{ ...chosenProfile, id: sourceId }, chosenProfile] }))
  await expect(forgeSource.execute({ action: 'profiles' }, run(true)))
    .resolves.toEqual({ exit_code: 0, output: JSON.stringify({ ...chosenProfile, development_workspace_id: profileWorkspace,
      forge_instance_id: forgeInstanceId }) })
  expect(spawn).toHaveBeenLastCalledWith(expect.objectContaining({
    argv: ['/usr/local/bin/cicd-cli', '--output', 'json', 'dev-workspace', 'profiles', '--project', profileProject],
    env: { CICD_API_TOKEN: forgeToken },
  }))
  text.mockReturnValueOnce(response(planning)).mockReturnValueOnce(response(profileBinding)).mockReturnValueOnce(response(sourceRepo))
    .mockReturnValueOnce(response({ workspace: { ...profileCard, tracker_project_id: sourceId } }))
  await expect(forgeSource.execute({ action: 'profiles' }, run(true))).rejects.toThrow('accepted Tracker source')
  text.mockReturnValueOnce(response(planning)).mockReturnValueOnce(response(profileBinding)).mockReturnValueOnce(response(sourceRepo))
    .mockReturnValueOnce(response({ workspace: profileCard }))
    .mockReturnValueOnce(response({ items: [{ ...chosenProfile, profile_hash: 'c'.repeat(64) }] }))
  await expect(forgeSource.execute({ action: 'profiles' }, run(true))).rejects.toThrow('profile changed')
  text.mockReturnValueOnce(response({ ...planning, stage: 'Development' }))
  await expect(forgeSource.execute({ action: 'profiles' }, run(true))).rejects.toThrow('active Analysis or Architecture')

  const profileWorkspace = '77777777-7777-4777-8777-777777777777'
  const profileProject = '77777777-8777-4777-8777-777777777777'
  const profileTarget = '77777777-9777-4777-8777-777777777777'
  const profileHash = 'b'.repeat(64)
  const profileBinding = { binding: { ...source.binding, development_workspace_id: profileWorkspace } }
  const profileCard = { id: profileWorkspace, repository_id: sourceId, tracker_project_id: scope.tracker.project_id,
    tracker_instance_id: namespace.registry_instance_id, project_id: profileProject,
    catalog_target_id: profileTarget, profile_hash: profileHash }
  const chosenProfile = { id: profileTarget, profile_hash: profileHash, repository_id: sourceId, profile: { checks: ['build'] } }
  text.mockReturnValueOnce(response(planning)).mockReturnValueOnce(response(profileBinding))
    .mockReturnValueOnce(response({ workspace: profileCard }))
    .mockReturnValueOnce(response({ items: [{ ...chosenProfile, id: sourceId }, chosenProfile] }))
  await expect(forgeSource.execute({ action: 'profiles' }, run(true)))
    .resolves.toEqual({ exit_code: 0, output: JSON.stringify(chosenProfile) })
  expect(spawn).toHaveBeenLastCalledWith(expect.objectContaining({
    argv: ['/usr/local/bin/cicd-cli', '--output', 'json', 'dev-workspace', 'profiles', '--project', profileProject],
    env: { CICD_API_TOKEN: forgeToken },
  }))
  text.mockReturnValueOnce(response(planning)).mockReturnValueOnce(response(profileBinding))
    .mockReturnValueOnce(response({ workspace: { ...profileCard, tracker_project_id: sourceId } }))
  await expect(forgeSource.execute({ action: 'profiles' }, run(true))).rejects.toThrow('accepted Tracker source')
  text.mockReturnValueOnce(response(planning)).mockReturnValueOnce(response(profileBinding))
    .mockReturnValueOnce(response({ workspace: profileCard }))
    .mockReturnValueOnce(response({ items: [{ ...chosenProfile, profile_hash: 'c'.repeat(64) }] }))
  await expect(forgeSource.execute({ action: 'profiles' }, run(true))).rejects.toThrow('profile changed')
  text.mockReturnValueOnce(response({ ...planning, stage: 'Development' }))
  await expect(forgeSource.execute({ action: 'profiles' }, run(true))).rejects.toThrow('active Analysis or Architecture')

  const profileWorkspace = '77777777-7777-4777-8777-777777777777'
  const profileProject = '77777777-8777-4777-8777-777777777777'
  const profileTarget = '77777777-9777-4777-8777-777777777777'
  const profileHash = 'b'.repeat(64)
  const profileBinding = { binding: { ...source.binding, development_workspace_id: profileWorkspace } }
  const profileCard = { id: profileWorkspace, repository_id: sourceId, tracker_project_id: scope.tracker.project_id,
    tracker_instance_id: namespace.registry_instance_id, project_id: profileProject,
    catalog_target_id: profileTarget, profile_hash: profileHash }
  const chosenProfile = { id: profileTarget, profile_hash: profileHash, repository_id: sourceId, profile: { checks: ['build'] } }
  text.mockReturnValueOnce(response(planning)).mockReturnValueOnce(response(profileBinding))
    .mockReturnValueOnce(response({ workspace: profileCard }))
    .mockReturnValueOnce(response({ items: [{ ...chosenProfile, id: sourceId }, chosenProfile] }))
  await expect(forgeSource.execute({ action: 'profiles' }, run(true)))
    .resolves.toEqual({ exit_code: 0, output: JSON.stringify(chosenProfile) })
  expect(spawn).toHaveBeenLastCalledWith(expect.objectContaining({
    argv: ['/usr/local/bin/cicd-cli', '--output', 'json', 'dev-workspace', 'profiles', '--project', profileProject],
    env: { CICD_API_TOKEN: forgeToken },
  }))
  text.mockReturnValueOnce(response(planning)).mockReturnValueOnce(response(profileBinding))
    .mockReturnValueOnce(response({ workspace: { ...profileCard, tracker_project_id: sourceId } }))
  await expect(forgeSource.execute({ action: 'profiles' }, run(true))).rejects.toThrow('accepted Tracker source')
  text.mockReturnValueOnce(response(planning)).mockReturnValueOnce(response(profileBinding))
    .mockReturnValueOnce(response({ workspace: profileCard }))
    .mockReturnValueOnce(response({ items: [{ ...chosenProfile, profile_hash: 'c'.repeat(64) }] }))
  await expect(forgeSource.execute({ action: 'profiles' }, run(true))).rejects.toThrow('profile changed')
  text.mockReturnValueOnce(response({ ...planning, stage: 'Development' }))
  await expect(forgeSource.execute({ action: 'profiles' }, run(true))).rejects.toThrow('active Analysis or Architecture')

  const deployedChild = {
    task_id: '88888888-8888-4888-8888-888888888888',
    operation_id: '99999999-9999-4999-8999-999999999999',
    repository_name: 'fixture/backend', source_commit: 'e'.repeat(40),
    stand_url: 'http://fixture-stand:8080',
  }
  const verification = { ...planning, stage: 'Verification', status: 'InProgress',
    deployment_verification: { deployments: [deployedChild] } }
  text.mockReturnValueOnce(response(verification))
  await expect(forgeSource.execute({ action: 'context' }, run(true))).resolves.toEqual({
    exit_code: 0, output: JSON.stringify({ deployments: [deployedChild] }),
  })
  const deliveredFile = { action: 'blob', deployment_task_id: deployedChild.task_id,
    commit: deployedChild.source_commit, path: 'docs/contract.md' }
  for (const stage of ['Verification', 'EpicVerification']) {
    text.mockReturnValueOnce(response({ ...verification, stage })).mockReturnValueOnce(response({ content: 'contract' }))
    await expect(forgeSource.execute(deliveredFile, run(true))).resolves.toEqual({ exit_code: 0,
      output: JSON.stringify({ content: 'contract', source: { task_id: deployedChild.task_id,
        operation_id: deployedChild.operation_id, repository: deployedChild.repository_name, commit: deployedChild.source_commit } }) })
    expect(spawn).toHaveBeenLastCalledWith(expect.objectContaining({
      argv: ['/usr/local/bin/cicd-cli', '--output', 'json', 'repository', 'blob', '--repo', deployedChild.repository_name,
        '--git-ref', deployedChild.source_commit, '--path', 'docs/contract.md'], env: { CICD_API_TOKEN: forgeToken },
    }))
  }
  for (const args of [{ ...deliveredFile, commit: sourceCommit }, { ...deliveredFile, deployment_task_id: scope.tracker.task_id }]) {
    text.mockReturnValueOnce(response(verification))
    const callsBefore = spawn.mock.calls.length
    await expect(forgeSource.execute(args, run(true))).rejects.toThrow('exact task and commit')
    expect(spawn.mock.calls.length).toBe(callsBefore + 1)
  }
  text.mockReturnValueOnce(response({ ...verification, status: 'Ready' }))
  await expect(forgeSource.execute(deliveredFile, run(true))).rejects.toThrow('active parent verification')
  text.mockReturnValueOnce(response({ ...verification, deployment_verification: undefined }))
  await expect(forgeSource.execute(deliveredFile, run(true))).rejects.toThrow('confirmed deployments')
  text.mockReturnValueOnce(response(verification))
  await expect(forgeSource.execute({ ...deliveredFile, path: '../secret' }, run(true))).rejects.toThrow('Invalid repository path')
  text.mockReturnValueOnce(response(planning))
  await expect(forgeSource.execute(deliveredFile, run(true))).rejects.toThrow('Deployment task selection requires parent verification')

  const profileWorkspace = '77777777-7777-4777-8777-777777777777'
  const profileProject = '77777777-8777-4777-8777-777777777777'
  const profileTarget = '77777777-9777-4777-8777-777777777777'
  const profileHash = 'b'.repeat(64)
  const profileBinding = { binding: { ...source.binding, development_workspace_id: profileWorkspace } }
  const profileCard = { id: profileWorkspace, repository_id: sourceId, tracker_project_id: scope.tracker.project_id,
    tracker_instance_id: namespace.registry_instance_id, project_id: profileProject,
    catalog_target_id: profileTarget, profile_hash: profileHash }
  const chosenProfile = { id: profileTarget, profile_hash: profileHash, repository_id: sourceId, profile: { checks: ['build'] } }
  text.mockReturnValueOnce(response(planning)).mockReturnValueOnce(response(profileBinding))
    .mockReturnValueOnce(response({ workspace: profileCard }))
    .mockReturnValueOnce(response({ items: [{ ...chosenProfile, id: sourceId }, chosenProfile] }))
  await expect(forgeSource.execute({ action: 'profiles' }, run(true)))
    .resolves.toEqual({ exit_code: 0, output: JSON.stringify(chosenProfile) })
  expect(spawn).toHaveBeenLastCalledWith(expect.objectContaining({
    argv: ['/usr/local/bin/cicd-cli', '--output', 'json', 'dev-workspace', 'profiles', '--project', profileProject],
    env: { CICD_API_TOKEN: forgeToken },
  }))
  text.mockReturnValueOnce(response(planning)).mockReturnValueOnce(response(profileBinding))
    .mockReturnValueOnce(response({ workspace: { ...profileCard, tracker_project_id: sourceId } }))
  await expect(forgeSource.execute({ action: 'profiles' }, run(true))).rejects.toThrow('accepted Tracker source')
  text.mockReturnValueOnce(response(planning)).mockReturnValueOnce(response(profileBinding))
    .mockReturnValueOnce(response({ workspace: profileCard }))
    .mockReturnValueOnce(response({ items: [{ ...chosenProfile, profile_hash: 'c'.repeat(64) }] }))
  await expect(forgeSource.execute({ action: 'profiles' }, run(true))).rejects.toThrow('profile changed')
  text.mockReturnValueOnce(response({ ...planning, stage: 'Development' }))
  await expect(forgeSource.execute({ action: 'profiles' }, run(true))).rejects.toThrow('active Analysis or Architecture')

  const profileWorkspace = '77777777-7777-4777-8777-777777777777'
  const profileProject = '77777777-8777-4777-8777-777777777777'
  const profileTarget = '77777777-9777-4777-8777-777777777777'
  const profileHash = 'b'.repeat(64)
  const profileBinding = { binding: { ...source.binding, development_workspace_id: profileWorkspace } }
  const profileCard = { id: profileWorkspace, repository_id: sourceId, tracker_project_id: scope.tracker.project_id,
    tracker_instance_id: namespace.registry_instance_id, project_id: profileProject,
    catalog_target_id: profileTarget, profile_hash: profileHash }
  const chosenProfile = { id: profileTarget, profile_hash: profileHash, repository_id: sourceId, profile: { checks: ['build'] } }
  text.mockReturnValueOnce(response(planning)).mockReturnValueOnce(response(profileBinding))
    .mockReturnValueOnce(response({ workspace: profileCard }))
    .mockReturnValueOnce(response({ items: [{ ...chosenProfile, id: sourceId }, chosenProfile] }))
  await expect(forgeSource.execute({ action: 'profiles' }, run(true)))
    .resolves.toEqual({ exit_code: 0, output: JSON.stringify(chosenProfile) })
  expect(spawn).toHaveBeenLastCalledWith(expect.objectContaining({
    argv: ['/usr/local/bin/cicd-cli', '--output', 'json', 'dev-workspace', 'profiles', '--project', profileProject],
    env: { CICD_API_TOKEN: forgeToken },
  }))
  text.mockReturnValueOnce(response(planning)).mockReturnValueOnce(response(profileBinding))
    .mockReturnValueOnce(response({ workspace: { ...profileCard, tracker_project_id: sourceId } }))
  await expect(forgeSource.execute({ action: 'profiles' }, run(true))).rejects.toThrow('accepted Tracker source')
  text.mockReturnValueOnce(response(planning)).mockReturnValueOnce(response(profileBinding))
    .mockReturnValueOnce(response({ workspace: profileCard }))
    .mockReturnValueOnce(response({ items: [{ ...chosenProfile, profile_hash: 'c'.repeat(64) }] }))
  await expect(forgeSource.execute({ action: 'profiles' }, run(true))).rejects.toThrow('profile changed')
  text.mockReturnValueOnce(response({ ...planning, stage: 'Development' }))
  await expect(forgeSource.execute({ action: 'profiles' }, run(true))).rejects.toThrow('active Analysis or Architecture')

  const wikiProject = tools.get('wiki_project')!.tool
  text.mockReturnValueOnce(response(planning)).mockReturnValueOnce(response({ spaces: [{ key: 'other', name: 'Other' }] }))
    .mockReturnValueOnce(response({ projects: [{ lifecycle: { project: { project_id: sourceId }, archived: false } }], has_more: false }))
  await expect(wikiProject.execute({}, run(true))).resolves.toEqual({ exit_code: 0,
    output: JSON.stringify({ project_id: scope.tracker.project_id, spaces: [] }) })
  expect(spawn).toHaveBeenLastCalledWith(expect.objectContaining({
    argv: ['/usr/local/bin/wiki', '--output', 'json', 'space', 'project-contexts', 'other', '--limit', '50', '--offset', '0'],
    env: { WIKI_TOKEN: 'fixture-wiki-token' },
  }))

  const delivery = {
    receipt: {
      task: { task_id: scope.tracker.task_id },
      assignment: { ...scope.tracker, fencing_token: 7, lease_id: leaseId },
      binding: { machine_subject: scope.tracker.machine_subject },
      lease: { lease_id: leaseId, version: 3, holder_subject: 'scheduler' },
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
    idempotency_key: `stage-start:${scope.tracker.execution_id}`,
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
  const terminalRef = '6a1078de-7126-4c12-9fe5-d2c36d20bd9e'
  const terminalReceipt = { reference: `workflow-configured-cli:${terminalRef}:42`, sha256: 'c'.repeat(64) }
  const terminalHistory = { task: scope.workflow, assignment_ref: scope.tracker.assignment_id,
    business_task_ref: scope.tracker.task_id, concrete_agent_ref: scope.tracker.agent_id, execution_ref: terminalRef,
    status: 'done', records: [{ history_id: 42, result: { complete: true, execution_ref: terminalRef, workflow_receipt: terminalReceipt } }] }
  text.mockReturnValueOnce(response(current)).mockReturnValueOnce(response(delivery))
    .mockReturnValueOnce(response({ ...terminalHistory, status: 'active' }))
  spawn.mockClear()
  await expect(tracker.tool.execute({ action: 'propose_result', document: JSON.stringify(proposal) }, run(true)))
    .rejects.toThrow('Complete the current Workflow')
  expect(spawn).toHaveBeenCalledTimes(3)
  text.mockReturnValueOnce(response(current)).mockReturnValueOnce(response(delivery))
    .mockReturnValueOnce(response(terminalHistory))
  spawn.mockClear()
  await tracker.tool.execute({ action: 'propose_result', document: JSON.stringify(proposal) }, run(true))
  expect(spawn).toHaveBeenCalledTimes(4)
  expect(spawn.mock.calls[2]![0].argv).toEqual(['/usr/local/bin/project-workflow', '--json', 'history', `--task=${scope.workflow}`, '--n=1'])
  const proposed = spawn.mock.lastCall as unknown as typeof start
  expect(proposed[0].argv).toEqual(['/usr/local/bin/task-tracker', 'sdlc', 'result', 'propose',
    '--task', scope.tracker.task_id, '--from-file', '-'])
  expect(JSON.parse(proposed[0].stdio.stdin.data)).toEqual({
    ...proposal, workflow_receipt: terminalReceipt, idempotency_key: `delivery-result:${scope.tracker.assignment_id}`, fence: {
      assignment_id: scope.tracker.assignment_id, execution_id: scope.tracker.execution_id,
      fencing_token: 7, lease_id: leaseId, expected_lease_version: 3,
    },
  })

  const artifact = { action: 'upload_artifact', file_name: 'analysis.md', content: '# Analysis\nResult in UTF-8: анализ\n' }
  const hash = createHash('sha256').update(artifact.content).digest('hex')
  const artifactId = '88888888-8888-4888-8888-888888888888'
  const saved = {
    id: artifactId, issue_id: scope.tracker.task_id, file_name: artifact.file_name,
    content_type: 'text/markdown', size_bytes: Buffer.byteLength(artifact.content),
    artifact: {
      binding: { assignment_id: scope.tracker.assignment_id, execution_id: scope.tracker.execution_id, role: 'analyst' },
      receipt: { reference: 'tracker-attachment:' + artifactId, sha256: hash },
    },
  }
  spawn.mockClear()
  await expect(tracker.tool.execute(artifact, run(false))).rejects.toThrow('No Fleet task assignment')
  await expect(tracker.tool.execute({ ...artifact, file_name: '../analysis.md' }, run(true))).rejects.toThrow('artifact file name')
  await expect(tracker.tool.execute({ ...artifact, file_name: 'analysis.md.' }, run(true))).rejects.toThrow('artifact file name')
  await expect(tracker.tool.execute({ ...artifact, content: 'я'.repeat(65_537) }, run(true))).rejects.toThrow('artifact content')
  expect(spawn).not.toHaveBeenCalled()
  text.mockReturnValueOnce({ text: JSON.stringify(current), lossy: false })
    .mockReturnValueOnce({ text: JSON.stringify(saved), lossy: false })
  let temporaryFile = ''
  spawn.mockImplementationOnce(spawn.getMockImplementation()!)
    .mockImplementationOnce((spec) => {
      const { argv, env } = spec
      temporaryFile = argv.at(-1)!
      expect(argv.slice(0, -1)).toEqual(['/usr/local/bin/task-tracker', 'attachment', 'upload',
        '--issue', scope.tracker.task_id, '--file'])
      expect(env).toEqual({ TASKTRACKER_TOKEN: trackerToken })
      expect(basename(temporaryFile)).toBe(artifact.file_name)
      expect(readFileSync(temporaryFile, 'utf8')).toBe(artifact.content)
      return originalSpawn(spec)
    })
  await expect(tracker.tool.execute(artifact, run(true))).resolves.toEqual({ exit_code: 0, output: JSON.stringify(saved) })
  expect(existsSync(dirname(temporaryFile))).toBe(false)

  text.mockReturnValueOnce({ text: JSON.stringify(current), lossy: false })
    .mockReturnValueOnce({ text: JSON.stringify({ ...saved, issue_id: 'other-task' }), lossy: false })
  await expect(tracker.tool.execute(artifact, run(true))).rejects.toThrow('Tracker artifact receipt')
  const wrongUpload = spawn.mock.lastCall![0].argv.at(-1)!
  expect(existsSync(dirname(wrongUpload))).toBe(false)

  const previousId = '99999999-9999-4999-8999-999999999999'
  const architecture = { ...current, stage: 'Architecture', previous_result_id: previousId }
  const accept = {
    result_id: previousId, task_id: scope.tracker.task_id, output: { analysis: saved.artifact.receipt },
  }
  const planContent = { source: { analysis_result_id: previousId }, overview: 'Architecture', sections: [] }
  spawn.mockClear()
  await expect(tracker.tool.execute({ action: 'previous_result' }, run(false))).rejects.toThrow('No Fleet task assignment')
  expect(spawn).not.toHaveBeenCalled()
  text.mockReturnValueOnce({ text: JSON.stringify(architecture), lossy: false })
    .mockReturnValueOnce({ text: JSON.stringify(accept), lossy: false })
  await expect(tracker.tool.execute({ action: 'previous_result' }, run(true)))
    .resolves.toEqual({ exit_code: 0, output: JSON.stringify(accept) })
  expect(spawn.mock.lastCall![0].argv).toEqual(['/usr/local/bin/task-tracker', 'sdlc', 'result', 'read',
    '--task', scope.tracker.task_id, '--result', previousId])

  const artifactRead = {
    action: 'read_artifact', artifact_reference: saved.artifact.receipt.reference, artifact_sha256: hash,
  }
  text.mockReturnValueOnce({ text: JSON.stringify(architecture), lossy: false })
    .mockReturnValueOnce({ text: JSON.stringify({ attachments: [{ id: 'another' }], total: 2 }), lossy: false })
    .mockReturnValueOnce({ text: JSON.stringify({ attachments: [saved], total: 2 }), lossy: false })
    .mockReturnValueOnce({ text: '{}', lossy: false })
  spawn.mockClear().mockImplementationOnce(originalSpawn).mockImplementationOnce(originalSpawn).mockImplementationOnce(originalSpawn)
    .mockImplementationOnce((spec) => {
      temporaryFile = spec.argv.at(-1)!
      expect(spec.argv.slice(0, -1)).toEqual(['/usr/local/bin/task-tracker', 'attachment', 'download', artifactId, '--out'])
      expect(spec.env).toEqual({ TASKTRACKER_TOKEN: trackerToken })
      writeFileSync(temporaryFile, artifact.content)
      return originalSpawn(spec)
    })
  await expect(tracker.tool.execute(artifactRead, run(true))).resolves.toEqual({ exit_code: 0, output: JSON.stringify({
    receipt: { reference: saved.artifact.receipt.reference, sha256: hash },
    size_bytes: Buffer.byteLength(artifact.content), content: artifact.content,
  }) })
  expect(existsSync(dirname(temporaryFile))).toBe(false)
  expect(spawn.mock.calls.slice(1, 3).map(([spec]) => spec.argv)).toEqual([0, 1].map(offset =>
    ['/usr/local/bin/task-tracker', 'attachment', 'list', '--issue', scope.tracker.task_id, '--limit', '50', '--offset', String(offset)]))

  text.mockReturnValueOnce({ text: JSON.stringify(architecture), lossy: false })
    .mockReturnValueOnce({ text: JSON.stringify({ attachments: [{ ...saved, issue_id: 'other-task' }], total: 1 }), lossy: false })
  spawn.mockClear()
  await expect(tracker.tool.execute(artifactRead, run(true))).rejects.toThrow('Tracker attachment receipt')
  expect(spawn).toHaveBeenCalledTimes(2)
  text.mockReturnValueOnce({ text: JSON.stringify(architecture), lossy: false })
    .mockReturnValueOnce({ text: JSON.stringify({ attachments: [saved], total: 1 }), lossy: false })
    .mockReturnValueOnce({ text: '{}', lossy: false })
  spawn.mockImplementationOnce(originalSpawn).mockImplementationOnce(originalSpawn).mockImplementationOnce((spec) => {
    temporaryFile = spec.argv.at(-1)!
    writeFileSync(temporaryFile, artifact.content.replace('Analysis', 'Mismatch'))
    return originalSpawn(spec)
  })
  await expect(tracker.tool.execute(artifactRead, run(true))).rejects.toThrow('Tracker attachment checksum')
  expect(existsSync(dirname(temporaryFile))).toBe(false)

  const parentContext = { ...architecture, parent_decomposition: { analysis_artifact: saved.artifact.receipt } }
  text.mockReturnValueOnce(response(parentContext)).mockReturnValueOnce(response({}))
  spawn.mockClear().mockImplementationOnce(originalSpawn).mockImplementationOnce((spec) => {
    temporaryFile = spec.argv.at(-1)!
    expect(spec.argv.slice(0, -1)).toEqual(['/usr/local/bin/task-tracker', 'attachment', 'download', artifactId,
      '--source-task', scope.tracker.task_id, '--out'])
    writeFileSync(temporaryFile, artifact.content)
    return originalSpawn(spec)
  })
  await expect(tracker.tool.execute(artifactRead, run(true))).resolves.toEqual({ exit_code: 0, output: JSON.stringify({
    receipt: { reference: saved.artifact.receipt.reference, sha256: hash },
    size_bytes: Buffer.byteLength(artifact.content), content: artifact.content,
  }) })
  expect(spawn).toHaveBeenCalledTimes(2)
  expect(existsSync(dirname(temporaryFile))).toBe(false)
  text.mockReturnValueOnce(response(parentContext))
  spawn.mockClear()
  await expect(tracker.tool.execute({ ...artifactRead, artifact_sha256: 'a'.repeat(64) }, run(true)))
    .rejects.toThrow('Tracker parent analysis receipt')
  expect(spawn).toHaveBeenCalledTimes(1)

  const questionId = 'c0eb2b09-18fe-4772-ac1a-e2a65f464e2e'
  const cancellation = { expected_question_version: 2, idempotency_key: 'cancel-existing-question' }
  await tracker.tool.execute({ action: 'cancel_question', question_id: questionId,
    document: JSON.stringify({ ...cancellation, fence: { agent_id: 'foreign' } }) }, run(true))
  const cancel = spawn.mock.lastCall as unknown as typeof start
  expect(cancel[0].argv).toEqual(['/usr/local/bin/task-tracker', 'sdlc', 'question', 'cancel',
    '--task', scope.tracker.task_id, '--question-id', questionId, '--from-file', '-'])
  expect(JSON.parse(cancel[0].stdio.stdin.data)).toEqual({ ...cancellation, fence: {
    assignment_id: scope.tracker.assignment_id, execution_id: scope.tracker.execution_id, agent_id: agentId,
    assignment_version: 7,
  } })
  spawn.mockClear()
  await expect(tracker.tool.execute({ action: 'cancel_question', document: JSON.stringify(cancellation) }, run(true)))
    .rejects.toThrow('Use question_id')
  expect(spawn).not.toHaveBeenCalled()

  await tracker.tool.execute({ action: 'read_decomposition' }, run(true))
  expect(spawn.mock.lastCall![0].argv).toEqual(['/usr/local/bin/task-tracker', 'decomposition', 'read', '--task', scope.tracker.task_id])
  const plan = { expected_revision: 3, idempotency_key: 'reuse-original-key', reason: 'Record design', content: planContent }
  text.mockReturnValueOnce({ text: JSON.stringify(architecture), lossy: false })
  await tracker.tool.execute({ action: 'save_decomposition', document: JSON.stringify({ ...plan, fence: { agent_id: 'foreign' } }) }, run(true))
  const save = spawn.mock.lastCall as unknown as typeof start
  expect(save[0].argv).toEqual(['/usr/local/bin/task-tracker', 'decomposition', 'save',
    '--task', scope.tracker.task_id, '--from-file', '-'])
  expect(JSON.parse(save[0].stdio.stdin.data)).toEqual({
    ...plan,
    fence: {
      assignment_id: scope.tracker.assignment_id, execution_id: scope.tracker.execution_id, agent_id: agentId, assignment_version: 7,
    },
  })
  await tracker.tool.execute({ action: 'decomposition_operation', operation_key: plan.idempotency_key }, run(true))
  expect(spawn.mock.lastCall![0].argv).toEqual(['/usr/local/bin/task-tracker', 'decomposition', 'operation',
    '--task', scope.tracker.task_id, `--key=${plan.idempotency_key}`])
  await tracker.tool.execute({ action: 'decomposition_revision', revision: 4 }, run(true))
  expect(spawn.mock.lastCall![0].argv).toEqual(['/usr/local/bin/task-tracker', 'decomposition', 'revision',
    '--task', scope.tracker.task_id, '--revision', '4'])
  text.mockReturnValueOnce({ text: JSON.stringify(current), lossy: false })
  spawn.mockClear()
  await expect(tracker.tool.execute({ action: 'save_decomposition', document: JSON.stringify(plan) }, run(true)))
    .rejects.toThrow('Architecture assignment')
  expect(spawn).toHaveBeenCalledTimes(1)

  delivery.receipt.assignment.fencing_token = 8
  spawn.mockClear()
  text.mockReturnValueOnce({ text: JSON.stringify(current), lossy: false })
    .mockReturnValueOnce({ text: JSON.stringify(delivery), lossy: false })
  await expect(tracker.tool.execute({ action: 'start', document: '{"idempotency_key":"stale-start"}' }, run(true)))
    .rejects.toThrow('The current Tracker delivery assignment or binding changed')
  expect(spawn).toHaveBeenCalledTimes(2)

  delivery.receipt.assignment.fencing_token = 7
  delivery.receipt.binding.machine_subject = '99999999-9999-4999-8999-999999999999'
  spawn.mockClear()
  text.mockReturnValueOnce({ text: JSON.stringify(current), lossy: false })
    .mockReturnValueOnce({ text: JSON.stringify(delivery), lossy: false })
  await expect(tracker.tool.execute({ action: 'start', document: '{"idempotency_key":"foreign-start"}' }, run(true)))
    .rejects.toThrow('The current Tracker delivery assignment or binding changed')
  expect(spawn).toHaveBeenCalledTimes(2)
  spawn.mockClear()
  text.mockReturnValueOnce({ text: JSON.stringify({ ...current, assignment: { ...current.assignment, version: 8 } }), lossy: false })
  await expect(tracker.tool.execute(artifact, run(true))).rejects.toThrow('Tracker assignment changed')
  expect(spawn).toHaveBeenCalledTimes(1)

  const forgeSession = '11111111-2222-4333-8444-555555555555'
  const forgeTrackerInstance = '44444444-2222-4333-8444-555555555555'
  const workspace = '22222222-2222-4333-8444-555555555555'
  const repository = '33333333-2222-4333-8444-555555555555'
  const forgeInstance = '55555555-2222-4333-8444-555555555555'
  const developer = { ...scope, tracker: { ...scope.tracker, forge_session_id: forgeSession } }
  const developerContext = {
    stage: 'Development', status: 'InProgress', root_task_id: scope.tracker.task_id,
    assignment: { ...developer.tracker, version: 7 },
    source_binding: {
      task_id: scope.tracker.task_id, root_task_id: scope.tracker.task_id, project_id: scope.tracker.project_id,
      tracker_instance_id: scope.tracker.tracker_instance_id, development_workspace_id: workspace, repository_id: repository,
      forge_instance_id: forgeInstance, namespace,
      candidate_ref: `refs/heads/sdlc/${scope.tracker.task_id}`, base_ref: 'refs/heads/main', source_hash: 'b'.repeat(64),
    },
  }
  const forgeDetails = {
    workspace: { id: workspace, repository_id: repository, tracker_project_id: scope.tracker.project_id,
      tracker_instance_id: forgeTrackerInstance },
    session: { id: forgeSession, workspace_id: workspace, task_id: scope.tracker.task_id,
      owner_subject: scope.tracker.machine_subject, ended_at: null, machine_assignment: {
        ...scope.tracker, version: 7, stage: 'Development', source: developerContext.source_binding,
      } },
  }
  const review = tools.get('forge_review')!.tool
  const reviewContext = { ...current, stage: 'Review', status: 'InProgress', previous_result_id: repository, source_binding: null }
  const reviewSource = {
    state: 'bound',
    binding: developerContext.source_binding,
    current: { receipt: {
      task: { task_id: scope.tracker.task_id, stage: 'Review', status: 'InProgress', previous_result_id: repository },
      assignment: { ...scope.tracker, fencing_token: 7 },
    } },
  }
  const pullRequests = { items: [{ id: leaseId, repository_id: repository, number: 2, status: 'open' }] }
  spawn.mockClear()
  text.mockReturnValueOnce(response(reviewContext)).mockReturnValueOnce(response(reviewSource))
    .mockReturnValueOnce(response({ workspace: forgeDetails.workspace })).mockReturnValueOnce(response(pullRequests))
  await expect(review.execute({ action: 'pull_requests' }, run(true)))
    .resolves.toEqual({ exit_code: 0, output: JSON.stringify(pullRequests) })
  expect(spawn).toHaveBeenNthCalledWith(2, expect.objectContaining({
    argv: ['/usr/local/bin/task-tracker', 'sdlc', 'source', '--task', scope.tracker.task_id],
    env: { TASKTRACKER_TOKEN: trackerToken },
  }))
  expect(spawn).toHaveBeenLastCalledWith(expect.objectContaining({
    argv: ['/usr/local/bin/cicd-cli', '--output', 'json', 'pr', 'for-task', '--tracker-instance-id', forgeTrackerInstance,
      '--task-id', scope.tracker.task_id], env: { CICD_API_TOKEN: forgeToken },
  }))

  spawn.mockClear()
  const staleSource = { ...reviewSource, current: { receipt: { ...reviewSource.current.receipt,
    assignment: { ...reviewSource.current.receipt.assignment, fencing_token: 8 },
  } } }
  text.mockReturnValueOnce(response(reviewContext)).mockReturnValueOnce(response(staleSource))
  await expect(review.execute({ action: 'pull_requests' }, run(true))).rejects.toThrow('active delivery assignment')
  expect(spawn).toHaveBeenCalledTimes(2)

  spawn.mockClear()
  await expect(forge.tool.execute({ action: 'workspace' }, run(false))).rejects.toThrow('No Fleet task assignment')
  await expect(forge.tool.execute({ action: 'workspace' }, run(true))).rejects.toThrow('No Forge session')
  expect(spawn).not.toHaveBeenCalled()

  text.mockReturnValueOnce({ text: JSON.stringify(developerContext), lossy: false })
    .mockReturnValueOnce({ text: JSON.stringify({ ...forgeDetails, session: { ...forgeDetails.session, id: workspace } }), lossy: false })
  await expect(forge.tool.execute({ action: 'workspace' }, run(true, developer))).rejects.toThrow('Forge workspace or session')
  expect(spawn).toHaveBeenCalledTimes(2)

  const developerProfile = { id: profileTarget, profile_hash: profileHash, repository_id: repository, profile: { checks: ['build'] } }
  const developerRepository = { id: repository, namespace, forge_instance_id: forgeInstance }
  const developerProfileDetails = { ...forgeDetails, workspace: { ...forgeDetails.workspace,
    project_id: profileProject, catalog_target_id: profileTarget, profile_hash: profileHash } }
  text.mockReturnValueOnce(response(developerContext)).mockReturnValueOnce(response(developerProfileDetails))
    .mockReturnValueOnce(response(developerRepository))
    .mockReturnValueOnce(response({ items: [developerProfile] }))
  await expect(forge.tool.execute({ action: 'profiles' }, run(true, developer)))
    .resolves.toEqual({ exit_code: 0, output: JSON.stringify({ ...developerProfile, development_workspace_id: workspace,
      forge_instance_id: forgeInstance }) })
  expect(spawn).toHaveBeenLastCalledWith(expect.objectContaining({
    argv: ['/usr/local/bin/cicd-cli', '--output', 'json', 'dev-workspace', 'profiles', '--project', profileProject],
    env: { CICD_API_TOKEN: forgeToken },
  }))

  const component = { id: profileTarget, purpose: 'stand_component', stand_binding: { release: 'forge-component' } }
  text.mockReturnValueOnce(response(developerContext)).mockReturnValueOnce(response(developerProfileDetails))
    .mockReturnValueOnce(response(developerRepository)).mockReturnValueOnce(response([component]))
  await expect(forge.tool.execute({ action: 'environments' }, run(true, developer)))
    .resolves.toEqual({ exit_code: 0, output: JSON.stringify([component]) })
  expect(spawn).toHaveBeenLastCalledWith(expect.objectContaining({
    argv: ['/usr/local/bin/cicd-cli', '--output', 'json', 'environment', 'list', '--project', profileProject],
    env: { CICD_API_TOKEN: forgeToken },
  }))
  text.mockReturnValueOnce(response(developerContext)).mockReturnValueOnce(response(forgeDetails))
    .mockReturnValueOnce(response(developerRepository))
  await expect(forge.tool.execute({ action: 'workspace' }, run(true, developer)))
    .resolves.toEqual({ exit_code: 0, output: JSON.stringify({ ...forgeDetails, forge_instance_id: forgeInstance }) })
  text.mockReturnValueOnce(response(developerContext)).mockReturnValueOnce(response(developerProfileDetails))
    .mockReturnValueOnce(response({ ...developerRepository, forge_instance_id: repository }))
  await expect(forge.tool.execute({ action: 'profiles' }, run(true, developer)))
    .rejects.toThrow('Forge repository differs from the Tracker source binding')

  const mismatchedForgeSource = { ...forgeDetails, session: { ...forgeDetails.session, machine_assignment: {
    ...forgeDetails.session.machine_assignment, source: { ...developerContext.source_binding, tracker_instance_id: forgeTrackerInstance },
  } } }
  text.mockReturnValueOnce(response(developerContext)).mockReturnValueOnce(response(mismatchedForgeSource))
  await expect(forge.tool.execute({ action: 'workspace' }, run(true, developer))).rejects.toThrow('Forge workspace or session')

  text.mockReturnValueOnce(response(developerContext)).mockReturnValueOnce(response(forgeDetails))
    .mockReturnValueOnce(response({ items: [] }))
  await forge.tool.execute({ action: 'pull_requests' }, run(true, developer))
  expect(spawn).toHaveBeenLastCalledWith(expect.objectContaining({
    argv: ['/usr/local/bin/cicd-cli', '--output', 'json', 'pr', 'for-task', '--tracker-instance-id', forgeTrackerInstance,
      '--task-id', scope.tracker.task_id],
  }))

  text.mockReturnValueOnce({ text: JSON.stringify(developerContext), lossy: false })
    .mockReturnValueOnce({ text: JSON.stringify(forgeDetails), lossy: false })
    .mockReturnValueOnce({ text: forgeToken, lossy: false })
  await expect(forge.tool.execute({ action: 'check', recipe: 'publication', commit: 'a'.repeat(40),
    expected_version: 12, operation_id: repository }, run(true, developer)))
    .resolves.toEqual({ exit_code: 0, output: '[credential]' })
  expect(spawn).toHaveBeenLastCalledWith(expect.objectContaining({
    argv: ['/usr/local/bin/cicd-cli', '--output', 'json', 'dev-workspace', 'check', '--workspace', workspace,
      '--operation-id', repository, '--expected-version', '12', '--recipe', 'publication', '--commit', 'a'.repeat(40)],
    env: { CICD_API_TOKEN: forgeToken },
  }))

  const completion = {
    interaction_protocol: 'configured-cli-v1', task_id: scope.tracker.task_id, root_task_id: scope.tracker.task_id,
    project_id: scope.tracker.project_id, tracker_instance_id: scope.tracker.tracker_instance_id,
    idempotency_key: 'pm-finish', stage: 'Backlog', status: 'Ready',
    fence: { assignment_id: scope.tracker.assignment_id, execution_id: scope.tracker.execution_id,
      agent_id: agentId, assignment_version: 7 },
  }
  spawn.mockClear()
  await expect(tracker.tool.execute({ action: 'completion_operation' }, run(true))).rejects.toThrow('original completion or delivery result key')
  expect(spawn).not.toHaveBeenCalled()
  const original = { idempotency_key: completion.idempotency_key, result: completion }
  text.mockReturnValueOnce({ text: JSON.stringify(original), lossy: false })
  await expect(tracker.tool.execute({ action: 'completion_operation', operation_key: completion.idempotency_key }, run(true)))
    .resolves.toEqual({ exit_code: 0, output: JSON.stringify(original) })
  expect(spawn).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    argv: ['/usr/local/bin/task-tracker', 'sdlc', 'pm', 'completion', 'operation', '--task', scope.tracker.task_id, '--key=pm-finish'],
    env: { TASKTRACKER_TOKEN: trackerToken },
  }))

  const deliveryKey = `delivery-result:${scope.tracker.assignment_id}`
  const deliveryReceipt = {
    task_id: scope.tracker.task_id, assignment_id: scope.tracker.assignment_id,
    execution_id: scope.tracker.execution_id, agent_id: scope.tracker.agent_id,
    producer_subject: scope.tracker.machine_subject,
  }
  spawn.mockClear()
  await expect(tracker.tool.execute({ action: 'completion_operation', operation_key: 'delivery-result:foreign' }, run(true)))
    .rejects.toThrow('assigned execution')
  expect(spawn).not.toHaveBeenCalled()
  text.mockReturnValueOnce({ text: JSON.stringify(deliveryReceipt), lossy: false })
  await expect(tracker.tool.execute({ action: 'completion_operation', operation_key: deliveryKey }, run(true)))
    .resolves.toEqual({ exit_code: 0, output: JSON.stringify(deliveryReceipt) })
  expect(spawn).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    argv: ['/usr/local/bin/task-tracker', 'sdlc', 'result', 'operation', '--task', scope.tracker.task_id, `--key=${deliveryKey}`],
    env: { TASKTRACKER_TOKEN: trackerToken },
  }))
  text.mockReturnValueOnce({ text: JSON.stringify({ ...deliveryReceipt, producer_subject: 'foreign' }), lossy: false })
  await expect(tracker.tool.execute({ action: 'completion_operation', operation_key: deliveryKey }, run(true)))
    .rejects.toThrow('assigned execution')

  const confirmationId = '93b1ac7f-e3ec-46c6-85d8-6ab17d96f409'
  const consent = { id: confirmationId, task_id: scope.tracker.task_id, revision: 2,
    content_hash: 'b'.repeat(64), owner_subject: 'fixture-owner' }
  const consentContext = { ...pmContext, requirement_revision: consent.revision,
    content_hash: consent.content_hash, owner_subject: consent.owner_subject,
    current_confirmation_id: confirmationId }
  spawn.mockClear()
  text.mockReturnValueOnce(response({ ...consentContext, current_confirmation_id: null }))
  await expect(tracker.tool.execute({ action: 'confirmation', revision: 2 }, run(true)))
    .rejects.toThrow('No current owner confirmation')
  expect(spawn).toHaveBeenCalledTimes(1)
  spawn.mockClear()
  text.mockReturnValueOnce(response(consentContext))
  await expect(tracker.tool.execute({ action: 'confirmation', revision: 1 }, run(true)))
    .rejects.toThrow('No current owner confirmation')
  expect(spawn).toHaveBeenCalledTimes(1)
  spawn.mockClear()
  text.mockReturnValueOnce(response({ ...consentContext, assignment: { ...scope.tracker, version: 8 } }))
  await expect(tracker.tool.execute({ action: 'confirmation', revision: 2 }, run(true)))
    .rejects.toThrow('Tracker assignment changed')
  expect(spawn).toHaveBeenCalledTimes(1)
  text.mockReturnValueOnce(response(consentContext)).mockReturnValueOnce(response({ ...consent, id: 'foreign' }))
  await expect(tracker.tool.execute({ action: 'confirmation', revision: 2 }, run(true)))
    .rejects.toThrow('does not match the current Tracker consent')
  spawn.mockClear()
  text.mockReturnValueOnce(response(consentContext)).mockReturnValueOnce(response(consent))
  await expect(tracker.tool.execute({ action: 'confirmation', revision: 2 }, run(true)))
    .resolves.toEqual({ exit_code: 0, output: JSON.stringify(consent) })
  expect(spawn).toHaveBeenCalledTimes(2)
  expect(spawn).toHaveBeenLastCalledWith(expect.objectContaining({
    argv: ['/usr/local/bin/task-tracker', 'sdlc', 'confirmation', 'read', '--task', scope.tracker.task_id, '--revision', '2'],
  }))

  const savedCompletion = { current: completion }
  text.mockReturnValueOnce({ text: JSON.stringify(savedCompletion), lossy: false })
  await expect(tracker.tool.execute({ action: 'read_completion' }, run(true)))
    .resolves.toEqual({ exit_code: 0, output: JSON.stringify(savedCompletion) })
  const foreignCompletion = { ...completion, fence: { ...completion.fence, assignment_version: 6 } }
  text.mockReturnValueOnce({ text: JSON.stringify({ current: foreignCompletion }), lossy: false })
  await expect(tracker.tool.execute({ action: 'read_completion' }, run(true))).rejects.toThrow('assigned execution')
})


it('continues an unfinished accepted technical phase once in the same native turn', async () => {
  const agentId = '11111111-1111-4111-8111-111111111111'
  vi.stubEnv('FLEET_AGENT_ID', agentId)
  vi.stubEnv('TASKTRACKER_TOKEN', 'fixture-tracker-token')
  vi.stubEnv('PROJECT_WORKFLOW_API_TOKEN', 'fixture-workflow-token')
  const task = { workflow: 'SDLC-10', tracker: {
    task_id: '22222222-2222-4222-8222-222222222222', project_id: '33333333-3333-4333-8333-333333333333',
    agent_id: agentId, assignment_id: '44444444-4444-4444-8444-444444444444', execution_id: '55555555-5555-4555-8555-555555555555',
    machine_subject: '66666666-6666-4666-8666-666666666666', tracker_instance_id: 'fixture', assignment_version: 7,
  } }
  const accepted = { interaction_protocol: 'configured-cli-v1', task: task.workflow, business_task_ref: task.tracker.task_id,
    assignment_ref: task.tracker.assignment_id, concrete_agent_ref: agentId, verdict: 'PASS', status: 'active', complete: false,
    version: 2, phase_code: 'SECOND', current_phase_code: 'FIRST', next_phase_code: 'SECOND' }
  const active = { stage: 'Development', status: 'InProgress', waiting_reason: null, assignment: { ...task.tracker, version: 7 } }
  let tracker = active as Record<string, unknown>, workflow = accepted as Record<string, unknown>
  const spawn = vi.fn((spec: SubprocessSpawnSpec) => ({ done: Promise.resolve({ exitCode: 0 }), collected: {
    stdout: { readFrom: () => ({ text: JSON.stringify(spec.argv[0]?.endsWith('task-tracker') ? tracker : workflow), lossy: false }) },
    stderr: { readFrom: () => ({ text: '', lossy: false }) },
  } }))
  const on = vi.fn()
  apply({ on, tools: { register: vi.fn() }, subprocess: { spawn } } as unknown as Context)
  const hook = on.mock.calls.find(([name]) => name === 'agent/turn-stopping')![1]
  const events = (result: Record<string, unknown> = accepted, continued = false) => [
    { type: 'agent/inbox/spliced', data: { target: 'next-turn', inserted: [{ source: { kind: 'user', fleetRun: { deploymentId: agentId, taskScope: task } } }] } },
    { type: 'tool/call', data: { turn: 1, name: 'project_workflow', callId: 'report', arguments: '{"action":"report"}' } },
    { type: 'tool/result', data: { turn: 1, message: { toolCallId: 'report', content: [{ type: 'text', text: JSON.stringify(result) }] } } },
    ...(continued ? [{ type: 'user/message', data: { source: { kind: 'fleet-workflow-continuation', assignmentId: task.tracker.assignment_id, version: 2 } } }] : []),
  ]
  const steer = vi.fn(), signal = new AbortController().signal
  const stop = async (rows: unknown[]) => hook({ turn: 1, signal, agent: { steer, session: {
    id: 'fleet-run-' + 'a'.repeat(64), ownEvents: () => rows,
  } } })
  await stop(events())
  expect(steer).toHaveBeenCalledTimes(1)
  expect(steer.mock.calls[0]![0].source).toEqual({ kind: 'fleet-workflow-continuation', assignmentId: task.tracker.assignment_id, version: 2 })
  expect(spawn).toHaveBeenCalledTimes(2)
  await stop(events(accepted, true))
  await stop(events({ ...accepted, verdict: 'PARTIAL' }))
  await stop(events({ ...accepted, assignment_ref: 'foreign' }))
  await stop(events({ ...accepted, complete: true, status: 'done' }))
  expect(spawn).toHaveBeenCalledTimes(2)
  tracker = { ...active, stage: 'Draft' }; await stop(events())
  tracker = { ...active, waiting_reason: 'critical_business_question_held' }; await stop(events())
  tracker = { ...active, status: 'Ready' }; await stop(events())
  tracker = { ...active, assignment: { ...active.assignment, assignment_id: 'changed' } }; await stop(events())
  tracker = active; workflow = { ...accepted, version: 3 }; await stop(events())
  expect(steer).toHaveBeenCalledTimes(1)
})
