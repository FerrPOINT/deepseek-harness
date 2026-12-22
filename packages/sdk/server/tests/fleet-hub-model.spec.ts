import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, expect, it, vi } from 'vitest'
import { apply, createHubModelTransport } from '../src/fleet/hub-model.mjs'
import { apply as installResearchTool } from '../src/fleet/research-tool.mjs'

const deploymentId = '00000000-0000-4000-8000-000000000001'
const generation = '00000000-0000-4000-8000-000000000002'
const researchId = '00000000-0000-4000-8000-000000000003'
const nativeRun = 'fleet-run-' + 'a'.repeat(64)
const descriptor = {
  deploymentId, revision: 'b'.repeat(64), provider: 'fleet-hub', model: 'fixture-model',
  hubCallbackOrigin: 'https://fleet.example.test', researchPolicySha256: 'c'.repeat(64),
}
const token = 'fc_' + 'd'.repeat(64)
const request = {
  baseURL: 'https://fleet-managed-model.invalid/v1', provider: descriptor.provider,
  model: descriptor.model, sessionId: nativeRun,
}
const admission = {
  deploymentId, revision: descriptor.revision, sessionId: `fleet-background:${researchId}:${deploymentId}`,
}
const agent = (identity: typeof admission & { taskScope?: unknown } = admission) => ({
  session: {
    id: nativeRun,
    ownEvents: () => [{
      type: 'agent/inbox/spliced', seq: 1, data: { target: 'next-turn', inserted: [{ source: { fleetRun: identity } }] },
    }],
  },
})
const boundary = { openTurnStartSeq: 2, lastStepStartSeq: 4 }
const completion = {
  object: 'chat.completion', id: 'fixture-1', model: descriptor.model, created: 1,
  choices: [{
    index: 0, finish_reason: 'tool_calls', message: { role: 'assistant', content: null, reasoning_content: 'fixture reason',
      tool_calls: [{ id: 'call_fixture', type: 'function', function: { name: 'fleet_research', arguments: '{}' } }],
    },
  }],
  usage: { prompt_tokens: 3, completion_tokens: 6, total_tokens: 9 },
}

function sdkRequest(text = 'fixture', extra: Record<string, unknown> = {}) {
  return new Request(request.baseURL + '/chat/completions', {
    method: 'POST',
    headers: { authorization: 'Bearer SDK_SENTINEL' },
    body: JSON.stringify({
      model: descriptor.model, messages: [
        { role: 'user', content: [{ type: 'text', text }, { type: 'text', text: 'continued' }] },
        { role: 'assistant', content: 'Fixture history', reasoning_content: 'Raw provider reasoning' },
      ],
      stream: true, stream_options: { include_usage: true }, store: false, max_completion_tokens: 65536,
      ...extra,
    }),
  })
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

it('loads the signed callback from the same directory as the selected descriptor', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-fleet-model-'))
  const profile = join(root, 'discussion')
  const selected = join(profile, 'fleet.json')
  const context = new Context()
  try {
    await mkdir(profile)
    await writeFile(join(root, 'hub-callback.json'), JSON.stringify({ generation, token }))
    await writeFile(selected, JSON.stringify(descriptor))
    vi.stubEnv('DSH_FLEET_DESCRIPTOR', selected)
    await expect(apply(context)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(context.get('fleetHubModel')).toBeUndefined()

    await writeFile(join(profile, 'hub-callback.json'), JSON.stringify({ generation, token: 'fc_' + 'e'.repeat(64) }))
    await apply(context)
    expect(context.get('fleetHubModel')).toEqual({ provider: descriptor.provider, model: descriptor.model })
  } finally {
    await rm(root, { force: true, recursive: true })
  }
})

it('uses Fleet immutable inference custody and returns a pi-compatible completion', async () => {
  const calls: { request_id: string; native_run_id: string; invocation: Record<string, unknown> }[] = []
  vi.stubGlobal('fetch', async (input: string, init: RequestInit) => {
    expect(input).toBe(`https://fleet.example.test/internal/v1/agents/${deploymentId}/generations/${generation}/hub-calls`)
    expect(init).toMatchObject({
      method: 'POST', redirect: 'error',
      headers: { 'Content-Type': 'application/json', 'X-Fleet-Hub-Callback': token },
    })
    expect(new Headers(init.headers).get('authorization')).toBeNull()
    calls.push(JSON.parse(String(init.body)))
    return Response.json(completion)
  })
  const transport = createHubModelTransport(descriptor, { generation, token })
  const duringStep = transport.fetch(request, agent(), boundary)
  const response = await duringStep(sdkRequest())
  expect(response.headers.get('content-type')).toBe('text/event-stream')
  const [data, end] = (await response.text()).trim().split('\n\n')
  expect(end).toBe('data: [DONE]')
  const frame = JSON.parse(data!.slice('data: '.length))
  expect(frame).toMatchObject({
    object: 'chat.completion.chunk', usage: completion.usage,
    choices: [{ index: 0, finish_reason: 'tool_calls', delta: {
      role: 'assistant', reasoning_content: 'fixture reason',
      tool_calls: [{ id: 'call_fixture', index: 0, function: { name: 'fleet_research', arguments: '{}' } }],
    } }],
  })
  await duringStep(sdkRequest())
  await duringStep(sdkRequest('revised input'))
  await transport.fetch(request, agent(), { ...boundary, lastStepStartSeq: 7 })(sdkRequest())
  expect(calls[0]).toMatchObject({
    request_id: expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/),
    native_run_id: nativeRun, invocation: { model: descriptor.model, stream: false },
  })
  expect(calls[0]?.invocation).not.toHaveProperty('stream_options')
  expect(calls[0]?.invocation).not.toHaveProperty('max_completion_tokens')
  expect(calls[0]?.invocation).not.toHaveProperty('max_tokens')
  expect(calls[0]?.invocation).not.toHaveProperty('store')
  expect(calls[0]?.invocation.messages).toEqual([
    { role: 'user', content: 'fixture\n\ncontinued' },
    { role: 'assistant', content: 'Fixture history' },
  ])
  expect(calls[0]).toEqual(calls[1])
  expect(new Set(calls.map(call => call.request_id)).size).toBe(3)
})

