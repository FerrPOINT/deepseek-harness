import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { access, readFile } from 'node:fs/promises'

const script = '/etc/dsh/workspace-command.py'
const tools = [
  '/usr/bin/python3', '/usr/bin/git', '/usr/bin/flock', '/usr/bin/timeout',
  '/usr/local/bin/cicd-cli', '/opt/pdlc-workspace/bin/pdlc-dev-workspace-operator',
]
const statusCodes = new Set([200, 400, 403, 409, 413, 422, 503])

export async function prepareWorkspaceCommand(config, env, workflowTools) {
  const { workspaceCommandSha256: sha256, workspaceGitEnv: git } = config
  if (sha256 === undefined && git === undefined) return undefined

  const requiredKeys = ['CICD_API_URL', 'CICD_API_TOKEN', 'CICD_GIT_ORIGIN']
  const gitKeys = ['GIT_CONFIG_COUNT', 'GIT_TERMINAL_PROMPT', ...Array.from({ length: 5 }, (_, i) =>
    [`GIT_CONFIG_KEY_${i}`, `GIT_CONFIG_VALUE_${i}`]).flat()]
  if (!workflowTools || !requiredKeys.every(key => config.workflowEnvKeys.includes(key))
    || typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(sha256)
    || !git || Object.keys(git).length !== gitKeys.length || !gitKeys.every(key => typeof git[key] === 'string')
    || git.GIT_CONFIG_COUNT !== '5' || git.GIT_TERMINAL_PROMPT !== '0') {
    throw new Error('Invalid Fleet workspace configuration')
  }
  const content = await readFile(script)
  if (createHash('sha256').update(content).digest('hex') !== sha256) {
    throw new Error('Fleet workspace policy digest does not match the deployment')
  }
  await Promise.all(tools.map(path => access(path, constants.X_OK)))
  Object.assign(env, git)

  return {
    sha256,
    execute(body, signal) {
      return new Promise((resolve, reject) => {
        const process = execFile(tools[0], ['-B', script, 'execute'], {
          cwd: '/workspace', env: { ...env, FLEET_WORKSPACE_COMMANDS_ENABLED: '1' },
          timeout: 100_000, maxBuffer: 2 * 1024 * 1024, encoding: 'utf8', signal,
        }, (error, stdout) => {
          if (error) return reject(new Error('Fleet workspace command unavailable'))
          try {
            const result = JSON.parse(stdout)
            if (!statusCodes.has(result?.status)
              || (result.status === 200 && typeof result.stdout !== 'string')) {
              throw new Error('Invalid result')
            }
            resolve(result)
          } catch {
            reject(new Error('Fleet workspace command result is invalid'))
          }
        })
        process.stdin.on('error', () => {})
        process.stdin.end(JSON.stringify(body))
      })
    },
  }
}
