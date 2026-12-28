import type { SessionEvent } from '@deepseek-ai/dsh-session'

export interface FleetTrackerTask {
  readonly task_id: string
  readonly project_id: string
  readonly tracker_instance_id: string
  readonly agent_id: string
  readonly assignment_id: string
  readonly execution_id: string
  readonly machine_subject: string
  readonly assignment_version: number
  readonly forge_session_id?: string
}

export interface FleetTaskScope {
  readonly workflow: string
  readonly tracker: FleetTrackerTask
}

export interface FleetCreationTask {
  readonly task_id: string
  readonly project_id: string
  readonly tracker_instance_id: string
  readonly agent_id: string
  readonly config_revision: number
}

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
const trackerIds = ['task_id', 'project_id', 'agent_id', 'assignment_id', 'execution_id', 'machine_subject']
const trackerKeys = new Set([...trackerIds, 'tracker_instance_id', 'assignment_version', 'forge_session_id'])

function isUuid(value: unknown): boolean {
  return typeof value === 'string' && uuid.test(value) && value !== '00000000-0000-0000-0000-000000000000'
}

function isReference(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && Buffer.byteLength(value) <= 128
    && !/[\p{White_Space}\p{Cc}]/u.test(value)
}

function isTrackerTask(value: unknown, deploymentId: string): value is FleetTrackerTask {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const task = value as Record<string, unknown>
  return Object.keys(task).every(key => trackerKeys.has(key))
    && trackerIds.every(key => isUuid(task[key]))
    && task.agent_id === deploymentId
    && isReference(task.tracker_instance_id)
    && typeof task.assignment_version === 'number' && Number.isSafeInteger(task.assignment_version)
    && task.assignment_version > 0
    && (task.forge_session_id === undefined || isUuid(task.forge_session_id))
}

/** Validate the configured CLI scope in the authenticated Fleet request. */
export function fleetTaskScope(workflow: unknown, tracker: unknown, deploymentId: string): FleetTaskScope | undefined {
  if (workflow === undefined && tracker === undefined) return undefined
  if (!isReference(workflow) || !isTrackerTask(tracker, deploymentId)) throw new TypeError('Invalid Fleet task scope')
  return { workflow, tracker }
}

/** Creation discussions are authenticated task-card access, independent of SDLC assignments. */
export function fleetCreationScope(value: unknown, deploymentId: string): FleetCreationTask | undefined {
  if (value === undefined) return undefined
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new TypeError('Invalid Fleet creation scope')
  const task = value as Record<string, unknown>
  if (Object.keys(task).length !== 5 || !isUuid(task.task_id) || !isUuid(task.project_id)
    || !isUuid(task.agent_id) || task.agent_id !== deploymentId || !isReference(task.tracker_instance_id)
    || typeof task.config_revision !== 'number' || !Number.isSafeInteger(task.config_revision) || task.config_revision <= 0) {
    throw new TypeError('Invalid Fleet creation scope')
  }
  return task as unknown as FleetCreationTask
}

/** A research run owns its native session. The identity survives lookup and resumption. */
export function fleetResearchRun(sessionId: string, deploymentId: string): string | undefined {
  if (!sessionId.startsWith('fleet-background:')) return undefined
  const [, run, agent, ...extra] = sessionId.split(':')
  if (!isUuid(run) || !isUuid(agent) || agent !== deploymentId || extra.length !== 0) {
    throw new TypeError('Invalid Fleet research session')
  }
  return run
}

/** Read the original Fleet admission from the run's own events. Injected user messages do not own it. */
export function fleetRunAdmission(events: readonly SessionEvent[]) {
  for (const event of events) {
    if (event.type !== 'agent/inbox/spliced' || event.data.target !== 'next-turn') continue
    for (const prompt of event.data.inserted) {
      if ('fleetRun' in prompt.source) return { prompt, identity: prompt.source.fleetRun, seq: event.seq }
    }
  }
  return undefined
}
