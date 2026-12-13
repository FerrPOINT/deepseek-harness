/** Stable Fleet run identity and receipts projected from the native Session log. */

import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import { LLM_FAILURE_CODES, type UserMessage } from '@deepseek-ai/dsh-llm'
import { extractTextContent } from '@deepseek-ai/dsh-llm/message'
import { fleetInteractionRecord, type FleetInteraction, type FleetInteractionRecord } from './fleet-interactions.ts'
import { fleetResearchRun, fleetRunAdmission, fleetTaskScope, type FleetTaskScope } from './fleet/task-scope.mjs'

const prefix = 'fleet-run-'

/** Fleet identity recorded alongside the admitted native input. */
export interface FleetRunIdentity {
  readonly sessionId: string
  readonly deploymentId: string
  readonly revision: string
  readonly requestHash: string
  readonly taskScope?: FleetTaskScope
}

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'fleet-run': { kind: 'user'; fleetRun: FleetRunIdentity }
  }
}

/** Validated admission request with its stable operation key and input. */
export interface FleetRunParams extends FleetRunIdentity {
  readonly key: string
  readonly input: string
}

interface AcceptedFleetRun {
  kind: 'accepted'
  runId: SessionId
  messageId: UserMessage['id']
  replayed: boolean
  sessionId: string
  revision: string
}

/**
 * Derive a stable native Session for an operation in one deployment.
 * @param params - validated request containing the deployment ID and operation key.
 * @returns the reserved Fleet Session ID.
 */
export function fleetRunSessionId(params: FleetRunParams): SessionId {
  const { deploymentId, key } = params
  const hash = createHash('sha256').update(deploymentId).update('\0').update(key).digest('hex')
  return brandString<SessionId>(prefix + hash)
}

/**
 * Recognize the canonical native Fleet run ID.
 * @param value - identifier from the caller or persistence layer.
 * @returns whether the value is a reserved Fleet run ID.
 */
export function isFleetRunId(value: unknown): value is SessionId {
  return typeof value === 'string' && /^fleet-run-[a-f0-9]{64}$/.test(value)
}

/**
 * Prevent ordinary Session methods from addressing Fleet-owned runs.
 * @param sessionId - identifier supplied to an ordinary Session method.
 */
export function requireOrdinarySession(sessionId: string): void {
  if (sessionId.startsWith(prefix)) throw new Error('Fleet run sessions require the Fleet run API')
}

const rpcIdentifier = /^[a-zA-Z0-9_:.@/-]{1,255}$/
const sha256 = /^[a-f0-9]{64}$/
const requestFields = new Set(['key', 'input', 'sessionId', 'deploymentId', 'revision', 'requestHash', 'workflow_task', 'tracker_task'])

function isIdentifier(value: unknown): value is string {
  return typeof value === 'string' && rpcIdentifier.test(value)
}

function isDigest(value: unknown): value is string {
  return typeof value === 'string' && sha256.test(value)
}

/**
 * Validate and normalize the Fleet admission request.
 * @param params - fields received through JSON-RPC.
 * @returns the request and its validated optional task scope.
 */
export function fleetRunParams(params: Record<string, unknown> | undefined): FleetRunParams {
  if (params === undefined || Object.keys(params).some(field => !requestFields.has(field))) {
    throw new TypeError('Invalid Fleet request fields')
  }
  const { key, input, sessionId, deploymentId, revision, requestHash } = params
  if (!isIdentifier(key) || !isIdentifier(sessionId) || !isIdentifier(deploymentId)
    || !isDigest(revision) || !isDigest(requestHash)
    || typeof input !== 'string' || !input.trim() || Buffer.byteLength(input) > 1024 * 1024) {
    throw new TypeError('Invalid Fleet request identity or input')
  }
  const taskScope = fleetTaskScope(params.workflow_task, params.tracker_task, deploymentId)
  if (fleetResearchRun(sessionId, deploymentId) !== undefined && taskScope !== undefined) {
    throw new TypeError('Fleet research sessions cannot carry Tracker task scope')
  }
  return { key, input, sessionId, deploymentId, revision, requestHash, ...(taskScope === undefined ? {} : { taskScope }) }
}

/**
 * Parse the native run ID and the optional event cursor.
 * @param params - fields received through JSON-RPC.
 * @param allowCursor - whether the selected method supports cursor-based reads.
 * @returns the native Session ID and the last observed event sequence.
 */
export function fleetRunAddress(
  params: Record<string, unknown> | undefined, allowCursor = false,
): { sessionId: SessionId; after: number } {
  const runId = params?.runId
  if (params === undefined || !isFleetRunId(runId)
    || Object.keys(params).some(field => field !== 'runId' && !(allowCursor && field === 'after'))) {
    throw new TypeError('Fleet operation requires a native run ID')
  }
  const after = params.after === undefined ? -1 : params.after
  if (typeof after !== 'number' || !Number.isSafeInteger(after) || after < -1) {
    throw new TypeError('Fleet event cursor must be an integer greater than or equal to -1')
  }
  return { sessionId: runId, after }
}

/**
 * Compare the durable admission record with an exact repeated request.
 * @param runId - native Session ID computed for the operation.
 * @param events - persisted events for the run.
 * @param params - the repeated request.
 * @returns an accepted or conflict receipt, or undefined when admission has not been recorded.
 */
