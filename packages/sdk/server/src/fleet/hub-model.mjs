import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { dirname, isAbsolute, join } from 'node:path'
import { fleetResearchRun, fleetRunAdmission } from './task-scope.mjs'

export const name = 'fleet-hub-model'
export const inject = ['agents', 'llm']
const modelEndpoint = 'https://fleet-managed-model.invalid/v1'
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
const nil = '00000000-0000-0000-0000-000000000000'

function isUuid(value) {
  return typeof value === 'string' && uuid.test(value) && value !== nil
}

function allowsResearchProfileModel(identity, deploymentId) {
  if (identity.taskScope !== undefined) return false
  if (fleetResearchRun(identity.sessionId, deploymentId) !== undefined) return true
  const [kind, session, agent, ...extra] = identity.sessionId.split(':')
  return kind === 'fleet' && isUuid(session) && agent === deploymentId && extra.length === 0
}

function callbackOrigin(value) {
  if (typeof value !== 'string' || /[\s\p{Cc}\\]/u.test(value)) throw new Error('Invalid Fleet callback origin')
  const url = new URL(value)
  if (!['https:', 'http:'].includes(url.protocol) || (value !== url.origin && value !== url.origin + '/')) {
    throw new Error('Invalid Fleet callback origin')
  }
  return url.origin
}

function requestId(identity, invocation) {
  // The same native request can read the original result across retries and restarts.
  const bytes = createHash('sha256')
    .update(JSON.stringify(['pdlc-dsh-hub-call/v1', identity, invocation])).digest()
  bytes[6] = (bytes[6] & 15) | 128
  bytes[8] = (bytes[8] & 63) | 128
  const hex = bytes.subarray(0, 16).toString('hex')
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-')
}

function completionStream(completion) {
  const choice = completion?.choices?.[0]
  if (completion?.object !== 'chat.completion' || !Array.isArray(completion.choices)
    || completion.choices.length !== 1 || typeof completion.id !== 'string' || typeof completion.model !== 'string'
    || choice?.message?.role !== 'assistant' || !Number.isSafeInteger(choice.index)
    || typeof choice.finish_reason !== 'string' || !choice.finish_reason) {
    throw new Error('Fleet returned an invalid model completion')
  }
  const { message, ...outcome } = choice
  const delta = { ...message }
  if (message.tool_calls !== undefined) {
    if (!Array.isArray(message.tool_calls)) throw new Error('Fleet returned invalid model tool calls')
    delta.tool_calls = message.tool_calls.map((tool, index) => ({ ...tool, index }))
  }
  const chunk = { ...completion, object: 'chat.completion.chunk', choices: [{ ...outcome, delta }] }
  return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
    headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' },
  })
}

function fleetInvocation(payload, model) {
  const { stream, stream_options: _streamOptions, store, max_completion_tokens: _completionLimit,
    max_tokens: _tokenLimit, ...invocation } = payload
  if (stream !== true || (store !== undefined && store !== false)
    || invocation.model !== model || !Array.isArray(invocation.messages)) {
    throw new Error('Invalid Fleet model completion request')
  }
  invocation.messages = invocation.messages.map(message => {
    const { content, ...entry } = message
    if (Array.isArray(content)) {
      if (!content.every(block => block?.type === 'text' && typeof block.text === 'string')) {
        throw new Error('Fleet signed chat requires text content')
      }
      entry.content = content.map(block => block.text).join('\n\n')
    } else {
      entry.content = content
    }
    if (entry.role === 'assistant') {
      // Hub replays typed provider reasoning. The native session retains the raw text.
      delete entry.reasoning_content
      delete entry.reasoning
      delete entry.reasoning_text
    }
    return entry
  })
  // The installed Hub profile owns the output budget. pi-ai adds its own default ceiling.
  return { ...invocation, stream: false }
}

export function createHubModelTransport(descriptor, credential) {
  const { deploymentId, provider, model, revision, hubCallbackOrigin, researchPolicySha256 } = descriptor
  const { generation, token } = credential
  if (!isUuid(deploymentId) || !isUuid(generation) || typeof token !== 'string' || !/^fc_[0-9a-f]{64}$/.test(token)
    || provider !== 'fleet-hub' || typeof model !== 'string' || !model || !/^[0-9a-f]{64}$/.test(revision)) {
    throw new Error('Invalid Fleet signed model configuration')
  }
  const endpoint = `${callbackOrigin(hubCallbackOrigin)}/internal/v1/agents/${deploymentId}/generations/${generation}/hub-calls`
  const matches = request => request.baseURL === modelEndpoint && request.provider === provider && request.model === model
  return {
    matches,
    fetch(request, agent, boundary) {
      if (!matches(request)) throw new Error('Invalid Fleet model route')
      const session = agent?.session
      const admission = session && fleetRunAdmission(session.ownEvents())
      if (!session || session.id !== request.sessionId || !/^fleet-run-[0-9a-f]{64}$/.test(session.id)
        || admission?.identity.deploymentId !== deploymentId || admission?.identity.revision !== revision
        || boundary?.openTurnStartSeq === null || boundary?.openTurnStartSeq === undefined
        || (researchPolicySha256 !== undefined && !allowsResearchProfileModel(admission.identity, deploymentId))) {
        throw new Error('No accepted Fleet model session')
      }
      const nativeRun = session.id
      const identity = [
        deploymentId, generation, nativeRun, boundary.openTurnStartSeq, boundary.lastStepStartSeq, request.purpose ?? null,
      ]
      return async (input, init) => {
        const sdkRequest = new Request(input, init)
        if (sdkRequest.url !== modelEndpoint + '/chat/completions' || sdkRequest.method !== 'POST') {
          throw new Error('Unsupported Fleet model request')
        }
        const invocation = fleetInvocation(await sdkRequest.json(), model)
        const response = await globalThis.fetch(endpoint, {
          method: 'POST',
          redirect: 'error',
          signal: sdkRequest.signal,
          headers: { 'Content-Type': 'application/json', 'X-Fleet-Hub-Callback': token },
          body: JSON.stringify({ request_id: requestId(identity, invocation), native_run_id: nativeRun, invocation }),
        })
        if (!response.ok) {
          await response.body?.cancel()
          return Response.json({ error: { message: 'Fleet model call failed' } }, { status: response.status })
        }
        return completionStream(await response.json())
      }
    },
  }
}

export async function apply(ctx) {
  const descriptorPath = process.env.DSH_FLEET_DESCRIPTOR
  if (!descriptorPath || !isAbsolute(descriptorPath)) throw new Error('Missing Fleet model descriptor path')
  const [descriptor, credential] = await Promise.all([
    readFile(descriptorPath, 'utf8').then(JSON.parse),
    readFile(join(dirname(descriptorPath), 'hub-callback.json'), 'utf8').then(JSON.parse),
  ])
  const transport = createHubModelTransport(descriptor, credential)
  ctx.on('llm-pi-ai/request-headers', (request, headers, next) => {
    const prepared = next()
    if (transport.matches(request)) prepared.set('authorization', 'Bearer INVALID-NONSECRET-FLEET-HUB')
    return prepared
  })
  ctx.on('llm-pi-ai/request-fetch', request => {
    const agent = ctx.agents.currentInitiator()
    return transport.fetch(request, agent, agent && ctx.agents.turnBoundaryOf(agent.session))
  })
  ctx.provide('fleetHubModel', { provider: descriptor.provider, model: descriptor.model })
}
