import 'dotenv/config'

import { spawn } from 'node:child_process'
import { mkdtemp, rm, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { prisma } from '@rebound/database'
import { getRepositoryInstallationToken } from '@rebound/github'
import { dependencyCommand, discoverNodeProjects, packageHasLockFile, packageManagerCommand } from './project-detection.js'

export const workerName = 'rebound-worker'

const required = (name: string) => {
  const value = process.env[name]
  if (!value) throw new Error(`${name} is required.`)
  return value
}

const normalisePrivateKey = (value: string) => value.replace(/\\n/g, '\n').replace(/\n/g, '\n').trim()
const githubConfig = {
  appId: required('GITHUB_APP_ID'),
  clientId: process.env.GITHUB_APP_CLIENT_ID,
  privateKey: normalisePrivateKey(required('GITHUB_APP_PRIVATE_KEY')),
}
const pollIntervalMs = Number(process.env.WORKER_POLL_INTERVAL_MS ?? 5_000)
const commandTimeoutMs = Number(process.env.WORKER_COMMAND_TIMEOUT_MS ?? 20 * 60 * 1_000)
// Docker startup on a local Desktop/WSL installation can itself take more than
// twenty seconds. This remains a short fail-fast bound compared with the
// ten-minute analysis timeout, while allowing one real npm ping to complete.
const dependencyNetworkTimeoutMs = Number(process.env.WORKER_DEPENDENCY_NETWORK_TIMEOUT_MS ?? 60_000)
const runnerImage = process.env.WORKER_RUNNER_IMAGE ?? 'rebound-node-runner:local'
const maxLogLength = 64_000
const runnerDockerfile = fileURLToPath(new URL('../../../infra/runner/Dockerfile', import.meta.url))
const runnerContext = resolve(runnerDockerfile, '..')
const dependencyProxyProgram = fileURLToPath(new URL('../../../infra/registry-proxy/proxy.mjs', import.meta.url))
const dependencyNetworkName = 'rebound-dependency-internal'
const dependencyProxyName = 'rebound-npm-registry-proxy'
const dependencyProxyUrl = `http://${dependencyProxyName}:3128`

type ProcessResult = { exitCode: number | null; stdout: string; stderr: string; durationMs: number; timedOut: boolean }
type ClaimedRun = NonNullable<Awaited<ReturnType<typeof claimNextRun>>>
type CommandStatus = 'PASSED' | 'FAILED'
type ProjectStatus = CommandStatus | 'SKIPPED'
type ProjectResult = {
  language: 'Node.js'
  packageManager: 'npm' | 'pnpm' | 'yarn' | null
  projectRoot: string
  status: ProjectStatus
  commands: Array<{ command: string; status: CommandStatus }>
  skippedReason?: string
  failureLogs?: string
  errorCode?: 'DEPENDENCY_NETWORK_UNAVAILABLE'
  dependencyDiagnostics?: DependencyDiagnostics
}
type NodeAnalysisResult = { language: 'Node.js'; projects: ProjectResult[]; status: 'PASSED' | 'FAILED' | 'SKIPPED' }
type DependencyDiagnostics = {
  status: 'PASSED' | 'FAILED'
  nodeVersion?: string
  npmVersion?: string
  registry?: string
  proxy?: string
  httpsProxy?: string
  lockFile: string
  lockFileVersion?: string
  output: string
}

class NodeAnalysisFailure extends Error {
  constructor(readonly result: NodeAnalysisResult) {
    super(
      result.projects.some((project) => project.errorCode === 'DEPENDENCY_NETWORK_UNAVAILABLE')
        ? 'DEPENDENCY_NETWORK_UNAVAILABLE: npm registry could not be reached through the restricted dependency proxy.'
        : 'One or more Node.js project checks failed.',
    )
  }
}

function truncate(value: string) {
  return value.length > maxLogLength ? `${value.slice(0, maxLogLength)}\n[output truncated]` : value
}

function sleep(milliseconds: number) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, milliseconds))
}