export function fleetRunAdmissionReceipt(
  runId: SessionId, events: readonly SessionEvent[], params: FleetRunParams,
): AcceptedFleetRun | { kind: 'conflict' } | undefined {
  const admission = fleetRunAdmission(events)
  if (admission === undefined) return undefined
  const { identity, prompt } = admission
  const block = prompt.content[0]
  if (identity.sessionId !== params.sessionId || identity.deploymentId !== params.deploymentId
    || identity.revision !== params.revision || identity.requestHash !== params.requestHash
    || !isDeepStrictEqual(identity.taskScope, params.taskScope)
    || prompt.content.length !== 1 || block?.type !== 'text' || block.text !== params.input) {
    return { kind: 'conflict' as const }
  }
  return fleetRunReceipt(runId, prompt.id, identity, true)
}

type TerminalStatus = 'completed' | 'cancelled' | 'failed' | 'interrupted'
type FleetRunStatus = 'queued' | 'running' | TerminalStatus
interface FleetRunError {
  message: string
  code?: string
}
type FleetRunEvent =
  | { seq: number; type: 'accepted'; messageId: string }
  | { seq: number; type: 'started' }
  | { seq: number; type: 'output'; text: string }
  | FleetInteractionRecord
  | { seq: number; type: 'ended'; status: TerminalStatus; reason: string }

function terminalStatus(reason: string): TerminalStatus {
  switch (reason) {
    case 'completed': return 'completed'
    case 'aborted': return 'cancelled'
    case 'interrupted': return 'interrupted'
    default: return 'failed'
  }
}

function fleetRunError(code: string | undefined): FleetRunError {
  if (code !== undefined && code !== 'UNKNOWN'
    && (Object.hasOwn(LLM_FAILURE_CODES, code) || /^HTTP_[1-5]\d{2}$/.test(code))) {
    return { code, message: `Model request failed (${code})` }
  }
  return { message: 'DSH run failed' }
}

/**
 * Determine whether the run has finished.
 * @param status - durable run status.
 * @returns whether the run has reached a terminal state.
 */
export function fleetRunTerminal(status: FleetRunStatus): boolean {
  return status !== 'queued' && status !== 'running'
}

type FleetRunSnapshot = { kind: 'not-found' } | {
  kind: 'run'
  runId: SessionId
  messageId: UserMessage['id']
  sessionId: string
  revision: string
  status: FleetRunStatus
  error?: FleetRunError
  output: string
  pending: FleetInteraction[]
  cursor: number
  events: FleetRunEvent[]
}

/**
 * Project the run's own turn with stable native sequence numbers.
 * @param sessionId - native run ID.
 * @param log - events from that Session.
 * @param after - last event sequence the caller has observed.
 * @returns the public run state and new events, or a not-found receipt.
 */
export function fleetRunSnapshot(sessionId: SessionId, log: readonly SessionEvent[], after: number): FleetRunSnapshot {
  const admission = fleetRunAdmission(log)
  if (admission === undefined) return { kind: 'not-found' as const }
  const { prompt, identity, seq } = admission
  const events: FleetRunEvent[] = [{ seq, type: 'accepted', messageId: prompt.id }]
  let status: FleetRunStatus = 'queued'
  let error: FleetRunError | undefined
  let openTurn: number | undefined
  let owningTurn: number | undefined
  let output = ''
  const pending = new Map<string, FleetInteraction>()
  for (const event of log.slice(seq + 1)) {
    if (event.type === 'turn/start') {
      openTurn = event.data.turn
    } else if (event.type === 'agent/inbox/spliced' && owningTurn === undefined
      && event.data.target === 'next-turn' && event.data.removedCount !== undefined) {
      if (event.data.outcome === 'canceled') {
        status = 'cancelled'
        events.push({ seq: event.seq, type: 'ended', status, reason: 'aborted' })
        break
      }
      if (openTurn !== undefined) {
        owningTurn = openTurn
        status = 'running'
        events.push({ seq: event.seq, type: 'started' })
      }
    } else if (event.type === 'assistant/message' && event.data.turn === owningTurn) {
      const text = extractTextContent(event.data.message.content)
      if (text !== '') {
        output = text
        events.push({ seq: event.seq, type: 'output', text })
      }
    } else if (event.type === 'turn/end') {
      openTurn = undefined
      if (event.data.turn === owningTurn) {
        const reason = event.data.reason
        status = terminalStatus(reason.kind)
        if (status === 'failed') {
          error = fleetRunError(reason.kind === 'error' ? reason.error.code : undefined)
        }
        events.push({ seq: event.seq, type: 'ended', status, reason: reason.kind })
        break
      }
    } else if (owningTurn !== undefined) {
      const interaction = fleetInteractionRecord(event)
      if (interaction?.type === 'interaction-requested') {
        pending.set(interaction.interaction.requestId, interaction.interaction)
        events.push(interaction)
      } else if (interaction?.type === 'interaction-closed' && pending.delete(interaction.requestId)) {
        events.push(interaction)
      }
    }
  }
  return {
    kind: 'run' as const,
    runId: sessionId,
    messageId: prompt.id,
    sessionId: identity.sessionId,
    revision: identity.revision,
    status,
    ...(error === undefined ? {} : { error }),
    output,
    pending: fleetRunTerminal(status) ? [] : [...pending.values()],
    cursor: events.at(-1)?.seq ?? seq,
    events: events.filter(event => event.seq > after),
  }
}

/**
 * Return the durable identity of an accepted Fleet run.
 * @param runId - native Session ID for the accepted operation.
 * @param messageId - native ID of the accepted user input.
 * @param identity - Fleet identity recorded with the input.
 * @param replayed - whether the operation reused its stored admission record.
 * @returns the accepted run receipt.
 */
export function fleetRunReceipt(
  runId: SessionId, messageId: UserMessage['id'], identity: FleetRunIdentity, replayed: boolean,
): AcceptedFleetRun {
  return {
    kind: 'accepted' as const, runId, messageId, replayed, sessionId: identity.sessionId, revision: identity.revision,
  }
}
