import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const modulePath = process.argv[2]
assert.ok(modulePath, 'Pass the compiled fleet/workflow-tools.mjs artifact')
const { apply } = await import(pathToFileURL(resolve(modulePath)).href)
const deploymentId = '8ce88a09-7515-41fa-9c73-c80976e8843d'
const taskId = 'b7617b73-7856-41cb-92c7-174a35d6fee3'
const endpoint = 'http://agentmemory.agentmemory.svc.cluster.local:3113/memory'
const token = 'synthetic-tracker-credential'
process.env.FLEET_AGENT_ID = deploymentId
process.env.TASKTRACKER_TOKEN = token
process.env.PROJECT_WORKFLOW_API_TOKEN = 'synthetic-workflow-credential'
process.env.PDLC_AGENTMEMORY_URL = endpoint
delete process.env.CICD_API_TOKEN
delete process.env.WIKI_TOKEN

const registrations = new Map()
const calls = []
const hooks = new Map()
let cliResponse = () => `result ${token}`
apply({
  on: (name, handler) => hooks.set(name, handler),
  tools: { register: (tool, options) => registrations.set(tool.name, { tool, options }) },
  subprocess: {
    spawn(spec) {
      calls.push(spec)
      return {
        done: Promise.resolve({ exitCode: 0 }),
        collected: { stdout: { readFrom: () => ({ text: cliResponse(spec), lossy: false }) } },
      }
    },
  },
})

const { tool, options } = registrations.get('task_tracker')
const execution = {
  signal: new AbortController().signal,
  agent: {
    session: {
      id: `fleet-run-${'a'.repeat(64)}`,
      ownEvents: () => [{
        type: 'agent/inbox/spliced',
        data: {
          target: 'next-turn',
          inserted: [{ source: { fleetRun: {
            deploymentId,
            taskScope: {
              workflow: 'SDLC-1',
              tracker: {
                task_id: taskId,
                project_id: '253ca808-c99e-44a7-9425-51f9949aa1c5',
                agent_id: deploymentId,
                assignment_id: 'f4c33541-b411-4fa2-a7f6-6a028734c216',
                execution_id: '9e16796d-5616-4e8d-a5a2-f1b1c53647de',
                machine_subject: '0da4ce08-9151-45f2-9dd4-3a5dbf749581',
                tracker_instance_id: 'tracker-fixture',
                assignment_version: 1,
              },
            },
          } } }],
        },
      }],
    },
  },
}
assert.equal(options.when(execution), true)
const query = 'GET /echo value Unicode'
assert.deepEqual(await tool.execute({ action: 'project_experience', query }, execution),
  { exit_code: 0, output: 'result [credential]' })
assert.deepEqual(calls[0].argv,
  ['/usr/local/bin/task-tracker', 'sdlc', 'project-experience', '--task', taskId, `--query=${query}`])
assert.deepEqual(calls[0].env, { TASKTRACKER_TOKEN: token, PDLC_AGENTMEMORY_URL: endpoint })
assert.equal(options.when({ agent: undefined }), false)
await assert.rejects(tool.execute({ action: 'project_experience', query }, { signal: execution.signal }))
await assert.rejects(tool.execute({ action: 'project_experience', query: ' ' }, execution))
await tool.execute({ action: 'project_experience', query, task_id: 'another-task' }, execution)
assert.deepEqual(calls[1].argv, calls[0].argv)
delete process.env.PDLC_AGENTMEMORY_URL
await assert.rejects(tool.execute({ action: 'project_experience', query }, execution))
assert.equal(calls.length, 2)
const continueTurn = hooks.get('agent/turn-stopping')
assert.equal(typeof continueTurn, 'function')
const originalEvents = execution.agent.session.ownEvents()
const scope = originalEvents[0].data.inserted[0].source.fleetRun.taskScope
const tracker = scope.tracker
const steered = []
const stopping = { ...execution, turn: 1, agent: { ...execution.agent, steer: message => steered.push(message) } }
await continueTurn(stopping)
assert.equal(steered.length, 0)
assert.equal(calls.length, 2)
const report = { interaction_protocol: 'configured-cli-v1', task: scope.workflow,
  business_task_ref: taskId, assignment_ref: tracker.assignment_id, concrete_agent_ref: deploymentId,
  verdict: 'PASS', status: 'active', complete: false, version: 2,
  phase_code: 'SECOND', current_phase_code: 'FIRST', next_phase_code: 'SECOND' }
const events = [...originalEvents,
  { type: 'tool/call', data: { turn: 1, callId: 'report', name: 'project_workflow', arguments: '{"action":"report"}' } },
  { type: 'tool/result', data: { turn: 1, message: { toolCallId: 'report', content: [{ type: 'text', text: JSON.stringify(report) }] } } },
]
stopping.agent.session = { ...execution.agent.session, ownEvents: () => events }
cliResponse = spec => JSON.stringify(spec.argv[0].endsWith('task-tracker')
  ? { stage: 'CustomImplementation', status: 'InProgress', waiting_reason: null, assignment: { ...tracker, version: 1 } }
  : report)
await continueTurn(stopping)
assert.equal(steered.length, 1)
assert.deepEqual(steered[0].source, { kind: 'fleet-workflow-continuation', assignmentId: tracker.assignment_id, version: 2 })
assert.equal(calls.length, 4)
events.push({ type: 'user/message', data: { source: steered[0].source } })
await continueTurn(stopping)
assert.equal(steered.length, 1)
assert.equal(calls.length, 4)
console.log('Native Tracker project experience and Workflow continuation: task scope, credential custody, validation and redaction passed')