function runProcess(
  command: string,
  args: string[],
  options: {
    cwd?: string
    env?: NodeJS.ProcessEnv
    timeoutMs?: number
    onOutput?: (stream: 'stdout' | 'stderr', output: string) => void
  } = {},
): Promise<ProcessResult> {
  return new Promise((resolvePromise, reject) => {
    const startedAt = Date.now()
    const child = spawn(command, args, { cwd: options.cwd, env: options.env, windowsHide: true })
    let stdout = ''
    let stderr = ''
    let timedOut = false
    const timeout = setTimeout(() => {
      timedOut = true
      child.kill()
    }, options.timeoutMs ?? commandTimeoutMs)
    child.stdout.on('data', (chunk: Buffer) => {
      const output = chunk.toString()
      stdout = truncate(stdout + output)
      options.onOutput?.('stdout', output)
    })
    child.stderr.on('data', (chunk: Buffer) => {
      const output = chunk.toString()
      stderr = truncate(stderr + output)
      options.onOutput?.('stderr', output)
    })
    child.once('error', (error) => {
      clearTimeout(timeout)
      reject(error)
    })
    child.once('close', (exitCode) => {
      clearTimeout(timeout)
      resolvePromise({ exitCode, stdout: truncate(stdout), stderr: truncate(stderr), durationMs: Date.now() - startedAt, timedOut })
    })
  })
}

async function ensureRunnerImage() {
  const inspected = await runProcess('docker', ['image', 'inspect', runnerImage], { timeoutMs: 30_000 })
  if (inspected.exitCode === 0) return
  console.log(`Building isolated runner image ${runnerImage}…`)
  const build = await runProcess('docker', ['build', '--tag', runnerImage, '--file', runnerDockerfile, runnerContext], { timeoutMs: 10 * 60 * 1_000 })
  if (build.exitCode !== 0) throw new Error(`Unable to build the isolated runner image: ${build.stderr || build.stdout}`)
}

async function ensureDependencyProxy() {
  const network = await runProcess('docker', ['network', 'inspect', dependencyNetworkName], { timeoutMs: 30_000 })
  if (network.exitCode !== 0) {
    const created = await runProcess('docker', ['network', 'create', '--internal', dependencyNetworkName], { timeoutMs: 30_000 })
    // Docker Desktop may report an unsuccessful create while its network
    // metadata is catching up. Confirm the final state before treating it as
    // an unavailable dependency route; this avoids failing a safe race.
    const confirmed = await runProcess('docker', ['network', 'inspect', dependencyNetworkName], { timeoutMs: 30_000 })
    if (confirmed.exitCode === 0) return ensureDependencyProxy()
    // Docker Desktop can report a non-zero inspect result while its network
    // state is refreshing after a restart. A concurrent/previous creation is
    // safe and must not prevent the proxy from being recovered.
    if (created.exitCode !== 0 && !`${created.stdout}\n${created.stderr}`.includes('already exists')) {
      const output = (created.stderr || created.stdout).trim()
      throw new Error(`Unable to create the internal dependency network (Docker exit code ${created.exitCode ?? 'unknown'}${output ? `: ${output}` : '; Docker returned no diagnostic output'}).`)
    }
  }

  const inspected = await runProcess('docker', ['container', 'inspect', dependencyProxyName], { timeoutMs: 30_000 })
  if (inspected.exitCode !== 0) {
    console.log(`Starting local npm-registry proxy ${dependencyProxyName}…`)
    const started = await runProcess('docker', [
      'run', '--detach', '--restart', 'unless-stopped', '--name', dependencyProxyName, '--network', 'bridge',
      '--read-only', '--tmpfs', '/tmp:rw,noexec,nosuid,size=32m',
      '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--pids-limit', '64',
      '--mount', `type=bind,source=${dependencyProxyProgram},target=/tmp/proxy.mjs,readonly`,
      runnerImage, 'node', '/tmp/proxy.mjs',
    ], { timeoutMs: 30_000 })
    if (started.exitCode !== 0) throw new Error(`Unable to start the local npm-registry proxy: ${started.stderr || started.stdout}`)
  }

  const networkState = await runProcess('docker', ['network', 'inspect', dependencyNetworkName], { timeoutMs: 30_000 })
  if (!networkState.stdout.includes(`\"Name\": \"${dependencyProxyName}\"`)) {
    const connected = await runProcess('docker', ['network', 'connect', dependencyNetworkName, dependencyProxyName], { timeoutMs: 30_000 })
    if (connected.exitCode !== 0 && !connected.stderr.includes('already exists')) {
      throw new Error(`Unable to attach the registry proxy to the internal network: ${connected.stderr || connected.stdout}`)
    }
  }
}

