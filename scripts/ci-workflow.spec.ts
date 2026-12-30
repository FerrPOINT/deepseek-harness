import { spawnSync } from 'node:child_process'
import { readFileSync, readdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { runInNewContext } from 'node:vm'
import * as yaml from 'js-yaml'
import { describe, expect, it } from 'vitest'

function evaluateRunsOn(selector: unknown, context: Record<string, unknown>): unknown {
  if (typeof selector !== 'string') throw new TypeError('Runner selector must be a string')
  return runInNewContext(selector.trim().slice(3, -2), context, { timeout: 1000 })
}

const root = resolve(import.meta.dirname, '..')
const nativeWindowsPnpmDestination = '${{ runner.temp }}/setup-pnpm-js-${{ github.run_id }}-${{ github.run_attempt }}-${{ github.job }}'

describe('CI workflow', () => {
  it('passes the experimental compiler switch to every workflow from one repository variable', () => {
    const files = readdirSync(resolve(root, '.github/workflows')).filter(file => /\.ya?ml$/.test(file))
    expect(files).toEqual(expect.arrayContaining(['release.yml', 'release-publish.yml']))
    for (const file of files) {
      const workflow = loadWorkflow(`.github/workflows/${file}`)
      // Every file carries the line, whether or not its jobs compile: a reusable workflow does not inherit the
      // env of its caller. An unset repository variable expands to the empty string, which leaves the switch off.
      expect(
        isRecord(workflow.env) ? workflow.env.DSH_EXPERIMENTAL_TYPESCRIPT_COMPILER : undefined,
        `${file} must pass the experimental compiler switch in its top-level env`,
      ).toBe('${{ vars.DSH_EXPERIMENTAL_TYPESCRIPT_COMPILER }}')
      // No job or step sets the switch or names a compiler, so the variable alone decides for every workflow.
      expect(JSON.stringify(workflow.jobs), `${file} must not set the switch or name a compiler in a job`)
        .not.toMatch(/DSH_(?:EXPERIMENTAL_)?TYPESCRIPT_COMPILER|\btypescript[67]\b|\btsrs\b/)
    }
  })

  it('retains aggregate diagnostics in protected publication', () => {
    for (const [file, command] of [
      ['release-publish.yml', 'pnpm run build:official --serial'],
      ['release-vendor-publish.yml', 'pnpm run build:lib:host'],
    ] as const) {
      expect(workflowJob(loadWorkflow('.github/workflows/' + file), 'pack').steps)
        .toContainEqual(expect.objectContaining({ name: 'Build', run: command }))
    }
    const scripts = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8')) as { scripts: Record<string, string> }
    const hostSteps = scripts.scripts['build:lib:host']!.split(' && ')
    expect(hostSteps[0]).toBe('tsx scripts/compile-referenced-projects.ts host-libraries')
    expect(hostSteps).toContain('tsc-compat -p tsconfig.host.json')
    expect(hostSteps.at(-1)).toBe('pnpm --filter @deepseek-ai/dsh-desktop run bundle')
    expect(scripts.scripts['build:lib:client']).toContain('tsc-compat -b tsconfig.client.json')
    expect(scripts.scripts.typecheck).toBe('tsx scripts/build.ts --scope typecheck')
  })

  it('selects artifact builds for PR release rehearsals', () => {
    // release:pack refuses to pack the @deepseek-ai/dsh documentation a build did not stage, so the PR lane stages it too.
    const release = "${{ github.event_name == 'pull_request' && 'pnpm run build:artifacts --profile official --stage-dsh-docs' || 'pnpm run build:official' }}"
    const vendor = "${{ github.event_name == 'pull_request' && 'pnpm exec tsx scripts/compile-referenced-projects.ts host-libraries' || 'pnpm run build:lib:host' }}"
    for (const [file, jobName, expected] of [
      ['release.yml', 'pack', release],
      ['release-vendor.yml', 'pack', vendor],
    ] as const) {
      const job = workflowJob(loadWorkflow('.github/workflows/' + file), jobName)
      if (!Array.isArray(job.steps)) throw new TypeError(`${jobName} must define steps`)
      const step = job.steps.filter(isRecord).find(candidate => typeof candidate.run === 'string'
        && (candidate.run.includes('build:artifacts') || candidate.run.includes('host-libraries')))
      expect(step?.run).toBe(expected)
      for (const event of ['pull_request', 'push', 'workflow_dispatch']) {
        const expression = expected.slice('${{ '.length, -' }}'.length)
        const selected: unknown = runInNewContext(expression, { github: { event_name: event } }, { timeout: 1000 })
        expect(selected).toBe(event === 'pull_request'
          ? file === 'release-vendor.yml'
            ? 'pnpm exec tsx scripts/compile-referenced-projects.ts host-libraries'
            : 'pnpm run build:artifacts --profile official --stage-dsh-docs'
          : file === 'release-vendor.yml' ? 'pnpm run build:lib:host' : 'pnpm run build:official')
      }
    }
  })

  it('selects PR artifact compilation and serial Linux full builds', () => {
    const job = workflowJob(loadWorkflow('.github/workflows/build-exe-for-python-sdk.yml'), 'build')
    if (!Array.isArray(job.steps)) throw new TypeError('Python runtime builder must define steps')
    const steps = job.steps.filter(isRecord)
    const execute = steps.find(step => step.name === 'Build single-exe')
    expect(steps.some(step => step.run === 'pnpm run build:artifacts')).toBe(false)
    expect(execute).toMatchObject({
      env: { DSH_BUILD_CLIENT_PROFILE: 'official' },
    })
    if (typeof execute?.run !== 'string') throw new TypeError('Python executable builder must define a command')
    const expression = [...execute.run.matchAll(/\$\{\{ ([^{}]+) \}\}/g)]
      .map(match => match[1]).find(value => value?.startsWith('inputs.ci'))
    if (expression === undefined) throw new TypeError('Python executable builder must select its build mode')
    for (const ci of [false, true]) {
      for (const event of ['pull_request', 'push', 'workflow_dispatch']) {
        const prArtifacts = ci && event === 'pull_request'
        for (const [os, fullBuildFlag] of [['Linux', '--serial-build'], ['macOS', ''], ['Windows', '']]) {
          const context = { inputs: { ci }, github: { event_name: event }, runner: { os } }
          const selected: unknown = runInNewContext(expression, context, { timeout: 1000 })
          expect(selected).toBe(prArtifacts ? '--build-artifacts' : fullBuildFlag)
        }
      }
    }
  })

  it.each(['release.yml', 'release-vendor.yml'])(
    '%s cancels superseded validation runs without crossing workflow or ref boundaries', (name) => {
      const workflow = loadWorkflow('.github/workflows/' + name)
      expect(workflow.concurrency).toEqual({
        group: '${{ github.workflow }}-${{ github.ref }}',
        'cancel-in-progress': true,
      })
    },
  )

  it('cancels reusable CI builds without cancelling release-owned builds', () => {
    const workflow = loadWorkflow('.github/workflows/build-exe-for-python-sdk.yml')
    expect(workflow.concurrency).toEqual({
      group: 'build-single-exe-${{ github.workflow }}-${{ github.ref }}',
      'cancel-in-progress': '${{ !inputs.release }}',
    })
  })

  it('does not cancel protected publication or deployment transactions', () => {
    for (const name of ['release-publish.yml', 'release-vendor-publish.yml']) {
      const publish = workflowJob(loadWorkflow('.github/workflows/' + name), 'publish')
      expect(publish.concurrency).toMatchObject({ 'cancel-in-progress': false })
    }
    for (const name of ['python-release.yml', 'node-addon-system-release.yml', 'docs-pages.yml']) {
      expect(loadWorkflow('.github/workflows/' + name).concurrency).toMatchObject({ 'cancel-in-progress': false })
    }
  })

  it('isolates the python SDK exe pnpm setup destination per job', () => {
    const workflow: unknown = yaml.load(readFileSync(resolve(root, '.github/workflows/build-exe-for-python-sdk.yml'), 'utf8'))
    if (!isRecord(workflow) || !isRecord(workflow.jobs)) throw new TypeError('build-exe-for-python-sdk.yml must define jobs')
    const setups: Array<{ step: unknown }> = []
    for (const job of Object.values(workflow.jobs)) {
      if (!isRecord(job) || !Array.isArray(job.steps)) continue
      for (const step of job.steps) {
        if (!isRecord(step) || typeof step.uses !== 'string' || !step.uses.startsWith('pnpm/action-setup@')) continue
        setups.push({ step })
      }
    }
    expect(setups.length).toBeGreaterThan(0)
    for (const { step } of setups) {
      expect(step).toMatchObject({
        with: { dest: nativeWindowsPnpmDestination },
      })
    }
  })

  it('splits both Wine TypeScript faces and retains their aggregate heap budgets', () => {
    const wineGates = readFileSync(resolve(root, 'scripts/wine-windows-gates.sh'), 'utf8')

    const references = wineGates.indexOf(
      'wine_node "$scratch/logs/host-references.log" --import tsx/esm scripts/compile-referenced-projects.ts host',
    )
    const aggregate = wineGates.indexOf(
      'wine_node "$scratch/logs/host-tsc.log" --max-old-space-size=8192 "$tsc_js" -p tsconfig.host.json --pretty false',
    )
    const metadata = wineGates.indexOf('wine_node "$scratch/logs/host-typert.log" --import tsx/esm scripts/generate-typert.ts')
    expect(metadata).toBeGreaterThan(-1)
    expect(references).toBeGreaterThan(metadata)
    expect(aggregate).toBeGreaterThan(references)
    expect(wineGates).not.toContain('-b tsconfig.host.json')
    const clientReferences = wineGates.indexOf('wine_node "$scratch/logs/client-references.log" --import tsx/esm scripts/compile-referenced-projects.ts client')
    const clientAggregate = wineGates.indexOf('wine_node "$scratch/logs/client-tsc.log" --max-old-space-size=8192 "$tsc_js" -p tsconfig.client.json --pretty false')
    expect(clientReferences).toBeGreaterThan(aggregate)
    expect(clientAggregate).toBeGreaterThan(clientReferences)
    expect(wineGates).not.toContain('-b tsconfig.client.json')
    expect(wineGates).toContain('  "$scratch/logs/client-references.log" \\')
  })

  it('compiles the Wine gate with TypeScript 6 whatever compiler the caller selects', () => {
    const wineGates = readFileSync(resolve(root, 'scripts/wine-windows-gates.sh'), 'utf8')
    // The aggregate checks start the TypeScript 6 launcher by path; the package compilations read this variable.
    const selection = wineGates.indexOf('\nexport DSH_TYPESCRIPT_COMPILER=typescript6\n')
    expect(selection).toBeGreaterThan(-1)
    expect(selection).toBeLessThan(wineGates.indexOf('scripts/compile-referenced-projects.ts host'))
  })

  it('keeps supported LSP source under native Windows coverage', () => {
    const config = readFileSync(resolve(root, 'vitest.config.ts'), 'utf8')

    expect(config).not.toContain('packages/lsp/lsp-stdio/src/connection.ts')
    expect(config).not.toContain('packages/lsp/lsp-stdio/src/index.ts')
    expect(config).not.toContain('packages/lsp/lsp-stdio/src/instance.ts')
  })

  it('builds SSH executables only for explicit manual or release requests', () => {
    const workflow = loadWorkflow('.github/workflows/build-exe-for-ssh-helper.yml')
    if (!isRecord(workflow.on)) throw new Error('SSH builder must define triggers')
    expect(Object.keys(workflow.on).sort()).toEqual(['workflow_call', 'workflow_dispatch'])
  })

  it('requires SSH helper acceptance before uploading artifacts or publishing', () => {
    const workflow = loadWorkflow('.github/workflows/build-exe-for-ssh-helper.yml')
    const build = workflowJob(workflow, 'build')
    if (!Array.isArray(build.steps)) throw new Error('SSH build must define its verification steps')
    const steps = build.steps.filter(isRecord)
    const artifact = steps.findIndex(step => String(step.run).includes('scripts/verify-ssh-helper-artifact.ts'))
    const transport = steps.findIndex(step => String(step.run).includes('scripts/verify-ssh-helper-ssh.ts'))
    const landlock = steps.findIndex(step => String(step.run).includes('--backend=landlock-run'))
    const upload = steps.findIndex(step => String(step.uses).startsWith('actions/upload-artifact@'))
    expect(artifact).toBeGreaterThan(-1)
    expect(landlock).toBeGreaterThan(artifact)
    expect(transport).toBeGreaterThan(artifact)
    expect(upload).toBeGreaterThan(transport)
    for (const index of [artifact, transport, landlock, upload]) expect(steps[index]).not.toHaveProperty('continue-on-error', true)
    const publish = loadWorkflow('.github/workflows/publish-ssh-helper.yml')
    expect(publish.permissions).toEqual({ contents: 'read' })
    expect(workflowJob(publish, 'build')).toMatchObject({ needs: 'validate', with: { release: true } })
    const verify = workflowJob(publish, 'verify')
    expect(verify.needs).toEqual(['validate', 'build'])
    expect(verify).not.toHaveProperty('if')
    expect(verify).not.toHaveProperty('permissions')
    if (!Array.isArray(verify.steps)) throw new Error('Release verification must define steps')
    const verification = verify.steps.findIndex(step => isRecord(step) && String(step.run).includes('scripts/ssh-helper/release.ts'))
    const checksums = verify.steps.findIndex(step => isRecord(step) && String(step.uses).startsWith('actions/upload-artifact@'))
    expect(verification).toBeGreaterThan(-1)
    expect(checksums).toBeGreaterThan(verification)
    expect(verify.steps[verification]).not.toHaveProperty('continue-on-error', true)
    const publication = workflowJob(publish, 'publish')
    expect(publication).toMatchObject({ if: 'inputs.publish', needs: ['validate', 'verify'], permissions: { contents: 'write' } })
    for (const requested of [false, true]) {
      expect(runInNewContext(String(publication.if), { inputs: { publish: requested } }, { timeout: 1000 })).toBe(requested)
    }
  })

  it('validates any ref by default but refuses publication without the matching SSH release tag', () => {
    const workflow = loadWorkflow('.github/workflows/publish-ssh-helper.yml')
    if (!isRecord(workflow.on)) throw new Error('SSH release must define triggers')
    expect(Object.keys(workflow.on)).toEqual(['workflow_dispatch'])
    expect(workflowEvent(workflow, 'workflow_dispatch').inputs).toMatchObject({ publish: { type: 'boolean', default: false } })
    const validate = workflowJob(workflow, 'validate')
    expect(validate.steps).toContainEqual(expect.objectContaining({ id: 'source', env: { PUBLISH: '${{ inputs.publish }}' } }))
    const source = nodeStepSource(validate, 'source')
    const evaluate = (publish: boolean, type: string, name: string): string => {
      let output = ''
      runInNewContext(source, {
        process: { env: { PUBLISH: String(publish), GITHUB_REF_TYPE: type, GITHUB_REF_NAME: name, GITHUB_OUTPUT: 'output' } },
        readFileSync: () => JSON.stringify({ version: '1.2.3' }),
        execFileSync: () => `${'a'.repeat(40)}\n`,
        appendFileSync: (_path: string, text: string) => { output += text },
      }, { timeout: 1000 })
      return output
    }
    const expected = `version=1.2.3\ncommit=${'a'.repeat(40)}\n`
    expect(evaluate(false, 'branch', 'worktree/helper')).toBe(expected)
    expect(evaluate(false, 'tag', 'arbitrary-tag')).toBe(expected)
    expect(evaluate(true, 'tag', 'dsh-v1.2.3')).toBe(expected)
    for (const [type, name] of [['branch', 'dsh-v1.2.3'], ['tag', 'dsh-v1.2.2'], ['tag', 'python-v1.2.3']] as const) {
      expect(() => evaluate(true, type, name)).toThrow('Publication requires the matching dsh-v<version> tag')
    }
  })

  it('validates the SSH native matrix before allocating runners', () => {
    const plan = workflowJob(loadWorkflow('.github/workflows/build-exe-for-ssh-helper.yml'), 'plan')
    const source = nodeStepSource(plan, 'targets')
    const evaluate = (requested: string): unknown => {
      let output = ''
      runInNewContext(source, {
        process: { env: { REQUESTED_TARGETS: requested, GITHUB_OUTPUT: 'output' } },
        appendFileSync: (_path: string, text: string) => { output += text },
      }, { timeout: 1000 })
      return JSON.parse(output.slice('matrix='.length))
    }
    expect(evaluate('')).toHaveLength(4)
    expect(evaluate('node24-linux-arm64')).toEqual([{ target: 'node24-linux-arm64', runner: 'ubuntu-24.04-arm' }])
    for (const invalid of ['node24-linux-arm64,node24-linux-arm64', 'node24-win-x64', 'node24-linux-x64,', ' ']) {
      expect(() => evaluate(invalid)).toThrow('Invalid or duplicate')
    }
  })

  it('keeps every Vitest project process-isolated on native Windows', () => {
    const config = readFileSync(resolve(root, 'vitest.config.ts'), 'utf8')

    expect(config).not.toContain("pool: process.platform === 'win32' ? 'threads' : 'forks'")
    expect(config.match(/pool: 'forks'/g)).toHaveLength(2)
  })

  it('applies the lane test budget inside every Vitest project', () => {
    // Each inline project spreads coverageTestTimeoutOptions, the only route
    // for DSH_COVERAGE_TEST_TIMEOUT_MS into projects; the behavior itself is
    // pinned by scripts/lane-test-budget.spec.ts.
    const config = readFileSync(resolve(root, 'vitest.config.ts'), 'utf8')

    expect(config).toContain('const laneTestBudget = coverageTestTimeoutOptions(process.env[COVERAGE_TEST_TIMEOUT_ENV])')
    expect(config.match(/^ {10}\.\.\.laneTestBudget,$/gm)).toHaveLength(2)
  })
})

describe('Runtime and LLM e2e Blacksmith routing', () => {
  it('keeps native release and dispatch builders hosted while routing x64 CI by platform', () => {
    const workflow = loadWorkflow('.github/workflows/build-exe-for-python-sdk.yml')
    const build = workflowJob(workflow, 'build')
    for (const [target, runner, variable, blacksmith, releaseRunner] of [
      ['node24-linux-x64', 'ubuntu-latest', 'DSH_CI_FAILOVER_LINUX', 'blacksmith-2vcpu-ubuntu-2404', 'ubuntu-latest'],
      ['node24-win-x64', 'windows-2025', 'DSH_CI_FAILOVER_WINDOWS', 'blacksmith-2vcpu-windows-2025', 'windows-2025'],
      ['node24-linux-arm64', 'ubuntu-24.04-arm', 'DSH_CI_FAILOVER_LINUX', 'ubuntu-24.04-arm', 'ubuntu-24.04-arm'],
      ['node24-macos-arm64', 'macos-latest', 'DSH_CI_FAILOVER_LINUX', 'macos-latest', 'macos-15-xlarge'],
      ['node24-macos-x64', 'macos-15-intel', 'DSH_CI_FAILOVER_LINUX', 'macos-15-intel', 'macos-15-large'],
    ] as const) {
      for (const ci of [false, true]) {
        for (const release of [false, true]) {
          for (const mode of ['', 'selfhosted', 'unexpected', 'blacksmith']) {
            const vars = { DSH_CI_FAILOVER_LINUX: 'blacksmith', DSH_CI_FAILOVER_WINDOWS: 'blacksmith', [variable]: mode }
            expect(evaluateRunsOn(build['runs-on'], { inputs: { ci, release }, vars, matrix: { target, runner } }), `${target} ci=${ci} release=${release} mode=${mode}`)
              .toBe(release ? releaseRunner : ci && mode === 'blacksmith' ? blacksmith : runner)
          }
        }
      }
    }
  })

  it.each(['plan', 'sdk-wheel'])('routes runtime %s only for non-release CI', (name) => {
    const job = workflowJob(loadWorkflow('.github/workflows/build-exe-for-python-sdk.yml'), name)
    for (const ci of [false, true]) {
      for (const release of [false, true]) {
        for (const mode of ['', 'selfhosted', 'unexpected', 'blacksmith']) {
          expect(evaluateRunsOn(job['runs-on'], { inputs: { ci, release }, vars: { DSH_CI_FAILOVER_LINUX: mode } }))
            .toBe(ci && !release && mode === 'blacksmith' ? 'blacksmith-4vcpu-ubuntu-2404' : 'ubuntu-latest')
        }
      }
    }
  })
})

describe('bubblewrap preparation script', () => {
  it('pins bubblewrap to a recorded Launchpad build and excludes Ubuntu pool downloads', () => {
    const script = readFileSync(resolve(root, 'scripts/prepare-ci-bubblewrap.sh'), 'utf8')
    const url = /^readonly BUBBLEWRAP_URL="([^"]+)"$/mu.exec(script)?.[1]

    expect(url).toMatch(
      /^https:\/\/launchpad\.net\/ubuntu\/\+source\/bubblewrap\/[^/]+\/\+build\/\d+\/\+files\/bubblewrap_[^/]+_amd64\.deb$/u,
    )
    // Ubuntu removes superseded versions from its live package pool.
    expect(script).not.toMatch(/https?:\/\/[^/'"\s]+\/ubuntu(?:-ports)?\/pool\//u)
  })

  it('verifies the archive against the pinned digest', () => {
    const script = readFileSync(resolve(root, 'scripts/prepare-ci-bubblewrap.sh'), 'utf8')

    expect(script).toMatch(/^readonly BUBBLEWRAP_SHA256='[0-9a-f]{64}'$/mu)
    expect(script).toContain('acquire_verified_archive "$BUBBLEWRAP_URL" "$BUBBLEWRAP_SHA256" "$archive"')
  })

  // Ephemeral runners share a `~` layout: GitHub-hosted runners and Blacksmith
  // (whose runners register as self-hosted but keep /home/runner as HOME). The
  // in-house `vm-backup` pool keeps `~/.cache` on a different, persistent
  // layout, so lanes that can select it must not restore or save this cache.
})

describe('Python release workflows', () => {
  it('keeps complete wheel validation separate from protected public publication', () => {
    const workflow = loadWorkflow('.github/workflows/python-release.yml')
    const dispatch = workflowEvent(workflow, 'workflow_dispatch')
    const build = workflowJob(workflow, 'build')
    const pythonCompat = workflowJob(workflow, 'python-compat')
    const validate = workflowJob(workflow, 'validate')
    const publishRuntime = workflowJob(workflow, 'publish-runtime')
    const publishSdk = workflowJob(workflow, 'publish-sdk')
    if (!isRecord(dispatch.inputs)
      || !isRecord(dispatch.inputs.publish)
      || !Array.isArray(pythonCompat.steps)
      || !Array.isArray(validate.steps)
      || !Array.isArray(publishRuntime.steps)
      || !Array.isArray(publishSdk.steps)) {
      throw new TypeError('Python release workflow must define publish input and release steps')
    }

    expect(dispatch.inputs.publish).toMatchObject({ type: 'boolean', default: false })
    if (!isRecord(workflow.on)) throw new TypeError('python-release workflow must define on')
    expect(Object.keys(workflow.on)).toEqual(['workflow_dispatch'])
    expect(build).toMatchObject({
      uses: './.github/workflows/build-exe-for-python-sdk.yml',
      with: {
        targets: 'node24-linux-x64,node24-linux-arm64,node24-macos-arm64,node24-macos-x64,node24-win-x64',
        release: true,
      },
    })
    expect(pythonCompat.strategy).toMatchObject({ matrix: { python: ['3.10', '3.14'] } })
    const pythonCompatSteps = JSON.stringify(pythonCompat.steps)
    expect(pythonCompatSteps).toContain('dist/deepseek_harness_sdk-$VERSION-py3-none-any.whl')
    expect(pythonCompatSteps).toContain('dist/deepseek_harness_runtime_bin-$VERSION-py3-none-manylinux_2_28_x86_64.whl')
    expect(pythonCompatSteps).not.toContain('--find-links')
    const validateSteps = JSON.stringify(validate.steps)
    const authorize = validate.steps.filter(isRecord).find(step => step.name === 'Authorize publication request')
    if (!isRecord(authorize) || typeof authorize.run !== 'string') {
      throw new TypeError('Python release validation must authorize publication requests')
    }
    expect(validateSteps).toContain('PUBLIC_PYPI_RELEASE_ENABLED')
    expect(authorize).toMatchObject({
      env: {
        PYPI_PUBLISHER_REPOSITORY: '${{ vars.PYPI_PUBLISHER_REPOSITORY }}',
        REPOSITORY: '${{ github.repository }}',
      },
    })
    expect(authorize.run).toContain('[ "$REPOSITORY" = "$PYPI_PUBLISHER_REPOSITORY" ]')
    expect(authorize.run).toContain('[ "$REF_TYPE" = tag ] && [ "$REF_NAME" = "dsh-v$REPOSITORY_VERSION" ]')
    const checkContents = validate.steps.filter(isRecord).find(step => step.name === 'Check release contents')
    expect(checkContents?.env).toEqual({ VERSION: '${{ steps.version.outputs.version }}' })
    expect(checkContents?.run).toContain('release["verify_release_contents"](Path("dist"), os.environ["VERSION"])')
    expect(publishRuntime).toMatchObject({
      if: "github.event_name == 'workflow_dispatch' && inputs.publish",
      needs: 'validate',
      environment: 'pypi-runtime',
      permissions: { contents: 'read', 'id-token': 'write' },
    })
    expect(publishSdk).toMatchObject({
      if: "github.event_name == 'workflow_dispatch' && inputs.publish",
      needs: ['validate', 'publish-runtime'],
      environment: 'pypi',
      permissions: { contents: 'read', 'id-token': 'write' },
    })
    const runtimeSteps = publishRuntime.steps.filter(isRecord)
    const sdkSteps = publishSdk.steps.filter(isRecord)
    const runtimePublish = runtimeSteps.find(step => step.name === 'Publish runtime wheels')
    const sdkPublish = sdkSteps.find(step => step.name === 'Publish SDK wheel')
    const runtimeHashes = runtimeSteps.find(step => step.name === 'Verify release artifact hashes')
    const sdkHashes = sdkSteps.find(step => step.name === 'Verify release artifact hashes')
    expect([...runtimeSteps, ...sdkSteps].some(
      step => typeof step.uses === 'string' && step.uses.startsWith('actions/checkout@'),
    )).toBe(false)
    expect([...runtimeSteps, ...sdkSteps].filter(
      step => step.uses === 'pypa/gh-action-pypi-publish@release/v1',
    )).toHaveLength(2)
    expect(runtimePublish).toMatchObject({
      with: { 'packages-dir': 'dist/runtime/', attestations: false },
    })
    expect(sdkPublish).toMatchObject({
      with: { 'packages-dir': 'dist/sdk/', attestations: false },
    })
    expect(runtimeHashes).toMatchObject({ run: 'cd dist && sha256sum -c SHA256SUMS' })
    expect(sdkHashes).toMatchObject({ run: 'cd dist && sha256sum -c SHA256SUMS' })
  })

  it('exposes the native wheel builder to the release caller with normalized versions', () => {
    const workflow = loadWorkflow('.github/workflows/build-exe-for-python-sdk.yml')
    expect(Object.keys(workflow.on as Record<string, unknown>).sort()).toEqual(['workflow_call', 'workflow_dispatch'])
    const call = workflowEvent(workflow, 'workflow_call')
    const plan = workflowJob(workflow, 'plan')
    const build = workflowJob(workflow, 'build')
    if (!isRecord(call.inputs) || !isRecord(call.secrets) || !Array.isArray(plan.steps) || !Array.isArray(build.steps)) {
      throw new TypeError('Python wheel builder must define workflow_call inputs and plan steps')
    }

    const buildSteps: unknown[] = build.steps
    const manylinuxAddon = buildSteps.find(step => isRecord(step) && step.name === 'Rebuild Linux node-pty against manylinux 2.28')
    const macosCheck = buildSteps.find(step => isRecord(step) && step.name === 'Check macOS payload architecture and deployment target')
    const manylinuxSmoke = buildSteps.find(step => isRecord(step) && step.name === 'Run wheel in a manylinux 2.28 container')
    const cleanVenvPosix = buildSteps.find(step => isRecord(step) && step.name === 'Install local SDK and runtime wheels into a clean venv (POSIX)')
    const cleanVenvWindows = buildSteps.find(step => isRecord(step) && step.name === 'Install local SDK and runtime wheels into a clean venv (Windows)')
    const installedKeylessPosix = buildSteps.find(step => isRecord(step) && step.name === 'Run installed-wheel keyless black-box tests (POSIX)')
    const installedKeylessWindows = buildSteps.find(step => isRecord(step) && step.name === 'Run installed-wheel keyless black-box tests (Windows)')
    const realApiPreflightPosix = buildSteps.find(step => isRecord(step) && step.name === 'Preflight installed-wheel real API test (POSIX)')
    const realApiPreflightWindows = buildSteps.find(step => isRecord(step) && step.name === 'Preflight installed-wheel real API test (Windows)')
    const installedRealApiPosix = buildSteps.find(step => isRecord(step) && step.name === 'Run installed-wheel real API black-box test (POSIX)')
    const installedRealApiWindows = buildSteps.find(step => isRecord(step) && step.name === 'Run installed-wheel real API black-box test (Windows)')
    if (!isRecord(macosCheck) || typeof macosCheck.run !== 'string'
      || !isRecord(cleanVenvPosix) || !isRecord(cleanVenvWindows)
      || !isRecord(installedKeylessPosix) || !isRecord(installedKeylessWindows)
      || !isRecord(realApiPreflightPosix) || !isRecord(realApiPreflightWindows)
      || !isRecord(installedRealApiPosix) || !isRecord(installedRealApiWindows)) {
      throw new TypeError('Python wheel builder must define native POSIX and Windows installed-wheel steps')
    }
    expect(call.inputs).toHaveProperty('targets')
    expect(call.inputs).toMatchObject({
      ci: { type: 'boolean', default: false },
      release: { type: 'boolean', default: false },
    })
    expect(call.secrets).toMatchObject({
      DEEPSEEK_API_KEY_EXTERNAL: { required: false },
    })
    expect(workflow.concurrency).toMatchObject({
      group: 'build-single-exe-${{ github.workflow }}-${{ github.ref }}',
    })
    expect(build.defaults).toBeUndefined()
    expect(plan.if).toContain('inputs.ci')
    expect(plan.if).toContain('inputs.release')
    expect(JSON.stringify(plan.steps)).toContain('pep440_version')
    const workflowJson = JSON.stringify(workflow)
    expect(workflowJson).toContain('macosx_14_0_arm64')
    expect(workflowJson).toContain('macosx_14_0_x86_64')
    expect(workflowJson).toContain('node24-macos-x64')
    expect(workflowJson).toContain('macos-15-intel')
    expect(workflowJson).toContain('win_amd64')
    expect(workflowJson).toContain('node24-win-x64')
    expect(workflowJson).toContain('windows-2025')
    expect(workflowJson).toContain('dist-python/$SDK_WHEEL')
    expect(workflowJson).toContain('dist-python/$RUNTIME_WHEEL')
    expect(workflowJson).toContain('/work/dist-python/$SDK_WHEEL')
    expect(workflowJson).toContain('/work/dist-python/$RUNTIME_WHEEL')
    expect(workflowJson).not.toContain('--find-links dist-python')
    expect(workflowJson).not.toContain('--find-links /work/dist-python')
    expect(workflowJson).not.toContain('cygpath')
    expect(manylinuxAddon).toMatchObject({ if: "runner.os == 'Linux'" })
    expect(JSON.stringify(manylinuxAddon)).toContain('manylinux_2_28_x86_64')
    expect(JSON.stringify(manylinuxAddon)).toContain('manylinux_2_28_aarch64')
    expect(JSON.stringify(manylinuxAddon)).toContain('npm_config_build_from_source=true pnpm --config.verifyDepsBeforeRun=false run install')
    expect(JSON.stringify(manylinuxAddon)).toContain('pnpm_setup_root')
    expect(JSON.stringify(manylinuxAddon)).toContain('$pnpm_setup_root:$pnpm_setup_root:ro')
    expect(JSON.stringify(manylinuxAddon)).toContain('node-pty-glibc-versions.txt')
    expect(JSON.stringify(manylinuxAddon)).toContain('le 2.28')
    expect(macosCheck).toMatchObject({ if: "runner.os == 'macOS'" })
    expect(macosCheck.run).toContain('scripts/check-macos-deployment-target.py')
    expect(macosCheck.run).toContain('lipo "$payload" -verify_arch')
    expect(macosCheck.run).toContain('$EXE-rg')
    expect(macosCheck.run).toContain('$EXE-spawn-helper')
    expect(JSON.stringify(installedKeylessPosix)).toContain('--scenario all')
    expect(JSON.stringify(installedKeylessPosix)).toContain('env -u PYTHONPATH')
    expect(JSON.stringify(installedKeylessWindows)).toContain('--scenario all --installed-wheel')
    expect(installedKeylessWindows).toMatchObject({ if: "runner.os == 'Windows'", shell: 'pwsh' })
    expect(cleanVenvWindows).toMatchObject({ if: "runner.os == 'Windows'", shell: 'pwsh' })
    expect(JSON.stringify(cleanVenvWindows)).toContain('Scripts\\\\python.exe')
    expect(realApiPreflightPosix).toMatchObject({
      env: { DEEPSEEK_API_KEY: '${{ secrets.DEEPSEEK_API_KEY_EXTERNAL }}' },
    })
    expect(String(realApiPreflightPosix.if)).toContain('inputs.ci')
    expect(String(realApiPreflightPosix.if)).toContain('head.repo.fork')
    expect(String(realApiPreflightPosix.if)).toContain('dependabot[bot]')
    expect(realApiPreflightWindows).toMatchObject({ shell: 'pwsh' })
    for (const step of [installedRealApiPosix, installedRealApiWindows]) {
      expect(step).toMatchObject({
        env: {
          DEEPSEEK_API_KEY: '${{ secrets.DEEPSEEK_API_KEY_EXTERNAL }}',
          DEEPSEEK_BASE_URL: 'https://api.deepseek.com/anthropic',
        },
      })
    }
    expect(JSON.stringify(installedRealApiPosix)).toContain('--scenario sdk-live')
    expect(JSON.stringify(installedRealApiPosix)).toContain('-u DSH_RUNTIME_MODE')
    expect(installedRealApiWindows).toMatchObject({ shell: 'pwsh' })
    expect(JSON.stringify(installedRealApiWindows)).toContain('--scenario sdk-live --installed-wheel')
    expect(manylinuxSmoke).toMatchObject({ if: "runner.os == 'Linux'" })
    expect(JSON.stringify(manylinuxSmoke)).toContain('-e DSH_TELEMETRY_DISABLED')
  })

  it.each([
    ['POSIX', 'posix', "runner.os != 'Windows'"],
    ['Windows', 'windows', "runner.os == 'Windows'"],
  ])('runs native command regressions through the installed %s wheels', (platform, suffix, condition) => {
    const build = workflowJob(loadWorkflow('.github/workflows/build-exe-for-python-sdk.yml'), 'build')
    if (!Array.isArray(build.steps)) throw new TypeError('Python wheel builder must define steps')
    const steps = build.steps.filter(isRecord)
    const installIndex = steps.findIndex(step => step.id === `smoke-venv-${suffix}`)
    const testIndex = steps.findIndex(step => step.name === `Run installed-wheel native command tests (${platform})`)
    expect(installIndex).toBeGreaterThanOrEqual(0)
    expect(testIndex).toBeGreaterThan(installIndex)
    const install = steps[installIndex]
    const test = steps[testIndex]
    expect(install?.run).toContain('pytest>=8.0')
    expect(test).toMatchObject({ if: condition })
    expect(test).not.toHaveProperty('continue-on-error')
    expect(test?.run).toContain(`"\${{ steps.smoke-venv-${suffix}.outputs.python }}" -I`)
    expect(test?.run).toContain('run_installed_commands.py')
    if (platform === 'Windows') {
      expect(test).toHaveProperty('shell', 'pwsh')
      expect(test?.run).toContain('if ($LASTEXITCODE -ne 0) { throw')
    }
  })

  it('uses the shared macOS deployment-target check in GitLab', () => {
    const workflow = loadWorkflow('.gitlab-ci.yml')
    const runtimeWheel = workflow['.runtime-wheel']
    if (!isRecord(runtimeWheel) || !Array.isArray(runtimeWheel.script)) {
      throw new TypeError('GitLab CI must define the runtime wheel script')
    }
    const runtimeScript: unknown[] = runtimeWheel.script
    const macosCheck = runtimeScript.find(
      step => typeof step === 'string' && step.includes('${PLATFORM#macos-}'),
    )
    if (typeof macosCheck !== 'string') {
      throw new TypeError('GitLab CI must check the macOS deployment target')
    }

    expect(macosCheck).toContain('scripts/check-macos-deployment-target.py')
    expect(macosCheck).toContain('lipo "$payload" -verify_arch')
    expect(macosCheck).toContain('"$EXE" "$EXE-rg" "$EXE-spawn-helper"')
  })

  it('builds the macOS x64 wheel on the matching GitLab runner', () => {
    const workflow = loadWorkflow('.gitlab-ci.yml')
    const macosX64 = workflow['runtime-macos-x64']
    const publish = workflow['publish-python']
    if (!isRecord(macosX64) || !isRecord(publish) || !Array.isArray(publish.needs)) {
      throw new TypeError('GitLab CI must define the macOS x64 runtime and publication jobs')
    }

    expect(macosX64.tags).toEqual(['macos-x64'])
    expect(macosX64.variables).toMatchObject({ PKG_TARGET: 'node24-macos-x64', PLATFORM: 'macos-x64' })
    expect(publish.needs).toContainEqual({ job: 'runtime-macos-x64', artifacts: true })
    expect(JSON.stringify(publish.script)).toContain('macosx_14_0_x86_64.whl')
  })

  it('builds and black-box tests the Windows x64 wheel in GitLab', () => {
    const workflow = loadWorkflow('.gitlab-ci.yml')
    const windows = workflow['runtime-windows-x64']
    const publish = workflow['publish-python']
    if (!isRecord(windows) || !Array.isArray(windows.before_script) || !Array.isArray(windows.script)
      || !isRecord(publish) || !Array.isArray(publish.needs)) {
      throw new TypeError('GitLab CI must define the Windows runtime and aggregate publication jobs')
    }

    expect(windows.tags).toEqual(['windows-x64'])
    expect(windows.variables).toMatchObject({ PKG_TARGET: 'node24-win-x64', PLATFORM: 'win-x64' })
    expect(JSON.stringify(windows.before_script)).toContain('.ci-python\\\\Scripts')
    expect(JSON.stringify(windows.before_script)).toContain('[IO.Path]::PathSeparator')
    expect(JSON.stringify(windows.script)).toContain('win_amd64.whl')
    expect(JSON.stringify(windows.script)).toContain('--scenario all --installed-wheel')
    expect(publish.needs).toContainEqual({ job: 'runtime-windows-x64', artifacts: true })
  })
})

const readTokenExpression = '${{ steps.read-token.outputs.token }}'

function expectApprovalReadSetup(steps: Record<string, unknown>[]) {
  const checkout = steps.find(step => step.name === 'Check out trusted approval policy')
  expect(checkout).toMatchObject({
    uses: 'actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1',
    with: {
      ref: '${{ github.event.repository.default_branch }}',
      token: readTokenExpression,
      'persist-credentials': false,
    },
  })
  const readToken = steps.find(step => step.id === 'read-token')
  expect(readToken).toMatchObject({
    name: 'Create read token',
    'continue-on-error': true,
    uses: 'actions/create-github-app-token@bcd2ba49218906704ab6c1aa796996da409d3eb1',
  })
  expect(readToken?.with).toEqual({
    'client-id': '${{ vars.DSH_APPROVAL_APP_CLIENT_ID }}',
    'private-key': '${{ secrets.DSH_APPROVAL_APP_PRIVATE_KEY }}',
    owner: 'deepseek-harness',
    repositories: 'deepseek-harness',
    'permission-contents': 'read',
    'permission-pull-requests': 'read',
  })
  const readGuardIndex = steps.findIndex(step => step.name === 'Require read token')
  expect(readGuardIndex).toBeGreaterThan(steps.indexOf(readToken!))
  expect(readGuardIndex).toBeLessThan(steps.indexOf(checkout!))
  expect(steps[readGuardIndex]).toMatchObject({
    env: { READ_TOKEN: '${{ steps.read-token.outputs.token }}' },
    shell: 'bash',
  })
  expect(String(steps[readGuardIndex]?.run)).toContain('if [ -z "$READ_TOKEN" ]; then')
  expect(String(steps[readGuardIndex]?.run)).toContain('exit 1')
  return { checkout, readToken }
}

// The job token carries no permissions in these workflows. Checkout, setup-node, setup-python, and every
// repository read must use the read token minted before checkout; a missing explicit token would
// let the action fall back to its implicit `github.token` default.
function workflowTokenViolations(workflow: unknown): string[] {
  const violations: string[] = []
  if (!isRecord(workflow)) return ['workflow must be an object']
  if (!isRecord(workflow.permissions) || Object.keys(workflow.permissions).length !== 0) {
    violations.push('workflow permissions must be empty')
  }
  const serialized = JSON.stringify(workflow)
  if (serialized.includes('github.token')) violations.push('workflow must not reference the job token')
  if (serialized.includes('GITHUB_TOKEN')) violations.push('workflow must not pass GITHUB_TOKEN')
  if (!isRecord(workflow.jobs)) return [...violations, 'workflow must define jobs']
  for (const [jobName, job] of Object.entries(workflow.jobs)) {
    if (!isRecord(job) || !Array.isArray(job.steps)) continue
    const steps = job.steps.filter(isRecord)
    const guard = steps.findIndex(step => typeof step.run === 'string'
      && step.run.includes('-z "$READ_TOKEN"') && step.run.includes('exit 1'))
    if (guard === -1) violations.push(`${jobName}: missing read-token guard`)
    for (const [index, step] of steps.entries()) {
      if (typeof step.uses !== 'string'
        || (!step.uses.startsWith('actions/checkout@') && !step.uses.startsWith('actions/setup-python@')
          && !step.uses.startsWith('actions/setup-node@'))) continue
      if (!isRecord(step.with) || step.with.token !== readTokenExpression) {
        violations.push(`${jobName}: ${step.uses} must pass the read token explicitly`)
      }
      if (guard !== -1 && index < guard) violations.push(`${jobName}: ${step.uses} runs before the read-token guard`)
    }
  }
  return violations
}

function workflowStepsForTest(workflow: Record<string, unknown>, jobName: string): Record<string, unknown>[] {
  const job = workflowJob(workflow, jobName)
  if (!Array.isArray(job.steps)) throw new TypeError(`${jobName} must define steps`)
  if (!job.steps.every(isRecord)) throw new TypeError(`${jobName} steps must be records`)
  return job.steps
}

function removeWorkflowStep(steps: Record<string, unknown>[], name: string): void {
  const index = steps.findIndex(step => step.name === name)
  if (index === -1) throw new TypeError(`missing workflow step: ${name}`)
  steps.splice(index, 1)
}

function expectImplicitDefaultDetected(
  workflow: Record<string, unknown>,
  jobName: string,
  mutate: (steps: Record<string, unknown>[]) => void,
  violation: string,
): void {
  const clone = structuredClone(workflow)
  mutate(workflowStepsForTest(clone, jobName))
  expect(workflowTokenViolations(clone)).toContain(violation)
}

describe('Weighted approval workflow', () => {
  it('reconciles delegations from the trusted default branch after pull request and review updates', () => {
    const publisher = loadWorkflow('.github/workflows/weighted-approval.yml')
    const reviewEvent = loadWorkflow('.github/workflows/weighted-approval-review-event.yml')
    const pullRequest = workflowEvent(publisher, 'pull_request_target')
    const workflowRun = workflowEvent(publisher, 'workflow_run')
    const review = workflowEvent(reviewEvent, 'pull_request_review')
    const job = workflowJob(publisher, 'reconcile-delegations')
    const machineJob = workflowJob(publisher, 'evaluate-machine')
    const recordJob = workflowJob(reviewEvent, 'record-review-event')
    if (!isRecord(publisher.on)) throw new TypeError('weighted-approval workflow must define events')
    if (!isRecord(reviewEvent.on)) throw new TypeError('weighted-approval review event workflow must define events')
    if (!Array.isArray(job.steps)) throw new TypeError('weighted-approval job must define steps')
    if (!Array.isArray(recordJob.steps)) throw new TypeError('weighted-approval review event job must define steps')
    const steps = job.steps.filter(isRecord)
    const recordSteps = recordJob.steps.filter(isRecord)
    const record = recordSteps.find(step => step.name === 'Record review event')

    expect(publisher.name).toBe('weighted-approval')
    expect(Object.keys(publisher.on)).toEqual(['pull_request_target', 'issue_comment', 'workflow_run'])
    expect(workflowEvent(publisher, 'issue_comment').types).toEqual(['created', 'edited', 'deleted'])
    expect(pullRequest.types).toEqual(['opened', 'synchronize', 'reopened', 'ready_for_review', 'converted_to_draft', 'edited'])
    expect(workflowRun).toEqual({ workflows: ['weighted-approval-review-event'], types: ['completed'] })
    expect(reviewEvent.name).toBe('weighted-approval-review-event')
    expect(reviewEvent['run-name']).toBe('weighted-approval-review-event:${{ github.event.pull_request.number }}')
    expect(Object.keys(reviewEvent.on)).toEqual(['pull_request_review'])
    // A review body edit changes no approval state; only a submission or dismissal re-evaluates.
    expect(review.types).toEqual(['submitted', 'dismissed'])
    expect(reviewEvent.permissions).toEqual({})
    expect(publisher.permissions).toEqual({})
    expect(publisher.concurrency).toEqual({
      group: "weighted-approval-${{ ((github.event_name == 'pull_request_target' && (github.event.pull_request.state != 'open' || "
        + "(github.event.action == 'edited' && github.event.changes.base.ref == null))) || "
        + "(github.event_name == 'workflow_run' && github.event.workflow_run.conclusion != 'success') || "
        + "(github.event_name == 'issue_comment' && (!github.event.issue.pull_request || github.event.issue.state != 'open' || "
        + 'github.event.comment.user.id == 345756341 || '
        + "(!contains(github.event.comment.body, '/delegate') && !contains(github.event.changes.body.from, '/delegate'))))) && "
        + "format('ignored:{0}', github.run_id) || "
        + "((github.event.pull_request.number || github.event.issue.number) && format('weighted-approval-review-event:{0}', github.event.pull_request.number || github.event.issue.number) || "
        + 'github.event.workflow_run.display_title) }}',
      'cancel-in-progress': false,
    })
    expect(job).toMatchObject({
      if: "(github.event_name != 'pull_request_target' || github.event.pull_request.state == 'open') && "
        + "(github.event_name != 'pull_request_target' || github.event.action != 'edited' || github.event.changes.base.ref != null) && "
        + "(github.event_name != 'workflow_run' || github.event.workflow_run.conclusion == 'success') && "
        + "(github.event_name != 'issue_comment' || (github.event.issue.pull_request && github.event.issue.state == 'open' &&\n"
        + '  github.event.comment.user.id != 345756341 &&\n'
        + "  (contains(github.event.comment.body, '/delegate') || contains(github.event.changes.body.from, '/delegate'))))",
      name: 'weighted approval delegations',
      outputs: { dismissed: '${{ steps.reconcile.outputs.dismissed }}' },
      'runs-on': 'ubuntu-latest',
      'timeout-minutes': 5,
    })
    const { checkout, readToken } = expectApprovalReadSetup(steps)
    const delegationToken = steps.find(step => step.id === 'delegation-token')
    expect(delegationToken).toMatchObject({
      name: 'Create delegation token',
      uses: 'actions/create-github-app-token@bcd2ba49218906704ab6c1aa796996da409d3eb1',
    })
    expect(delegationToken?.with).toEqual({
      'client-id': '${{ vars.DSH_APPROVAL_APP_CLIENT_ID }}',
      'private-key': '${{ secrets.DSH_APPROVAL_APP_PRIVATE_KEY }}',
      owner: 'deepseek-harness',
      repositories: 'deepseek-harness',
      'permission-pull-requests': 'write',
    })
    expect(steps.indexOf(delegationToken!)).toBeGreaterThan(steps.indexOf(checkout!))
    expect(steps.filter(step => JSON.stringify(step).includes('DSH_APPROVAL_APP_PRIVATE_KEY'))).toEqual([readToken, delegationToken])
    expect(steps.at(-1)).toEqual({
      id: 'reconcile',
      name: 'Reconcile delegated reviews',
      env: {
        READ_TOKEN: readTokenExpression,
        DELEGATION_TOKEN: '${{ steps.delegation-token.outputs.token }}',
      },
      run: 'node .github/review-ownership/check-approval.mjs',
    })
    expect(job.permissions).toBeUndefined()
    expect(machineJob).toMatchObject({
      needs: 'reconcile-delegations',
      // The called workflow owns the review scope and the event filters.
      if: "always() && needs.reconcile-delegations.outputs.dismissed == 'true'",
      uses: './.github/workflows/weighted-approval-machine.yml',
    })
    expect(machineJob.permissions).toEqual({})
    expect(machineJob.secrets).toEqual({
      DSH_APPROVAL_BOT_TOKEN: '${{ secrets.DSH_APPROVAL_BOT_TOKEN }}',
      DSH_APPROVAL_APP_PRIVATE_KEY: '${{ secrets.DSH_APPROVAL_APP_PRIVATE_KEY }}',
    })
    expect(recordJob).toMatchObject({
      if: "github.event.pull_request.state == 'open'",
      name: 'record weighted approval review event',
      'runs-on': 'ubuntu-latest',
      'timeout-minutes': 2,
    })
    expect(record).toBeDefined()
    expect(record?.run).toBe("echo 'Recorded a weighted approval review event.'")
    expect(recordSteps).toHaveLength(1)
    expect(workflowTokenViolations(publisher)).toEqual([])
    expect(JSON.stringify(publisher)).not.toContain('github.token')
    expect(JSON.stringify(publisher)).not.toContain('GITHUB_TOKEN')
    expect(JSON.stringify(publisher)).not.toContain('github.event.pull_request.head')
    expect([...new Set(JSON.stringify(publisher).match(/secrets\.[A-Za-z0-9_]+/gu))]).toEqual(['secrets.DSH_APPROVAL_APP_PRIVATE_KEY', 'secrets.DSH_APPROVAL_BOT_TOKEN'])
    expect(JSON.stringify(reviewEvent)).not.toContain('github.token')
    expect(JSON.stringify(reviewEvent)).not.toContain('secrets.')
  })

  it('re-evaluates head, base, lifecycle, draft, delegated comments, and successful signal runs', () => {
    const publisher = loadWorkflow('.github/workflows/weighted-approval.yml')
    const machine = loadWorkflow('.github/workflows/weighted-approval-machine.yml')
    const publishCondition = workflowJob(publisher, 'reconcile-delegations').if
    const machineJob = workflowJob(machine, 'evaluate')
    const reviewJob = workflowJob(machine, 'review_coverage')
    const machineCondition = machineJob.if
    const reviewCondition = reviewJob.if
    if (typeof publishCondition !== 'string' || typeof machineCondition !== 'string' || typeof reviewCondition !== 'string') {
      throw new TypeError('weighted approval jobs must define trigger conditions')
    }
    const format = (template: string, ...values: unknown[]): string =>
      template.replace(/\{(\d+)\}/gu, (_placeholder: string, index: string) => String(values[Number(index)]))
    const contains = (value: unknown, search: unknown): boolean =>
      typeof value === 'string' && typeof search === 'string' && value.includes(search)
    const context = (github: Record<string, unknown>): Record<string, unknown> => ({
      github,
      always: () => true,
      cancelled: () => false,
      contains,
      format,
      inputs: {},
      vars: { DSH_APPROVAL_REVIEW_SCOPE: 'all' },
    })
    // issue_comment and workflow_run payloads have no top-level pull_request. The group expression
    // reads its number with GitHub's null-safe access, so the fixtures supply it for the
    // JavaScript evaluation.
    const approvalAppUserId = 345_756_341
    const pullRequest = { number: 42 }
    const pullRequestEvent = (action: string, changes: Record<string, unknown>): Record<string, unknown> => ({
      event_name: 'pull_request_target',
      run_id: '9001',
      event: { action, changes, pull_request: { ...pullRequest, state: 'open' } },
    })
    const comment = (body: string, previous: string | null = null, userId = 4): Record<string, unknown> => ({
      event_name: 'issue_comment',
      run_id: '9001',
      event: {
        issue: { number: 42, pull_request: {}, state: 'open' },
        comment: { body, user: { id: userId } },
        changes: { body: { from: previous } },
        pull_request: pullRequest,
      },
    })
    const appComment = (body: string, previous: string | null = null): Record<string, unknown> =>
      comment(body, previous, approvalAppUserId)
    const workflowRun = (conclusion: string): Record<string, unknown> => ({
      event_name: 'workflow_run',
      run_id: '9001',
      event: {
        workflow_run: { conclusion, display_title: 'weighted-approval-review-event:42' },
        pull_request: pullRequest,
      },
    })
    const condition = (value: string, github: Record<string, unknown>): unknown =>
      runInNewContext(value, context(github), { timeout: 1000 })
    const group = (value: unknown, github: Record<string, unknown>): string => {
      if (!isRecord(value) || typeof value.group !== 'string') {
        throw new TypeError('weighted approval jobs must define a concurrency group')
      }
      const match = /\$\{\{([\s\S]+?)\}\}/u.exec(value.group)
      if (match === null) throw new TypeError('weighted approval concurrency group must contain an expression')
      const expression = match[1]
      if (expression === undefined) throw new TypeError('weighted approval concurrency group must contain an expression')
      return value.group.replace(match[0], String(runInNewContext(expression, { github, contains, inputs: {}, format }, { timeout: 1000 })))
    }
    const cases: Array<[string, Record<string, unknown>, boolean]> = [
      ['title edit', pullRequestEvent('edited', { base: {}, title: { from: 'Old title' } }), false],
      ['body edit', pullRequestEvent('edited', { base: {}, body: { from: 'Old body' } }), false],
      ['base retarget', pullRequestEvent('edited', { base: { ref: { from: '0' } } }), true],
      ['current /delegate', comment('/delegate @reviewer'), true],
      ['previous /delegate', comment('plain text', '/delegate @reviewer'), true],
      ['human command edited to status marker', comment('<!-- weighted-approval -->\n/delegate @reviewer', '/delegate @reviewer'), true],
      ['human status marker edited to command', comment('/delegate @reviewer', '<!-- weighted-approval -->\nApproval score: 1/2'), true],
      ['app status comment mentioning /delegate', appComment('<!-- weighted-approval -->\nComment /delegate @reviewer to delegate.'), false],
      ['app comment edited from /delegate', appComment('Approval score: 1/2', '/delegate @reviewer'), false],
      ['status comment', comment('<!-- weighted-approval -->\nApproval score: 1/2'), false],
      ['plain chat', comment('plain text'), false],
      ['failed review signal', workflowRun('failure'), false],
      ['successful review signal', workflowRun('success'), true],
    ]
    for (const action of ['opened', 'synchronize', 'reopened', 'ready_for_review', 'converted_to_draft']) {
      cases.push([action, pullRequestEvent(action, {}), true])
    }
    for (const [label, github, scores] of cases) {
      const suffix = scores ? 'weighted-approval-review-event:42' : 'ignored:9001'
      expect(condition(publishCondition, github), label).toBe(scores)
      expect(condition(machineCondition, github), label).toBe(scores)
      expect(condition(reviewCondition, github), label).toBe(scores)
      expect(group(publisher.concurrency, github), label).toBe(`weighted-approval-${suffix}`)
      expect(group(machineJob.concurrency, github), label).toBe(`weighted-approval-machine-${suffix}`)
      expect(group(reviewJob.concurrency, github), label).toBe(`weighted-approval-review-coverage-${suffix}`)
    }
    expect(runInNewContext(machineCondition, {
      ...context(pullRequestEvent('opened', {})),
      cancelled: () => true,
    }, { timeout: 1000 })).toBe(false)
    // Red control: the immutable App author is what keeps the publisher's own comment from scoring
    // when its text mentions /delegate. Removing that guard from the real expression makes the App
    // comment score. The human marker edits above still score because author identity, not content,
    // selects the skip.
    const authorGuard = 'github.event.comment.user.id != 345756341'
    const appCommentMentioningDelegate = appComment('<!-- weighted-approval -->\nComment /delegate @reviewer to delegate.')
    for (const conditionText of [publishCondition, machineCondition, reviewCondition]) {
      const unguarded = conditionText.replaceAll(authorGuard, 'true')
      expect(unguarded).not.toBe(conditionText)
      expect(condition(unguarded, appCommentMentioningDelegate)).toBe(true)
    }
  })
})

describe('Weighted approval machine workflow', () => {
  it('comments and approves from the trusted default branch after pull request and review updates', () => {
    const publisher = loadWorkflow('.github/workflows/weighted-approval-machine.yml')
    const pullRequest = workflowEvent(publisher, 'pull_request_target')
    const workflowRun = workflowEvent(publisher, 'workflow_run')
    const job = workflowJob(publisher, 'evaluate')
    if (!isRecord(publisher.on)) throw new TypeError('weighted-approval workflow must define events')
    if (!Array.isArray(job.steps)) throw new TypeError('weighted-approval job must define steps')
    const steps = job.steps.filter(isRecord)

    expect(publisher.name).toBe('weighted-approval-machine')
    expect(Object.keys(publisher.on)).toEqual(['pull_request_target', 'issue_comment', 'workflow_run', 'workflow_dispatch', 'workflow_call'])
    expect(workflowEvent(publisher, 'workflow_dispatch').inputs).toEqual({
      pull_number: { description: 'Open pull request to re-evaluate', type: 'string', required: true },
    })
    expect(publisher.on.workflow_call).toEqual({
      secrets: {
        DSH_APPROVAL_APP_PRIVATE_KEY: { description: 'Approval App private key for the read and status-comment tokens', required: true },
        DSH_APPROVAL_BOT_TOKEN: { description: "Approval credential supplied by the called job's protected environment", required: true },
      },
    })
    expect(job.environment).toBe('weighted-approval')
    expect(workflowEvent(publisher, 'issue_comment').types).toEqual(['created', 'edited', 'deleted'])
    expect(pullRequest.types).toEqual(['opened', 'synchronize', 'reopened', 'ready_for_review', 'converted_to_draft', 'edited'])
    expect(workflowRun).toEqual({ workflows: ['weighted-approval-review-event'], types: ['completed'] })
    expect(publisher.permissions).toEqual({})
    expect(job.permissions).toBeUndefined()
    expect(publisher.concurrency).toBeUndefined()
    if (!isRecord(publisher.jobs)) throw new TypeError('weighted approval workflow must define jobs')
    expect(Object.keys(publisher.jobs)).toEqual(['review_coverage', 'evaluate'])
    expect(job.concurrency).toEqual({
      group: "weighted-approval-machine-${{ ((github.event_name == 'pull_request_target' && (github.event.pull_request.state != 'open' || "
        + "(github.event.action == 'edited' && github.event.changes.base.ref == null))) || "
        + "(github.event_name == 'workflow_dispatch' && github.ref != format('refs/heads/{0}', github.event.repository.default_branch)) || "
        + "(github.event_name == 'workflow_run' && github.event.workflow_run.conclusion != 'success') || "
        + "(github.event_name == 'issue_comment' && (!github.event.issue.pull_request || github.event.issue.state != 'open' || "
        + 'github.event.comment.user.id == 345756341 || '
        + "(!contains(github.event.comment.body, '/delegate') && !contains(github.event.changes.body.from, '/delegate'))))) && "
        + "format('ignored:{0}', github.run_id) || "
        + "((inputs.pull_number || github.event.pull_request.number || github.event.issue.number) && format('weighted-approval-review-event:{0}', inputs.pull_number || github.event.pull_request.number || github.event.issue.number) || "
        + 'github.event.workflow_run.display_title) }}',
      'cancel-in-progress': false,
    })
    expect(job).toMatchObject({
      needs: 'review_coverage',
      if: "!cancelled() && (vars.DSH_APPROVAL_REVIEW_SCOPE == 'all' || (vars.DSH_APPROVAL_REVIEW_SCOPE != '' &&\n"
        + "  (github.event_name == 'workflow_run' && github.event.workflow_run.display_title == format('weighted-approval-review-event:{0}', vars.DSH_APPROVAL_REVIEW_SCOPE) ||\n"
        + "  vars.DSH_APPROVAL_REVIEW_SCOPE == format('{0}', inputs.pull_number || github.event.pull_request.number || github.event.issue.number)))) &&\n"
        + "(github.event_name != 'workflow_dispatch' || github.ref == format('refs/heads/{0}', github.event.repository.default_branch)) && "
        + "(github.event_name != 'pull_request_target' || github.event.pull_request.state == 'open') && "
        + "(github.event_name != 'pull_request_target' || github.event.action != 'edited' || github.event.changes.base.ref != null) && "
        + "(github.event_name != 'workflow_run' || github.event.workflow_run.conclusion == 'success') && "
        + "(github.event_name != 'issue_comment' || (github.event.issue.pull_request && github.event.issue.state == 'open' &&\n"
        + '  github.event.comment.user.id != 345756341 &&\n'
        + "  (contains(github.event.comment.body, '/delegate') || contains(github.event.changes.body.from, '/delegate'))))",
      name: 'weighted approval review',
      'runs-on': 'ubuntu-latest',
      'timeout-minutes': 5,
    })
    const { checkout, readToken } = expectApprovalReadSetup(steps)
    // The machine workflow mints one repository-scoped App token for the status comment. It carries
    // pull-requests write only, and a failed mint leaves the final step to retract a stale review.
    const token = steps.find(step => step.id === 'comment-token')
    expect(token).toMatchObject({
      name: 'Create comment token',
      'continue-on-error': true,
      uses: 'actions/create-github-app-token@bcd2ba49218906704ab6c1aa796996da409d3eb1',
    })
    expect(token?.with).toEqual({
      'client-id': '${{ vars.DSH_APPROVAL_APP_CLIENT_ID }}',
      'private-key': '${{ secrets.DSH_APPROVAL_APP_PRIVATE_KEY }}',
      owner: 'deepseek-harness',
      repositories: 'deepseek-harness',
      'permission-pull-requests': 'write',
    })
    const teamToken = steps.find(step => step.id === 'team-token')
    expect(teamToken).toMatchObject({
      name: 'Create team read token',
      if: "vars.DSH_PRODUCT_APPROVAL_TEAM != ''",
      'continue-on-error': true,
      uses: 'actions/create-github-app-token@bcd2ba49218906704ab6c1aa796996da409d3eb1',
    })
    expect(teamToken?.with).toEqual({
      'client-id': '${{ vars.DSH_APPROVAL_APP_CLIENT_ID }}',
      'private-key': '${{ secrets.DSH_APPROVAL_APP_PRIVATE_KEY }}',
      owner: 'deepseek-harness',
      repositories: 'deepseek-harness',
      'permission-members': 'read',
    })
    const setupIndex = steps.findIndex(step => typeof step.uses === 'string' && step.uses.startsWith('actions/setup-python@'))
    const tokenIndex = steps.indexOf(token!)
    const teamTokenIndex = steps.indexOf(teamToken!)
    expect(tokenIndex).toBeGreaterThan(steps.indexOf(checkout!))
    expect(tokenIndex).toBeLessThan(setupIndex)
    expect(teamTokenIndex).toBeGreaterThan(steps.indexOf(checkout!))
    expect(teamTokenIndex).toBeLessThan(setupIndex)
    expect(setupIndex).toBeGreaterThan(steps.indexOf(checkout!))
    expect(steps[setupIndex]?.if).toBeUndefined()
    expect(steps[setupIndex]?.uses).toBe('actions/setup-python@ece7cb06caefa5fff74198d8649806c4678c61a1')
    expect(steps[setupIndex]?.with).toMatchObject({ token: readTokenExpression })
    expect(steps.find(step => step.name === 'Install production lexer')).toMatchObject({
      run: 'python3 -m pip install -r .github/review-ownership/requirements.txt',
    })
    expect(steps.at(-1)).toMatchObject({
      name: 'Evaluate weighted approval',
      run: 'node .github/review-ownership/publish-approval.mjs',
    })
    // The final step receives the configured scope verbatim; an unset variable stays unset. It also
    // receives the read token for repository reads, the PAT for native reviews, and the App token
    // for the status comment; no job token is available to fall back to.
    expect(steps.at(-1)?.env).toEqual({
      READ_TOKEN: '${{ steps.read-token.outputs.token }}',
      TEAM_READ_TOKEN: '${{ steps.team-token.outputs.token }}',
      APPROVAL_TOKEN: '${{ secrets.DSH_APPROVAL_BOT_TOKEN }}',
      COMMENT_TOKEN: '${{ steps.comment-token.outputs.token }}',
      COMMENT_APP_SLUG: '${{ steps.comment-token.outputs.app-slug }}',
      REVIEW_RESULT_JSON: '${{ needs.review_coverage.outputs.review_result }}',
      REVIEW_RESULT_HEAD_SHA: '${{ needs.review_coverage.outputs.head_sha }}',
      DSH_APPROVAL_REVIEW_SCOPE: '${{ vars.DSH_APPROVAL_REVIEW_SCOPE }}',
      DSH_PRODUCT_APPROVAL_TEAM: '${{ vars.DSH_PRODUCT_APPROVAL_TEAM }}',
    })
    expect(steps.at(-1)?.env).not.toHaveProperty('GITHUB_TOKEN')
    expect(steps.filter(step => typeof step.run === 'string' && step.run.startsWith('node .github/review-ownership/publish-approval.mjs'))).toHaveLength(1)
    expect(JSON.stringify(publisher)).not.toContain('GITHUB_RUN_URL')
    expect(JSON.stringify(steps.slice(0, -1))).not.toContain('DSH_APPROVAL_BOT_TOKEN')
    expect(steps.filter(step => JSON.stringify(step).includes('DSH_APPROVAL_APP_PRIVATE_KEY'))).toEqual([readToken, token, teamToken])
    expect(JSON.stringify(steps.slice(0, -1))).not.toContain('COMMENT_TOKEN')
    expect(JSON.stringify(steps.slice(0, -1))).not.toContain('TEAM_READ_TOKEN')
    expect(JSON.stringify(publisher)).not.toContain('permission-issues')
    expect(JSON.stringify(publisher)).not.toContain('github.event.pull_request.head')
    expect(JSON.stringify(publisher)).not.toContain('github.token')
    expect(JSON.stringify(publisher)).not.toContain('GITHUB_TOKEN')
    expect([...new Set(JSON.stringify(publisher).match(/secrets\.[A-Za-z0-9_]+/gu))]).toEqual(['secrets.DSH_APPROVAL_APP_PRIVATE_KEY', 'secrets.DSH_APPROVAL_BOT_TOKEN'])
    expect(workflowTokenViolations(publisher)).toEqual([])
  })

  it('computes advisory review coverage in a read-only job without the PAT', () => {
    const workflow = loadWorkflow('.github/workflows/weighted-approval-machine.yml')
    const evaluateJob = workflowJob(workflow, 'evaluate')
    const job = workflowJob(workflow, 'review_coverage')
    if (!isRecord(job) || !Array.isArray(job.steps) || typeof evaluateJob.if !== 'string' || typeof job.if !== 'string') {
      throw new TypeError('the review coverage job must define steps and a condition')
    }
    const steps = job.steps.filter(isRecord)
    expect(job).toMatchObject({
      name: 'weighted approval review coverage',
      permissions: {},
      'runs-on': 'ubuntu-latest',
      'timeout-minutes': 10,
      outputs: {
        review_result: '${{ steps.review.outputs.review_result }}',
        head_sha: '${{ steps.target.outputs.head_sha }}',
      },
    })
    expect(job.environment).toBeUndefined()
    expect(job.needs).toBeUndefined()
    expect(job.if).toBe(evaluateJob.if.slice('!cancelled() && '.length))
    const readToken = steps.find(step => step.id === 'read-token')
    expect(readToken?.with).toEqual({
      'client-id': '${{ vars.DSH_APPROVAL_APP_CLIENT_ID }}',
      'private-key': '${{ secrets.DSH_APPROVAL_APP_PRIVATE_KEY }}',
      owner: 'deepseek-harness',
      repositories: 'deepseek-harness',
      'permission-contents': 'read',
      'permission-pull-requests': 'read',
    })
    expect(steps.filter(step => JSON.stringify(step).includes('DSH_APPROVAL_APP_PRIVATE_KEY'))).toEqual([readToken])
    expect(JSON.stringify(steps)).not.toContain('DSH_APPROVAL_BOT_TOKEN')
    expect(JSON.stringify(steps)).not.toContain('COMMENT_TOKEN')
    expect(JSON.stringify(steps)).not.toContain('APPROVAL_TOKEN')
    expect(workflowTokenViolations(workflow)).toEqual([])
    expectImplicitDefaultDetected(workflow, 'review_coverage', (steps) => {
      const step = steps.find(value => value.name === 'Check out pull request head')
      if (!isRecord(step) || !isRecord(step.with)) throw new TypeError('review checkout must define with')
      delete step.with.token
    }, 'review_coverage: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 must pass the read token explicitly')
    expectImplicitDefaultDetected(workflow, 'review_coverage', (steps) => {
      removeWorkflowStep(steps, 'Require read token')
    }, 'review_coverage: missing read-token guard')
    expectImplicitDefaultDetected(workflow, 'review_coverage', (steps) => {
      const step = steps.find(value => typeof value.uses === 'string' && value.uses.startsWith('actions/setup-node@'))
      if (!isRecord(step) || !isRecord(step.with)) throw new TypeError('review Node setup must define with')
      delete step.with.token
    }, 'review_coverage: actions/setup-node@v7.0.0 must pass the read token explicitly')

    expect(steps.find(step => step.id === 'target')).toEqual({
      name: 'Resolve review target',
      id: 'target',
      env: { READ_TOKEN: readTokenExpression },
      run: 'node .dsh-policy/.github/review-ownership/resolve-review-target.mjs',
    })
    expect(steps.find(step => step.name === 'Check out trusted approval policy')).toMatchObject({
      uses: 'actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1',
      with: {
        ref: '${{ github.event.repository.default_branch }}',
        token: readTokenExpression,
        path: '.dsh-policy',
        'persist-credentials': false,
      },
    })
    expect(steps.find(step => step.name === 'Check out pull request head')).toMatchObject({
      if: "steps.target.outputs.found == 'true' && steps.target.outputs.draft == 'false'",
      uses: 'actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1',
      with: {
        ref: '${{ steps.target.outputs.head_sha }}',
        token: readTokenExpression,
        'fetch-depth': 1,
        filter: 'blob:none',
        'sparse-checkout': 'README.md',
        'sparse-checkout-cone-mode': false,
      },
    })
    expect(steps.find(step => typeof step.uses === 'string' && step.uses.startsWith('actions/setup-node@'))).toMatchObject({
      name: 'Set up Node.js',
      if: "steps.target.outputs.found == 'true' && steps.target.outputs.draft == 'false'",
      uses: 'actions/setup-node@v7.0.0',
      with: {
        'node-version': '^24.22.3',
        'package-manager-cache': false,
        token: readTokenExpression,
      },
    })
    expect(steps.find(step => step.id === 'review')).toMatchObject({
      name: 'Evaluate review coverage',
      if: "steps.target.outputs.found == 'true' && steps.target.outputs.draft == 'false'",
      uses: 'deepseek-harness/deepseek-harness-check@master',
      env: { CHECK_MODE: 'report', MERGE_POLICY_LANGUAGE: 'en' },
      with: {
        check: 'review',
        token: readTokenExpression,
        'base-branch': '${{ steps.target.outputs.base_branch }}',
        'head-sha': '${{ steps.target.outputs.head_sha }}',
        'pr-number': '${{ steps.target.outputs.pull_number }}',
        'pr-author': '${{ steps.target.outputs.pr_author }}',
        'publish-check-run': 'false',
      },
    })
    expect(JSON.stringify(job)).not.toMatch(/"(?:permission-)?(?:statuses|checks)":/u)
  })
})

describe('Weighted approval credentials', () => {
  const workflows = [
    ['.github/workflows/weighted-approval.yml', 'reconcile-delegations'],
    ['.github/workflows/weighted-approval-machine.yml', 'evaluate'],
  ] as const

  it.each(workflows)('%s passes every action token explicitly and leaves the job token unset', (file, jobName) => {
    const workflow = loadWorkflow(file)
    expect(workflowTokenViolations(workflow)).toEqual([])
    expect(JSON.stringify(workflow)).not.toContain('github.token')
    expect(JSON.stringify(workflow)).not.toContain('GITHUB_TOKEN')

    // Red controls: deleting an explicit token input must make the checker report the action's
    // implicit `github.token` default, so the assertion above cannot pass after a regression.
    const checkoutViolation = `${jobName}: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 must pass the read token explicitly`
    expectImplicitDefaultDetected(workflow, jobName, (steps) => {
      const step = steps.find(value => value.name === 'Check out trusted approval policy')
      if (!isRecord(step) || !isRecord(step.with)) throw new TypeError('checkout step must define with')
      delete step.with.token
    }, checkoutViolation)
    expectImplicitDefaultDetected(workflow, jobName, (steps) => {
      removeWorkflowStep(steps, 'Require read token')
    }, `${jobName}: missing read-token guard`)
    expectImplicitDefaultDetected(workflow, jobName, (steps) => {
      const last = steps.at(-1)
      if (!isRecord(last) || !isRecord(last.env)) throw new TypeError('publisher step must define env')
      last.env.GITHUB_TOKEN = '${{ github.token }}'
    }, 'workflow must not reference the job token')

    const widened = structuredClone(workflow)
    widened.permissions = { contents: 'read' }
    expect(workflowTokenViolations(widened)).toContain('workflow permissions must be empty')
  })

  it('detects a missing explicit read token on machine workflow Python setup', () => {
    const workflow = loadWorkflow('.github/workflows/weighted-approval-machine.yml')
    const setupViolation = 'evaluate: actions/setup-python@ece7cb06caefa5fff74198d8649806c4678c61a1 must pass the read token explicitly'
    expectImplicitDefaultDetected(workflow, 'evaluate', (steps) => {
      const step = steps.find(value => typeof value.uses === 'string' && value.uses.startsWith('actions/setup-python@'))
      if (!isRecord(step) || !isRecord(step.with)) throw new TypeError('setup-python step must define with')
      delete step.with.token
    }, setupViolation)
  })

  it.each(workflows)('%s requests no check-run or commit-status permissions', (file) => {
    expect(JSON.stringify(loadWorkflow(file))).not.toMatch(/"(?:permission-)?(?:statuses|checks)":/u)
  })
})

describe('Plugin compatibility workflows', () => {
  const CHECK_ACTION = 'deepseek-harness/deepseek-harness-check/plugin-compat@master'
  const NODE_VERSION = '${{ env.PRIMARY_NODE_VERSION }}'
  const ANALYZED_RUN = "github.event_name == 'workflow_run' && github.event.workflow_run.event == 'pull_request' && !contains(fromJSON('[\"skipped\", \"cancelled\", \"action_required\"]'), github.event.workflow_run.conclusion)"

  /** The one step of a plugin-compat job, which calls the check action with a job command. */
  function onlyStep(workflow: Record<string, unknown>, name: string): unknown {
    const steps = workflowJob(workflow, name).steps
    if (!Array.isArray(steps)) throw new TypeError(`plugin-compat job ${name} must define steps`)
    expect(steps, `${name} must be one call of the check action`).toHaveLength(1)
    return steps[0]
  }

  it('emits declarations from the pull request commits and analyzes them with the check action, read-only and without secrets', () => {
    const analysis = loadWorkflow('.github/workflows/plugin-compat.yml')
    if (!isRecord(analysis.on)) throw new TypeError('plugin-compat workflow must define events')
    expect(analysis.name).toBe('plugin-compat')
    expect(analysis['run-name']).toBe('plugin-compat:${{ github.event.pull_request.number }}')
    expect(Object.keys(analysis.on)).toEqual(['pull_request'])
    expect(workflowEvent(analysis, 'pull_request').types).toEqual(['opened', 'synchronize', 'reopened', 'edited', 'ready_for_review'])
    expect(analysis.permissions).toEqual({ contents: 'read' })
    // A no-op edit (title or body) gets a group of its own, so it never cancels a running analysis.
    expect(analysis.concurrency).toEqual({
      'group': "plugin-compat-${{ github.event.pull_request.number }}${{ github.event.action == 'edited' && github.event.changes.base.ref.from == null && format('-edit-{0}', github.run_id) || '' }}",
      'cancel-in-progress': true,
    })
    expect(JSON.stringify(analysis)).not.toContain('secrets.')

    const types = workflowJob(analysis, 'types')
    expect(types).toMatchObject({
      'name': 'declarations',
      'if': "!github.event.pull_request.draft && (github.event.action != 'edited' || github.event.changes.base.ref.from != null)",
      'timeout-minutes': 30,
      'strategy': { 'fail-fast': false, 'matrix': { side: ['before', 'after'] } },
    })
    // The typecheck runs on the 8-vCPU Blacksmith runner or the 16-core hosted runner; the self-hosted pool is never selected.
    for (const [mode, runner] of [['blacksmith', 'blacksmith-8vcpu-ubuntu-2404'], ['selfhosted', 'dsh-ubuntu-24-04-16core'], ['', 'dsh-ubuntu-24-04-16core']] as const) {
      expect(evaluateRunsOn(types['runs-on'], { vars: { DSH_CI_FAILOVER_LINUX: mode } }), `types runner for "${mode}"`).toBe(runner)
    }
    expect(onlyStep(analysis, 'types')).toEqual({ uses: CHECK_ACTION, with: { 'command': 'declarations', 'side': '${{ matrix.side }}', 'node-version': NODE_VERSION } })

    const analyze = workflowJob(analysis, 'analyze')
    expect(analyze).toMatchObject({ 'needs': 'types', 'if': "${{ !cancelled() && needs.types.result != 'skipped' }}", 'timeout-minutes': 45 })
    // Each analysis worker needs more heap than the 8 GB hosted runner's default allows.
    for (const [mode, runner] of [['blacksmith', 'blacksmith-4vcpu-ubuntu-2404'], ['selfhosted', 'dsh-ubuntu-24-04-16core'], ['', 'dsh-ubuntu-24-04-16core']] as const) {
      expect(evaluateRunsOn(analyze['runs-on'], { vars: { DSH_CI_FAILOVER_LINUX: mode } }), `analyze runner for "${mode}"`).toBe(runner)
    }
    expect(onlyStep(analysis, 'analyze')).toEqual({ uses: CHECK_ACTION, with: { 'command': 'community', 'node-version': NODE_VERSION } })
  })

  it('publishes both reports and prunes previews with the check action after an analysis run completes', () => {
    const publisher = loadWorkflow('.github/workflows/plugin-compat-publish.yml')
    if (!isRecord(publisher.on)) throw new TypeError('plugin-compat-publish workflow must define events')
    expect(publisher.name).toBe('plugin-compat-publish')
    expect(Object.keys(publisher.on)).toEqual(['workflow_run', 'schedule'])
    expect(workflowEvent(publisher, 'workflow_run')).toEqual({ workflows: ['plugin-compat'], types: ['completed'] })
    // Each job declares its own permissions; contents: write creates the preview commits and refs.
    expect(publisher.permissions).toEqual({})
    expect(publisher).not.toHaveProperty('concurrency')
    // The only repository variable is the workflow-level compiler switch every workflow carries; no job reads one.
    expect(JSON.stringify(publisher.jobs)).not.toContain('vars.')

    // Runs that analyzed nothing (skipped, superseded, awaiting approval) leave the comments alone.
    const publish = workflowJob(publisher, 'publish')
    expect(publish).toMatchObject({
      'if': ANALYZED_RUN,
      'permissions': { 'contents': 'write', 'pull-requests': 'write', 'actions': 'read' },
      'concurrency': { 'group': 'plugin-compat-publish-${{ github.event.workflow_run.display_title }}', 'cancel-in-progress': false },
      'runs-on': 'ubuntu-24.04',
      'timeout-minutes': 15,
    })
    expect(onlyStep(publisher, 'publish')).toEqual({ uses: CHECK_ACTION, with: { 'command': 'publish', 'node-version': NODE_VERSION } })

    // The plugin index secrets live in a default-branch-only environment and reach only the internal job's action call.
    const internal = workflowJob(publisher, 'internal')
    expect(internal).toMatchObject({
      'if': `false && ${ANALYZED_RUN}`,
      'environment': 'plugin-compat-internal',
      'permissions': { contents: 'read', actions: 'read' },
      'runs-on': ['self-hosted', 'linux', 'x64', 'vm-backup'],
      'timeout-minutes': 30,
    })
    expect(internal).not.toHaveProperty('concurrency')
    expect(onlyStep(publisher, 'internal')).toEqual({
      uses: CHECK_ACTION,
      with: {
        'command': 'internal',
        'node-version': NODE_VERSION,
        'plugin-index-url': '${{ secrets.PLUGIN_COMPAT_INDEX_URL }}',
        'gitlab-host': '${{ secrets.PLUGIN_COMPAT_GITLAB_HOST }}',
        'gitlab-token': '${{ secrets.PLUGIN_COMPAT_GITLAB_TOKEN }}',
      },
    })
    expect(JSON.stringify(publisher).match(/secrets\./gu)).toHaveLength(3)

    // A failed internal job is still published, so its comment reports the failure; the comment publishes in a group of its own.
    const publishInternal = workflowJob(publisher, 'publish-internal')
    expect(publishInternal).toMatchObject({
      'needs': 'internal',
      'if': "${{ !cancelled() && needs.internal.result != 'skipped' }}",
      'permissions': publish.permissions,
      'concurrency': { 'group': 'plugin-compat-publish-internal-${{ github.event.workflow_run.display_title }}', 'cancel-in-progress': false },
      'runs-on': publish['runs-on'],
      'timeout-minutes': publish['timeout-minutes'],
    })
    expect(publishInternal).not.toHaveProperty('environment')
    expect(onlyStep(publisher, 'publish-internal')).toEqual({
      uses: CHECK_ACTION,
      with: { 'command': 'publish-internal', 'node-version': NODE_VERSION, 'internal-result': '${{ needs.internal.result }}' },
    })

    // The daily run only deletes expired preview refs, with the contents token alone.
    const prune = workflowJob(publisher, 'prune-previews')
    expect(prune).toMatchObject({ if: "github.event_name == 'schedule'", permissions: { contents: 'write' } })
    expect(onlyStep(publisher, 'prune-previews')).toEqual({ uses: CHECK_ACTION, with: { 'command': 'prune', 'node-version': NODE_VERSION } })
  })
})

describe('Issue lifecycle workflow', () => {
  it('allocates lifecycle runners only for events that can change the board', () => {
    const lifecycle = loadWorkflow('.github/workflows/issue-lifecycle.yml')
    const policy = loadWorkflow('.github/workflows/issue-policy.yml')
    const lifecycleJob = workflowJob(lifecycle, 'lifecycle')
    if (!Array.isArray(lifecycleJob.steps)) throw new TypeError('Issue lifecycle job must define steps')

    expect(lifecycle.on).toHaveProperty('pull_request')
    expect(lifecycle.on).toHaveProperty('pull_request_review')
    expect(lifecycleJob.if).toContain("github.event.review.state == 'changes_requested'")
    expect(lifecycleJob.if).toContain('github.event.changes.body != null')
    // Keep the subscription-type gates: issue-lifecycle does not re-subscribe
    // ready_for_review (issue-policy owns that) and only reacts to submitted
    // review events.
    const lifecyclePullRequest = workflowEvent(lifecycle, 'pull_request')
    const lifecycleReview = workflowEvent(lifecycle, 'pull_request_review')
    expect(lifecyclePullRequest.types).toContain('opened')
    expect(lifecyclePullRequest.types).not.toContain('ready_for_review')
    expect(lifecyclePullRequest.types).toContain('review_requested')
    expect(lifecycleReview.types).toEqual(['submitted'])
    expect(lifecyclePullRequest.types).not.toContain('synchronize')
    expect(lifecyclePullRequest.types).not.toContain('labeled')
    expect(lifecyclePullRequest.types).not.toContain('unlabeled')
    const issueEvents = workflowEvent(lifecycle, 'issues')
    expect(issueEvents.types).not.toContain('assigned')
    expect(issueEvents.types).not.toContain('unassigned')
    expect(issueEvents.types).toContain('typed')
    expect(issueEvents.types).toContain('untyped')
    const steps = lifecycleJob.steps.filter(isRecord)
    const tokenStep = steps.find(s => s.name === 'Create project token')
    const handleStep = steps.find(s => s.name === 'Handle repository event')
    expect(tokenStep?.if).toBeUndefined()
    expect(handleStep?.if).toBeUndefined()

    // issue-policy owns PR validation; it is read-only and a real gate.
    const policyPullRequest = workflowEvent(policy, 'pull_request')
    expect(policyPullRequest.types).toContain('ready_for_review')
  })

  it('mints Project credentials only after preflight and always revalidates current metadata', () => {
    const policy = loadWorkflow('.github/workflows/issue-policy.yml')
    const policyJob = workflowJob(policy, 'policy')
    if (!Array.isArray(policyJob.steps)) throw new TypeError('Issue policy job must define steps')
    const steps = policyJob.steps.filter(isRecord)
    const tokenStep = steps.find(step => step.name === 'Create Project read token')
    const validateStep = steps.find(step => step.name === 'Validate pull request')
    const preflightStep = steps.find(step => step.id === 'preflight')
    expect(preflightStep).toMatchObject({ shell: 'bash' })
    expect(preflightStep?.run).toContain('if [ -f .github/issue-management/selective-preflight.json ]; then')
    expect(preflightStep?.run).toContain('node .github/issue-management/policy.mjs pr-preflight')
    expect(preflightStep?.if).toBeUndefined()
    expect(policyJob.if).toBeUndefined()
    expect(validateStep?.if).toBe("${{ steps.preflight.outputs.legacy-automated != 'true' }}")

    expect(tokenStep).toMatchObject({
      id: 'app-token',
      if: "${{ steps.preflight.outputs.needs-project == 'true' }}",
      uses: 'actions/create-github-app-token@bcd2ba49218906704ab6c1aa796996da409d3eb1',
      with: {
        'client-id': '${{ vars.DSH_ISSUE_APP_CLIENT_ID }}',
        'private-key': '${{ secrets.DSH_ISSUE_APP_PRIVATE_KEY }}',
        owner: 'deepseek-harness',
        repositories: 'deepseek-harness',
        'permission-issues': 'read',
        'permission-organization-projects': 'read',
      },
    })
    expect(validateStep).toMatchObject({
      env: {
        GITHUB_TOKEN: '${{ github.token }}',
        PROJECT_TOKEN: '${{ steps.app-token.outputs.token }}',
      },
    })
  })
})

describe('npm release workflows', () => {
  it('passes the optional vendor channel as a quoted argument while preserving default publication', () => {
    const workflow = loadWorkflow('.github/workflows/release-vendor-publish.yml')
    expect(workflow.on).toMatchObject({
      workflow_dispatch: {
        inputs: {
          'dist-tag': {
            required: false,
            type: 'string',
            default: '',
          },
        },
      },
    })
    const publish = workflowJob(workflow, 'publish')
    expect(publish.steps).toContainEqual({
      name: 'Publish tarballs',
      env: {
        NODE_AUTH_TOKEN: '${{ secrets.NPM_TOKEN }}',
        RELEASE_DIST_TAG: '${{ inputs.dist-tag }}',
      },
      run: [
        'args=()',
        'if [[ -n "$RELEASE_DIST_TAG" ]]; then',
        '  args+=(--dist-tag "$RELEASE_DIST_TAG")',
        'fi',
        'pnpm run release:publish --family vendor --from dist/npm-vendor "${args[@]}"',
        '',
      ].join('\n'),
    })
  })

  it('keeps publication dispatch-only and pack in the PR workflow', () => {
    // pack stays in the PR/master release workflows so a PR proves the set packs.
    for (const file of ['release.yml', 'release-vendor.yml']) {
      const workflow = loadWorkflow(`.github/workflows/${file}`)
      if (!isRecord(workflow.jobs)) throw new TypeError(`${file} must define jobs`)
      expect(Object.keys(workflow.jobs).sort()).toEqual(file === 'release.yml' ? ['dependencies', 'pack'] : ['pack'])
    }

    // publication is workflow_dispatch-only (never a PR check) and keeps the
    // npm-publish environment plus the shared dist-tag group.
    for (const file of ['release-publish.yml', 'release-vendor-publish.yml']) {
      const workflow = loadWorkflow(`.github/workflows/${file}`)
      if (!isRecord(workflow.on) || !isRecord(workflow.jobs)) throw new TypeError(`${file} must define on and jobs`)
      expect(Object.keys(workflow.on)).toEqual(['workflow_dispatch'])
      const publish = workflow.jobs.publish
      if (!isRecord(publish)) throw new TypeError(`${file} must define a publish job`)
      expect(publish.environment).toBe('npm-publish')
      expect(publish.concurrency).toMatchObject({ group: 'Release-publish' })
    }
  })

  it('runs dependency policy and npm layout checks in the DSH release workflow', () => {
    const workflow = loadWorkflow('.github/workflows/release.yml')
    const dependencies = workflowJob(workflow, 'dependencies')
    if (!isRecord(workflow.on) || !Array.isArray(dependencies.steps)) {
      throw new TypeError('DSH release workflow must define triggers and dependency steps')
    }
    const commands = dependencies.steps.flatMap(step =>
      isRecord(step) && typeof step.run === 'string' ? [step.run] : [])

    expect(Object.keys(workflow.on).sort()).toEqual(['pull_request', 'push', 'workflow_dispatch'])
    // Both verifications run from one step so the lane pays their longer half.
    const combined = commands.find(command => command.includes('verify-package-dependencies'))
    expect(combined).toContain('verify-npm-install-layout')
    expect(combined).toContain('wait "$dependencies_pid"')
    expect(commands).not.toContain('pnpm run verify-package-dependencies')
    expect(commands).not.toContain('pnpm run verify-npm-install-layout')
    expect(String(dependencies['runs-on'])).toContain('blacksmith-4vcpu-ubuntu-2404')
  })
})

describe('Documentation site publication', () => {
  it('keeps Pages deployment dispatch-only from a dsh-v* tag', () => {
    const workflow = loadWorkflow('.github/workflows/docs-pages.yml')
    const build = workflowJob(workflow, 'build')
    const deploy = workflowJob(workflow, 'deploy')
    if (!isRecord(workflow.on) || !isRecord(workflow.env) || !Array.isArray(build.steps)) {
      throw new TypeError('Documentation deployment must define on, env, and build steps')
    }

    // The site presents a released snapshot: a merge must never publish it, and
    // publication must never appear as a PR check.
    expect(Object.keys(workflow.on)).toEqual(['workflow_dispatch'])

    // RELEASE_PUBLISH makes release:verify reject every ref that is not a dsh-v*
    // tag naming this tree's version, so the site and the npm sequence share one
    // definition of a released version.
    const steps = build.steps.filter(isRecord)
    const verify = steps.find(step => step.name === 'Verify release version')
    const checkout = steps.find(
      step => typeof step.uses === 'string' && step.uses.startsWith('actions/checkout@'),
    )
    expect(verify).toMatchObject({
      env: { RELEASE_PUBLISH: 'true' },
      run: 'pnpm run release:verify --family dsh',
    })
    // Complete history: the release scripts read tags.
    expect(checkout).toMatchObject({ with: { 'fetch-depth': 0 } })

    // Projected source links stay on the public repository's master. That
    // repository advances only to each release commit, so its master never
    // carries unreleased work, while it retains only the most recent tags:
    // following the dispatched tag would leave every source link on a deploy
    // from an older tag unresolvable.
    expect(workflow.env.DOCS_REPOSITORY_REF).toBe('master')

    // The environment owns the deployment tag policy and the required reviewers.
    expect(deploy.environment).toMatchObject({ name: 'github-pages' })
  })
})

describe('Git hooks', () => {
  it('leaves frozen Agent Note sidecars to the archive verifier', () => {
    const lefthook = loadWorkflow('lefthook.yml')

    for (const hookName of ['pre-commit', 'pre-merge-commit']) {
      const hook = lefthook[hookName]
      if (!isRecord(hook) || !Array.isArray(hook.jobs)) {
        throw new TypeError(`lefthook must define ${hookName} jobs`)
      }
      const pairing: unknown = hook.jobs.find(
        (job: unknown) => isRecord(job) && job.name === 'translation pairing (staged records)',
      )

      expect(pairing).toMatchObject({ exclude: ['.agents/notes/archived/**'] })
    }
  })

  it('checks staged whitespace before a commit', () => {
    const preCommit = loadWorkflow('lefthook.yml')['pre-commit']
    if (!isRecord(preCommit) || !Array.isArray(preCommit.jobs)) throw new TypeError('lefthook must define pre-commit jobs')
    expect(preCommit.jobs).toContainEqual({ name: 'whitespace (staged)', run: 'git diff --cached --check' })
  })
})

function loadWorkflow(path: string): Record<string, unknown> {
  const workflow: unknown = yaml.load(readFileSync(resolve(root, path), 'utf8'))
  if (!isRecord(workflow)) throw new TypeError(`${path} must define a workflow`)
  return workflow
}

function nodeStepSource(job: Record<string, unknown>, id: string): string {
  if (!Array.isArray(job.steps)) throw new Error('Node workflow job must define steps')
  const step: unknown = job.steps.find(value => isRecord(value) && value.id === id)
  if (!isRecord(step) || typeof step.run !== 'string') throw new Error(`Missing Node workflow step: ${id}`)
  const source = step.run.split("<<'JS'\n")[1]?.split('\nJS')[0]?.replace(/^import .*;\n/gm, '')
  if (source === undefined) throw new Error(`Workflow step ${id} must contain an executable Node script`)
  return source
}

function workflowEvent(workflow: Record<string, unknown>, event: string): Record<string, unknown> {
  if (!isRecord(workflow.on) || !isRecord(workflow.on[event])) {
    throw new TypeError(`workflow must define the ${event} event`)
  }
  return workflow.on[event]
}

function workflowJob(workflow: Record<string, unknown>, job: string): Record<string, unknown> {
  if (!isRecord(workflow.jobs) || !isRecord(workflow.jobs[job])) {
    throw new TypeError(`workflow must define the ${job} job`)
  }
  return workflow.jobs[job]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

describe('Policy workflow shells', () => {
  it.each(['pr-check-on-head-branch.yml', 'pr-check-after-approve.yml', 'pr-check-on-base-branch.yml'])(
    '%s runs shell blocks that parse',
    (file) => {
      if (process.platform === 'win32') return
      const workflow = loadWorkflow('.github/workflows/' + file)
      if (!isRecord(workflow.jobs)) throw new TypeError(`${file} must define jobs`)
      for (const job of Object.values(workflow.jobs)) {
        if (!isRecord(job) || !Array.isArray(job.steps)) continue
        for (const step of job.steps) {
          if (!isRecord(step) || typeof step.run !== 'string') continue
          const parsed = spawnSync('bash', ['-n'], { input: step.run, encoding: 'utf8' })
          expect(`${String(step.name ?? step.id)}: ${parsed.status}: ${parsed.stderr}`).toBe(`${String(step.name ?? step.id)}: 0: `)
        }
      }
    },
  )
})

describe('Policy workflows', () => {
  const workflows = [
    ['pr-check-on-head-branch.yml', ['master']],
    ['pr-check-after-approve.yml', ['approve']],
  ] as const

  function stepsOf(job: Record<string, unknown>): Record<string, unknown>[] {
    const steps = job.steps as unknown[]
    if (!Array.isArray(steps)) throw new TypeError('job must define steps')
    return steps.filter(isRecord)
  }

  it.each(workflows)('%s runs each check from master and reads its mode from a repository variable', (file, jobs) => {
    const workflow = loadWorkflow('.github/workflows/' + file)
    expect(Object.keys(workflow).filter(key => key !== 'name')).toEqual(['on', 'permissions', 'concurrency', 'env', 'jobs'])
    // The experimental compiler switch, which every workflow file carries, is the only workflow-level variable.
    expect(workflow.env).toEqual({ DSH_EXPERIMENTAL_TYPESCRIPT_COMPILER: '${{ vars.DSH_EXPERIMENTAL_TYPESCRIPT_COMPILER }}' })
    const events = workflow.on
    if (!isRecord(events)) throw new TypeError(`${file} must declare events`)
    expect(events).not.toHaveProperty('pull_request')
    expect(events).toHaveProperty('pull_request_target')
    for (const job of jobs) {
      const check = stepsOf(workflowJob(workflow, job)).find(step => typeof step.uses === 'string' && step.uses.startsWith('deepseek-harness/deepseek-harness-check@'))
      if (check === undefined || !isRecord(check.env)) throw new TypeError(`${file} ${job} must run the check action with env`)
      expect(String(check.env.CHECK_MODE)).toContain('vars.MERGE_POLICY_')
    }
  })

  it('runs on the release branches as well as master, on both pull requests and base-branch pushes', () => {
    const branches = ['master', 'release/dsh-[0-9]+.[0-9]+.[0-9]+']
    for (const file of ['pr-check-on-head-branch.yml', 'pr-check-after-approve.yml']) {
      const workflow = loadWorkflow('.github/workflows/' + file)
      const events = workflow.on
      if (!isRecord(events) || !isRecord(events.pull_request_target)) throw new TypeError(`${file} must trigger on pull_request_target`)
      expect(events.pull_request_target.branches).toEqual(branches)
    }
    const workflow = loadWorkflow('.github/workflows/pr-check-on-base-branch.yml')
    const events = workflow.on
    if (!isRecord(events) || !isRecord(events.push)) throw new TypeError('the base-branch workflow must trigger on push')
    expect(events.push.branches).toEqual(branches)
  })

  it('keeps the pre-merge build behind the merge step, which honours the mode on its failures', () => {
    const steps = stepsOf(workflowJob(loadWorkflow('.github/workflows/pr-check-on-head-branch.yml'), 'pre-merge'))
    const merge = steps.findIndex(step => step.id === 'merge')
    const build = steps.findIndex(step => step.name === "Run the tree's pre-merge check")
    expect(merge).toBeGreaterThanOrEqual(0)
    expect(build).toBeGreaterThan(merge)
    const merging = steps[merge]
    if (merging === undefined || !isRecord(merging.env)) throw new TypeError('the merge step must set env')
    expect(String(merging.env.CHECK_MODE)).toContain('MERGE_POLICY_PRE_MERGE')
    for (const step of steps.slice(merge)) {
      if (typeof step.run !== 'string') continue
      expect(step.run).toContain('"$CHECK_MODE" = block')
    }
    for (const step of steps.slice(merge + 1)) expect(step.if).toBe("steps.merge.outputs.merged == 'true'")
    const run = steps[build]?.run
    if (typeof run !== 'string') throw new TypeError('the pre-merge check step must run a command')
    expect(run).toContain('node scripts/pre-merge-check.ts')
    // The script annotates its own failures; the step keeps a mode-aware guard for a check that crashes.
    expect(run).toContain('exited without reporting')
    expect(run).toContain('"$CHECK_MODE" = block')
  })

  it('keeps Approve Check on the head-diff check without publishing a review check run', () => {
    const workflow = loadWorkflow('.github/workflows/pr-check-after-approve.yml')
    if (!isRecord(workflow.jobs)) throw new TypeError('the workflow must define jobs')
    expect(Object.keys(workflow.jobs)).toEqual(['approve'])
    const job = workflow.jobs.approve
    if (!isRecord(job)) throw new TypeError('the workflow must define the approve job')
    expect(job.name).toBe('Approve Check')
    expect(job.if).toBe("${{ vars.MERGE_POLICY_HEAD_DIFF != '' && vars.MERGE_POLICY_HEAD_DIFF != 'off' }}")
    expect(job.permissions).toBeUndefined()
    const steps = stepsOf(job)
    expect(steps.some(step => typeof step.uses === 'string' && step.uses.startsWith('actions/create-github-app-token@'))).toBe(false)
    const check = stepsOf(job).find(step => typeof step.uses === 'string' && step.uses.startsWith('deepseek-harness/deepseek-harness-check@'))
    if (check === undefined || !isRecord(check.env) || !isRecord(check.with)) throw new TypeError('the job must run the check action with env and inputs')
    expect(check.uses).toBe('deepseek-harness/deepseek-harness-check@master')
    expect(check.env).toEqual({ CHECK_MODE: '${{ vars.MERGE_POLICY_HEAD_DIFF }}' })
    expect(check.with).toMatchObject({
      check: 'head-diff',
      'base-branch': '${{ github.event.pull_request.base.ref }}',
      'head-sha': '${{ github.event.pull_request.head.sha }}',
      'pr-number': '${{ github.event.pull_request.number }}',
      'pr-author': '${{ github.event.pull_request.user.login }}',
    })
    const serialized = JSON.stringify(workflow)
    expect(workflow.permissions).toEqual({ contents: 'read', 'pull-requests': 'read' })
    expect(serialized).not.toContain('CHECK_TOKEN')
    expect(serialized).not.toMatch(/"(?:permission-)?checks":/u)
  })
})