it('rejects unauthorized and changed identities before HTTP and reports a safe callback error', async () => {
  const fetch = vi.fn(async () => Response.json({ secret: token }, { status: 403 }))
  vi.stubGlobal('fetch', fetch)
  const transport = createHubModelTransport(descriptor, { generation, token })
  expect(() => createHubModelTransport({ ...descriptor, hubCallbackOrigin: 'https://unrelated@fleet.example.test' },
    { generation, token })).toThrow()
  expect(() => transport.fetch(request, agent({ ...admission, revision: 'e'.repeat(64) }), boundary)).toThrow()
  expect(() => transport.fetch(request, agent({ ...admission, sessionId: 'ordinary' }), boundary)).toThrow()
  expect(() => transport.fetch({ ...request, sessionId: nativeRun + 'other' }, agent(), boundary)).toThrow()
  expect(() => transport.fetch(request, undefined, boundary)).toThrow()
  expect(() => transport.fetch(request, agent(), { ...boundary, openTurnStartSeq: null })).toThrow()
  const bound = transport.fetch(request, agent(), boundary)
  await expect(bound(new Request('https://unrelated.example.test', { method: 'POST' }))).rejects.toThrow()
  await expect(bound(sdkRequest('fixture', { store: true }))).rejects.toThrow()
  await expect(bound(sdkRequest('fixture', { messages: [
    { role: 'user', content: [{ type: 'image_url', image_url: { url: 'https://image.example.test' } }] },
  ] }))).rejects.toThrow()
  expect(fetch).not.toHaveBeenCalled()
  const rejected = await bound(sdkRequest())
  expect(rejected.status).toBe(403)
  expect(await rejected.text()).not.toContain(token)
})

it('gives an admitted ordinary chat on a research deployment access to its signed model', async () => {
  const response = { ...completion, choices: [{
    index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'Ordinary reply' },
  }] }
  const fetch = vi.fn(async () => Response.json(response))
  vi.stubGlobal('fetch', fetch)
  const transport = createHubModelTransport(descriptor, { generation, token })
  const sessionId = `fleet:${researchId}:${deploymentId}`
  const chat = { ...admission, sessionId }
  expect(() => transport.fetch(request, agent({ ...chat, sessionId: `fleet:${researchId}:${generation}` }), boundary)).toThrow()
  expect(() => transport.fetch(request, agent({ ...chat, sessionId: `${sessionId}:extra` }), boundary)).toThrow()
  expect(() => transport.fetch(request, agent({ ...chat, taskScope: {} }), boundary)).toThrow()
  expect(fetch).not.toHaveBeenCalled()
  const reply = await transport.fetch(request, agent(chat), boundary)(sdkRequest())
  expect(await reply.text()).toContain('Ordinary reply')
  expect(fetch).toHaveBeenCalledOnce()

  vi.stubEnv('FLEET_AGENT_ID', deploymentId)
  vi.stubEnv('PROJECT_WORKFLOW_API_TOKEN', 'fixture-workflow-token')
  vi.stubEnv('CICD_API_TOKEN', 'fixture-forge-token')
  vi.stubEnv('PDLC_FLEET_CONTROL_TOKEN', 'fixture-fleet-token')
  const toolSchema = { name: 'fleet_research', description: 'Fixture research tool',
    parameters: { type: 'object', additionalProperties: false } }
  const spawn = vi.fn(() => ({
    done: Promise.resolve({ exitCode: 0 }),
    collected: { stdout: { readFrom: () => ({ text: JSON.stringify(toolSchema), lossy: false }) } },
  }))
  const register = vi.fn()
  const guard = vi.fn()
  const toolContext = { subprocess: { spawn }, tools: { register, guard }, on: vi.fn() }
  await installResearchTool(toolContext as unknown as Parameters<typeof installResearchTool>[0])
  const [tool, visibility] = register.mock.calls[0]!
  expect(visibility.when({ agent: agent(chat) })).toBe(false)
  expect(visibility.when({ agent: agent() })).toBe(true)
  expect(guard.mock.calls[0]![0]({ name: 'fleet_research', agent: agent(chat) })).toEqual(expect.any(String))
  await expect(tool.execute({}, { agent: agent(chat), signal: new AbortController().signal }))
    .rejects.toThrow('No Fleet research run for this session')
  expect(spawn).toHaveBeenCalledOnce()
})