function streamDockerOutput(runId: string, phase: string) {
  return (stream: 'stdout' | 'stderr', output: string) => {
    const writer = stream === 'stderr' ? process.stderr : process.stdout
    writer.write(`[${runId} ${phase}] ${output}`)
  }
}

async function runDocker(
  runId: string,
  phase: string,
  workspace: string,
  projectDirectory: string,
  command: string,
  network: 'dependency' | 'none',
  options: { timeoutMs?: number } = {},
) {
  if (network === 'dependency') await ensureDependencyProxy()
  const containerName = `rebound-${basename(runId).toLowerCase()}-${phase}`.replace(/[^a-z0-9_.-]/g, '')
  const args = [
    'run', '--name', containerName, '--rm', '--init', '--user', 'node',
    '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--pids-limit', '256',
    '--memory', '2g', '--cpus', '1.5', '--read-only', '--tmpfs', '/tmp:rw,noexec,nosuid,size=1024m',
    '--network', network === 'dependency' ? dependencyNetworkName : 'none', '--mount', `type=bind,source=${workspace},target=/workspace`,
    '--workdir', `/workspace/${projectDirectory === '.' ? '' : projectDirectory}`,
    // Only cache paths are exposed. GitHub, database, and future LLM credentials
    // remain in the worker process and are never forwarded into a container.
    '--env', 'HOME=/tmp', '--env', 'XDG_CACHE_HOME=/tmp/cache',
    ...(network === 'dependency'
      ? [
        '--env', `HTTP_PROXY=${dependencyProxyUrl}`, '--env', `HTTPS_PROXY=${dependencyProxyUrl}`,
        '--env', `http_proxy=${dependencyProxyUrl}`, '--env', `https_proxy=${dependencyProxyUrl}`,
        // npm reads these explicit settings consistently across npm versions;
        // generic proxy environment variables remain available for Corepack.
        '--env', `NPM_CONFIG_PROXY=${dependencyProxyUrl}`, '--env', `NPM_CONFIG_HTTPS_PROXY=${dependencyProxyUrl}`,
        '--env', `npm_config_proxy=${dependencyProxyUrl}`, '--env', `npm_config_https_proxy=${dependencyProxyUrl}`,
        '--env', 'NPM_CONFIG_REGISTRY=https://registry.npmjs.org/', '--env', 'npm_config_registry=https://registry.npmjs.org/',
        '--env', 'NO_PROXY=localhost,127.0.0.1',
      ]
      : []),
    runnerImage, 'sh', '-lc', command,
  ]
  const result = await runProcess('docker', args, { timeoutMs: options.timeoutMs, onOutput: streamDockerOutput(runId, phase) })
  if (result.timedOut) await runProcess('docker', ['rm', '--force', containerName], { timeoutMs: 30_000 }).catch(() => undefined)
  return result
}

async function recordExecution(analysisRunId: string, command: string, result: ProcessResult) {
  await prisma.analysisExecution.create({
    data: {
      analysisRunId,
      command,
      exitCode: result.exitCode,
      stdout: result.stdout,
      stderr: result.timedOut ? `${result.stderr}\nCommand timed out.` : result.stderr,
      durationMs: result.durationMs,
    },
  })
}

function diagnosticValue(output: string, name: string) {
  return output.split(/\r?\n/).find((line) => line.startsWith(`${name}=`))?.slice(name.length + 1).trim()
}

