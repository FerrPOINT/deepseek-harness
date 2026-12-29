import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { access, readFile } from 'node:fs/promises'
import { isAbsolute, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { JsonRpcLineTransport } from '@deepseek-ai/dsh-sdk-protocol'
import { fleetHttpServer } from './http.mjs'
import { workflowEnvironmentProof } from './workflow-env.mjs'
import { prepareWorkspaceCommand } from './workspace-command.mjs'

function discussionEnvironment(config, env) {
  const { discussion, provider, model, hubCallbackOrigin, patches } = config
  if (!discussion || typeof discussion.baseURL !== 'string'
    || typeof discussion.systemPrompt !== 'string' || !discussion.systemPrompt.trim()
    || patches.length !== 0 || config.workflowEnvKeys !== undefined
    || config.researchPolicySha256 !== undefined || config.workspaceCommandSha256 !== undefined
    || config.workspaceGitEnv !== undefined || typeof env.DSH_HOME !== 'string' || !isAbsolute(env.DSH_HOME)) {
    throw new Error('Invalid Fleet discussion profile')
  }
  const origin = new URL(discussion.baseURL)
  if (!['http:', 'https:'].includes(origin.protocol) || origin.username || origin.password || origin.hash || origin.search) {
    throw new Error('Invalid Fleet discussion model URL')
  }
  const transport = {
    displayName: provider, api: 'openai-completions', baseURL: discussion.baseURL,
    models: [{ id: model, name: model }],
    ...(hubCallbackOrigin === undefined ? { apiKeyEnv: 'DSH_MODEL_API_KEY' } : {}),
  }
  return {
    PATH: env.PATH,
    HOME: env.DSH_HOME,
    DSH_HOME: env.DSH_HOME,
    NODE_EXTRA_CA_CERTS: env.NODE_EXTRA_CA_CERTS,
    NARB_DISABLE_NATIVE_CACHE: env.NARB_DISABLE_NATIVE_CACHE,
    DSH_MODEL_API_KEY: hubCallbackOrigin === undefined ? env.DSH_MODEL_API_KEY : undefined,
    DSH_SYSTEM_PROMPT: discussion.systemPrompt,
    DSH_DISCUSSION_PROVIDERS: JSON.stringify({ [provider]: transport }),
  }
}

async function main(configPath) {
  const config = JSON.parse(await readFile(configPath, 'utf8'))
  const { cwd, provider, model, patches, port, tokenFile } = config
  if (typeof cwd !== 'string' || !isAbsolute(cwd) || typeof tokenFile !== 'string' || !isAbsolute(tokenFile)
    || !Array.isArray(patches) || !patches.every(path => typeof path === 'string' && isAbsolute(path))
    || typeof provider !== 'string' || !provider || typeof model !== 'string' || !model
    || !Number.isInteger(port) || port < 1024 || port > 65535) {
    throw new Error('Invalid DSH Fleet configuration')
  }
  const token = (await readFile(tokenFile, 'utf8')).trim()
  let ready = false
  let shuttingDown = false
  const discussion = config.discussion !== undefined
  const env = discussion ? discussionEnvironment(config, process.env) : { ...process.env }
  const workflowProof = workflowEnvironmentProof(config.workflowEnvKeys, env, token, config.revision)
  const workflowTools = workflowProof !== undefined
    && env.FLEET_AGENT_ID === config.deploymentId && env.FLEET_CLI_PROTOCOL === 'configured-cli-v1'
    && config.workflowEnvKeys.includes('TASKTRACKER_TOKEN') && config.workflowEnvKeys.includes('PROJECT_WORKFLOW_API_TOKEN')
  const workspaceCommand = await prepareWorkspaceCommand(config, env, workflowTools)
  const researchPolicySha256 = config.researchPolicySha256
  const signedHubCallback = config.hubCallbackOrigin !== undefined
  if (signedHubCallback) env.DSH_FLEET_DESCRIPTOR = resolve(configPath)
  const workerPatches = [...patches]
  if (discussion) workerPatches.push(fileURLToPath(new URL('./discussion.patch.yml', import.meta.url)))
  if (workflowTools) workerPatches.push(fileURLToPath(new URL('./workflow-tools.patch.yml', import.meta.url)))
  if (signedHubCallback) workerPatches.push(fileURLToPath(new URL('./hub-model.patch.yml', import.meta.url)))
  if (researchPolicySha256 !== undefined) {
    const required = ['FLEET_AGENT_ID', 'FLEET_CLI_PROTOCOL', 'PROJECT_WORKFLOW_NAMESPACE_ID',
      'PROJECT_WORKFLOW_URL', 'PROJECT_WORKFLOW_API_TOKEN', 'CICD_API_URL', 'CICD_API_TOKEN',
      'PDLC_FLEET_CONTROL_URL', 'PDLC_FLEET_CONTROL_TOKEN']
    const allowed = new Set([...required, 'PDLC_CLI_TRUSTED_HTTP_ORIGINS'])
    if (typeof researchPolicySha256 !== 'string' || !/^[a-f0-9]{64}$/.test(researchPolicySha256)
      || workflowProof === undefined || workflowTools || env.FLEET_AGENT_ID !== config.deploymentId
      || env.FLEET_CLI_PROTOCOL !== 'configured-cli-v1' || !required.every(key => config.workflowEnvKeys.includes(key))
      || !config.workflowEnvKeys.every(key => allowed.has(key))) {
      throw new Error('Invalid Fleet research configuration')
    }
    const policy = await readFile('/etc/dsh/research-command.py')
    if (createHash('sha256').update(policy).digest('hex') !== researchPolicySha256) {
      throw new Error('Fleet research policy digest does not match the deployment')
    }
    await Promise.all(['/usr/bin/python3', '/usr/local/bin/project-workflow', '/usr/local/bin/cicd-cli',
      '/usr/local/bin/fleet-control'].map(path => access(path, constants.X_OK)))
    workerPatches.push(fileURLToPath(new URL('./research-tool.patch.yml', import.meta.url)))
  }
  const server = fleetHttpServer({
    ...config, token, workflowProof, workflowTools, workspaceCommand, researchPolicySha256, signedHubCallback, discussion,
  }, {
    request: (...args) => peer.request(...args),
  }, () => ready)
  const worker = spawn('dsh', ['--profile', discussion ? 'sdk-minimal' : 'sdk',
    ...workerPatches.flatMap(path => ['--patch', path])], {
    cwd,
    env,
    stdio: ['pipe', 'pipe', 'inherit'],
  })
  const peer = new JsonRpcLineTransport(worker.stdout, worker.stdin)
  peer.start()
  worker.stdin.on('error', () => peer.close())
  const shutdown = async () => {
    if (shuttingDown) return
    shuttingDown = true
    ready = false
    server.close()
    server.closeAllConnections()
    try {
      await peer.request('shutdown', {}, AbortSignal.timeout(8000))
    } catch {
      worker.kill('SIGTERM')
    }
  }
  process.once('SIGINT', shutdown)
  process.once('SIGTERM', shutdown)
  worker.once('exit', () => {
    if (!shuttingDown) process.exitCode = 1
    peer.close()
    server.close()
    server.closeAllConnections()
  })
  try {
    await once(worker, 'spawn')
    const startup = AbortSignal.timeout(60_000)
    const result = await peer.request('initialize', {
      cwd, provider, model, approvalRequests: true, capabilities: { userQuestions: true },
    }, startup)
    if (result.serverInfo?.name !== 'deepseek-harness-sdk-runtime') throw new Error('Wrong SDK worker')
    const transport = await peer.request('fleet/run/ready', {}, startup)
    if (transport.kind !== 'ready') throw new Error('Worker has no durable Fleet run store')
    if (discussion && transport.toolCount !== 0) throw new Error('Discussion worker has tools enabled')
    if (workflowTools && transport.workflowTools !== true) throw new Error('Worker did not register the Fleet Workflow tools')
    if (researchPolicySha256 !== undefined && transport.researchTools !== true) {
      throw new Error('Worker did not register the Fleet research tool')
    }
    if (signedHubCallback && (transport.signedHubModel?.provider !== provider
      || transport.signedHubModel?.model !== model)) {
      throw new Error('Worker did not register the Fleet signed model')
    }
    ready = true
    server.listen(port, '0.0.0.0')
    await once(server, 'listening')
  } catch {
    await shutdown()
    throw new Error('DSH Fleet service did not start')
  }
}

main(process.argv[2]).catch(() => {
  process.stderr.write('DSH Fleet configuration or worker startup failed\n')
  process.exitCode = 1
})
