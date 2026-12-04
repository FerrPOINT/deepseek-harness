import { createHmac } from 'node:crypto'

// The signed Fleet configuration selects the environment entries. Only a
// generation credential can read the proof from the authenticated endpoint.
export function workflowEnvironmentProof(keys, env, token, revision) {
  if (keys === undefined) return undefined
  if (!Array.isArray(keys) || keys.length === 0 || new Set(keys).size !== keys.length
    || keys.some(key => typeof key !== 'string' || !/^[A-Z]/.test(key) || /[^A-Z_]/.test(key))) {
    throw new Error('Invalid Fleet Workflow environment selection')
  }
  const mac = createHmac('sha256', token).update('pdlc-dsh-workflow-env/v1\0').update(revision)
  for (const key of [...keys].sort()) {
    if (typeof env[key] !== 'string') return undefined
    mac.update(key).update('\0').update(env[key]).update('\0')
  }
  return mac.digest('hex')
}