async function preflightNpmNetwork(run: ClaimedRun, sourceDirectory: string, projectDirectory: string): Promise<DependencyDiagnostics> {
  // The runner is on an internal-only Docker network. npm itself therefore
  // proves the HTTPS route through the allowlisted proxy; the DNS output is
  // diagnostic evidence and is not used as an alternate egress route.
  const command = [
    "printf '__rebound_node_version='; node --version",
    // These are the effective npm configuration values injected by runDocker.
    // Echoing them avoids several slow npm process startups before npm ping.
    "printf '__rebound_registry=%s\\n' \"$NPM_CONFIG_REGISTRY\"",
    "printf '__rebound_proxy=%s\\n' \"$NPM_CONFIG_PROXY\"",
    "printf '__rebound_https_proxy=%s\\n' \"$NPM_CONFIG_HTTPS_PROXY\"",
    "node -e 'const fs=require(\"node:fs\"); const file=\"package-lock.json\"; if(!fs.existsSync(file)){console.log(\"__rebound_lockfile_version=none\")}else{try{console.log(\"__rebound_lockfile_version=\"+(JSON.parse(fs.readFileSync(file,\"utf8\")).lockfileVersion??\"unknown\"))}catch(error){console.log(\"__rebound_lockfile_version=unreadable\")}}'",
    // This proves the proxy can resolve and open a TLS route to the allowed
    // registry. The explicit timer prevents an unavailable DNS route from
    // consuming the full analysis timeout.
    "node -e 'const net=require(\"node:net\"); const socket=net.connect(3128,\"rebound-npm-registry-proxy\"); const timeout=setTimeout(()=>{console.error(\"__rebound_dns_error=proxy connect timed out\");process.exit(1)},3000); const fail=(error)=>{clearTimeout(timeout);console.error(\"__rebound_dns_error=\"+error.message);process.exit(1)}; socket.once(\"connect\",()=>socket.write(\"CONNECT registry.npmjs.org:443 HTTP/1.1\\r\\nHost: registry.npmjs.org:443\\r\\n\\r\\n\")); socket.once(\"data\",(chunk)=>{clearTimeout(timeout);const response=chunk.toString();console.log(\"__rebound_dns_proxy=\"+response.split(\"\\r\\n\")[0]);socket.destroy();process.exit(response.includes(\" 200 \" )?0:1)}); socket.once(\"error\",fail)' && npm ping --fetch-retries=0 --fetch-timeout=5000 --loglevel=verbose",
  ].join('; ')
  let result: ProcessResult
  try {
    result = await runDocker(
      run.id,
      `npm-preflight-${projectDirectory.replace(/[^a-z0-9]/gi, '').slice(0, 12) || 'root'}`,
      sourceDirectory,
      projectDirectory,
      command,
      'dependency',
      { timeoutMs: dependencyNetworkTimeoutMs },
    )
  } catch (error) {
    const message = error instanceof Error ? error.message : 'The local npm registry proxy could not be started.'
    result = { exitCode: 1, stdout: '', stderr: message, durationMs: 0, timedOut: false }
  }
  await recordExecution(run.id, `[${projectDirectory}] npm network preflight`, result)
  const output = truncate([result.stdout, result.stderr].filter(Boolean).join('\n'))
  return {
    status: result.exitCode === 0 && !result.timedOut ? 'PASSED' : 'FAILED',
    nodeVersion: diagnosticValue(result.stdout, '__rebound_node_version'),
    // `npm ping --loglevel=verbose` below emits this version without starting
    // a second npm process during the short preflight window.
    npmVersion: diagnosticValue(result.stdout, '__rebound_npm_version')
      ?? output.match(/npm info using npm@([^\s]+)/)?.[1],
    registry: diagnosticValue(result.stdout, '__rebound_registry'),
    proxy: diagnosticValue(result.stdout, '__rebound_proxy'),
    httpsProxy: diagnosticValue(result.stdout, '__rebound_https_proxy'),
    lockFile: 'package-lock.json',
    lockFileVersion: diagnosticValue(result.stdout, '__rebound_lockfile_version'),
    output,
  }
}

async function claimNextRun() {
  const candidate = await prisma.analysisRun.findFirst({
    // Worker V1 deliberately accepts only a user-requested sync. Webhook
    // deliveries are persisted by the backend but are not allowed to start
    // an unproven execution environment until the pilot is validated.
    where: {
      status: 'QUEUED',
      trigger: {
        in: ['manual.sync', 'github.workflow_run.failure', 'github.push', 'github.pull_request'],
      },
    },

    orderBy: { createdAt: 'asc' },
    select: { id: true },
  })
  if (!candidate) return null
  const claim = await prisma.analysisRun.updateMany({
    where: { id: candidate.id, status: 'QUEUED' },
    data: { status: 'RUNNING', startedAt: new Date() },
  })
  if (claim.count !== 1) return null
  return prisma.analysisRun.findUnique({
    where: { id: candidate.id },
    include: {
      repository: {
        include: {
          installation: { select: { installationId: true, status: true } },
        },
      },
    },
  })
}

async function cloneRepository(run: ClaimedRun, workspace: string) {
  if (run.repository.installation.status !== 'CONNECTED') throw new Error('The GitHub installation is not connected.')
  const token = await getRepositoryInstallationToken(
    githubConfig,
    Number(run.repository.installation.installationId),
    run.repository.githubRepoId,
  )
  const sourceDirectory = join(workspace, 'source')
  const askPassFile = join(workspace, process.platform === 'win32' ? 'git-askpass.cmd' : 'git-askpass.sh')
  const askPassContents = process.platform === 'win32'
    ? '@echo off\r\necho %REBOUND_GITHUB_TOKEN%\r\n'
    : '#!/bin/sh\nprintf "%s\\n" "$REBOUND_GITHUB_TOKEN"\n'
  await writeFile(askPassFile, askPassContents, { mode: 0o700 })
  const gitEnvironment = {
    ...process.env,
    GIT_ASKPASS: askPassFile,
    GIT_ASKPASS_REQUIRE: 'force',
    GIT_TERMINAL_PROMPT: '0',
    REBOUND_GITHUB_TOKEN: token,
  }
  try {
    const clone = await runProcess('git', [
      'clone', '--filter=blob:none', '--no-checkout',
      `https://x-access-token@github.com/${run.repository.fullName}.git`, sourceDirectory,
    ], { env: gitEnvironment })
    await recordExecution(run.id, 'git clone --filter=blob:none --no-checkout', clone)
    if (clone.exitCode !== 0) throw new Error(`Repository clone failed: ${clone.stderr || clone.stdout}`)
    const checkout = await runProcess('git', ['-C', sourceDirectory, 'checkout', '--detach', run.commitSha])
    await recordExecution(run.id, `git checkout --detach ${run.commitSha}`, checkout)
    if (checkout.exitCode !== 0) throw new Error(`Repository checkout failed: ${checkout.stderr || checkout.stdout}`)
  } finally {
    await unlink(askPassFile).catch(() => undefined)
  }
  return sourceDirectory
}

async function runNodeProjects(run: ClaimedRun, sourceDirectory: string): Promise<NodeAnalysisResult> {
  const projects = await discoverNodeProjects(sourceDirectory)
  if (!projects.length) {
    return {
      language: 'Node.js',
      status: 'SKIPPED',
      projects: [{
        language: 'Node.js', packageManager: null, projectRoot: '.', status: 'SKIPPED', commands: [],
        skippedReason: 'No supported Node.js package.json was found in the repository root or bounded application directories.',
      }],
    }
  }

  const results: ProjectResult[] = []
  for (const [index, project] of projects.entries()) {
    const approvedScripts = ['lint', 'typecheck', 'test', 'build'].filter((script) => Boolean(project.scripts[script]))
    const projectResult: ProjectResult = {
      language: 'Node.js', packageManager: project.packageManager, projectRoot: project.relativeDirectory,
      status: 'PASSED', commands: [],
    }
    if (!approvedScripts.length) {
      projectResult.status = 'SKIPPED'
      projectResult.skippedReason = 'No approved lint, typecheck, test, or build script was found.'
      results.push(projectResult)
      continue
    }

    const hasLockFile = await packageHasLockFile(project)
    if (project.packageManager === 'npm') {
      const diagnostics = await preflightNpmNetwork(run, sourceDirectory, project.relativeDirectory)
      projectResult.dependencyDiagnostics = diagnostics
      if (diagnostics.status === 'FAILED') {
        projectResult.status = 'FAILED'
        projectResult.errorCode = 'DEPENDENCY_NETWORK_UNAVAILABLE'
        projectResult.failureLogs = diagnostics.output
        results.push(projectResult)
        continue
      }
    }

    const installCommand = dependencyCommand(project.packageManager, hasLockFile)
    const preparation = await runDocker(run.id, `p${index}-dependencies`, sourceDirectory, project.relativeDirectory, installCommand, 'dependency')
    await recordExecution(run.id, `[${project.relativeDirectory}] ${installCommand}`, preparation)
    projectResult.commands.push({ command: installCommand, status: preparation.exitCode === 0 ? 'PASSED' : 'FAILED' })
    if (preparation.exitCode !== 0) {
      projectResult.status = 'FAILED'
      projectResult.failureLogs = truncate(preparation.stderr || preparation.stdout)
      results.push(projectResult)
      continue
    }

    for (const script of approvedScripts) {
      const command = packageManagerCommand(project.packageManager, script)
      const execution = await runDocker(run.id, `p${index}-${script}`, sourceDirectory, project.relativeDirectory, command, 'none')
      await recordExecution(run.id, `[${project.relativeDirectory}] ${command}`, execution)
      projectResult.commands.push({ command, status: execution.exitCode === 0 ? 'PASSED' : 'FAILED' })
      if (execution.exitCode !== 0) {
        projectResult.status = 'FAILED'
        projectResult.failureLogs = truncate(execution.stderr || execution.stdout)
        break
      }
    }
    results.push(projectResult)
  }

  const status = results.some((result) => result.status === 'FAILED')
    ? 'FAILED'
    : results.every((result) => result.status === 'SKIPPED') ? 'SKIPPED' : 'PASSED'
  return { language: 'Node.js', projects: results, status }
}

async function completeRun(run: ClaimedRun, result: NodeAnalysisResult) {
  await prisma.$transaction([
    prisma.analysisRun.update({ where: { id: run.id }, data: { status: 'COMPLETED', completedAt: new Date(), failureReason: null } }),
    prisma.auditEvent.create({
      data: {
        type: 'analysis.completed',
        message: `Completed isolated Node.js checks for ${run.repository.fullName}.`,
        metadata: { result },
        repositoryId: run.repositoryId,
        analysisRunId: run.id,
      },
    }),
  ])
}

async function failRun(run: ClaimedRun, error: unknown, result?: NodeAnalysisResult) {
  const reason = error instanceof Error ? error.message : 'The isolated analysis run failed.'
  await prisma.$transaction([
    prisma.analysisRun.update({ where: { id: run.id }, data: { status: 'FAILED', completedAt: new Date(), failureReason: truncate(reason).slice(0, 4_000) } }),
    prisma.auditEvent.create({
      data: {
        type: 'analysis.failed',
        message: `Isolated analysis failed for ${run.repository.fullName}.`,
        metadata: { reason: truncate(reason).slice(0, 4_000), result },
        repositoryId: run.repositoryId,
        analysisRunId: run.id,
      },
    }),
  ])
}

async function processRun(run: ClaimedRun) {
  const workspace = await mkdtemp(join(tmpdir(), 'rebound-analysis-'))
  await prisma.auditEvent.create({
    data: {
      type: 'analysis.started',
      message: `Started isolated analysis for ${run.repository.fullName}.`,
      repositoryId: run.repositoryId,
      analysisRunId: run.id,
    },
  })
  let result: NodeAnalysisResult | undefined
  try {
    const sourceDirectory = await cloneRepository(run, workspace)
    result = await runNodeProjects(run, sourceDirectory)
    console.log(`Analysis result for ${run.repository.fullName}: ${JSON.stringify(result)}`)
    if (result.status === 'FAILED') throw new NodeAnalysisFailure(result)
    await completeRun(run, result)
    console.log(`Completed analysis run ${run.id} for ${run.repository.fullName}`)
  } catch (error) {
    await failRun(run, error, error instanceof NodeAnalysisFailure ? error.result : result)
    console.error(`Analysis run ${run.id} failed:`, error)
  } finally {
    await rm(workspace, { recursive: true, force: true, maxRetries: 3 })
  }
}

async function main() {
  await ensureRunnerImage()
  console.log(`${workerName} is polling for queued analysis runs every ${pollIntervalMs}ms.`)
  let stopping = false
  const stop = () => { stopping = true }
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
  while (!stopping) {
    const run = await claimNextRun()
    if (run) await processRun(run)
    else await sleep(pollIntervalMs)
  }
  await prisma.$disconnect()
}

main().catch(async (error) => {
  console.error(`${workerName} could not start:`, error)
  await prisma.$disconnect()
  process.exitCode = 1
})
