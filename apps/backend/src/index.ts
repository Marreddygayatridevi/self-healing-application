import 'dotenv/config'

import crypto from 'node:crypto'
import cors from '@fastify/cors'
import Fastify from 'fastify'
import fastifyRawBody from 'fastify-raw-body'
import { OAuth2Client } from 'google-auth-library'
import { SignJWT, jwtVerify } from 'jose'
import { prisma, type Prisma } from '@rebound/database'
import { getInstallationDetails, getRepositoryHead } from '@rebound/github'

const required = (name: string) => {
  const value = process.env[name]
  if (!value) throw new Error(`${name} is required.`)
  return value
}

// Both `\n` and `\\n` appear in .env files depending on how a PEM was copied.
const normalisePrivateKey = (value: string) => value.replace(/\\\\n/g, '\n').replace(/\\n/g, '\n').trim()
const port = Number(process.env.PORT ?? 3001)
const frontendUrl = required('FRONTEND_URL')
const backendUrl = process.env.BACKEND_URL ?? `http://localhost:${port}`
const githubAppSlug = required('GITHUB_APP_SLUG')
const githubAppId = required('GITHUB_APP_ID')
const githubAppClientId = process.env.GITHUB_APP_CLIENT_ID
const githubPrivateKey = normalisePrivateKey(required('GITHUB_APP_PRIVATE_KEY'))
const isProduction = process.env.NODE_ENV === 'production'
const jwtIssuer = 'rebound-api'
const jwtAudience = 'rebound-web'

const app = Fastify({ logger: true })

type GitHubWebhookPayload = {
  action?: string
  after?: string
  ref?: string
  installation?: { id?: number }
  repository?: { id?: number }
  pull_request?: { head?: { sha?: string; ref?: string } }
  workflow_run?: { conclusion?: string | null; head_sha?: string; head_branch?: string | null }
}

await app.register(cors, {
  origin: frontendUrl,
  credentials: true,
  methods: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization'],
})

await app.register(fastifyRawBody, {
  global: false,
  encoding: false,
  runFirst: true,
})

function cookie(name: string, value: string, options: { maxAge?: number; path?: string } = {}) {
  const parts = [`${name}=${value}`, 'HttpOnly', 'SameSite=Lax', `Path=${options.path ?? '/'}`]
  if (options.maxAge !== undefined) parts.push(`Max-Age=${options.maxAge}`)
  if (isProduction) parts.push('Secure')
  return parts.join('; ')
}

function getCookie(request: { headers: { cookie?: string } }, name: string) {
  const raw = request.headers.cookie
  if (!raw) return undefined
  return raw.split(';').map((part) => part.trim()).find((part) => part.startsWith(`${name}=`))?.slice(name.length + 1)
}

function valuesMatch(expected: string, supplied: string) {
  const expectedBuffer = Buffer.from(expected)
  const suppliedBuffer = Buffer.from(supplied)
  return expectedBuffer.length === suppliedBuffer.length && crypto.timingSafeEqual(expectedBuffer, suppliedBuffer)
}

function verifyWebhookSignature(rawBody: string | Buffer | undefined, signature: string | undefined) {
  const secret = process.env.GITHUB_WEBHOOK_SECRET
  if (!secret) return 'not-configured' as const
  if (!rawBody || !signature?.startsWith('sha256=')) return false
  const expected = `sha256=${crypto.createHmac('sha256', secret).update(rawBody).digest('hex')}`
  return valuesMatch(expected, signature)
}

function webhookNumber(value: unknown) {
  const number = typeof value === 'number' ? value : Number(value)
  return Number.isSafeInteger(number) && number > 0 ? number : null
}

function webhookAnalysis(eventName: string, payload: GitHubWebhookPayload, repository: { defaultBranch: string; monitoring: { status: string; monitorPushes: boolean; monitorPullRequests: boolean; monitorFailedChecks: boolean } | null }) {
  if (repository.monitoring?.status !== 'ACTIVE') return null
  if (eventName === 'push') {
    const branch = payload.ref?.startsWith('refs/heads/') ? payload.ref.slice('refs/heads/'.length) : null
    if (!repository.monitoring.monitorPushes || !branch || branch !== repository.defaultBranch || !payload.after) return null
    return { trigger: 'github.push', commitSha: payload.after, branch }
  }
  if (eventName === 'pull_request') {
    const supportedActions = new Set(['opened', 'reopened', 'synchronize', 'ready_for_review'])
    const headSha = payload.pull_request?.head?.sha
    if (!repository.monitoring.monitorPullRequests || !supportedActions.has(payload.action ?? '') || !headSha) return null
    return { trigger: 'github.pull_request', commitSha: headSha, branch: payload.pull_request?.head?.ref }
  }
  if (eventName === 'workflow_run') {
    const failedConclusions = new Set(['failure', 'timed_out', 'startup_failure', 'action_required'])
    const workflow = payload.workflow_run
    if (!repository.monitoring.monitorFailedChecks || !workflow?.head_sha || !failedConclusions.has(workflow.conclusion ?? '')) return null
    return { trigger: 'github.workflow_run.failure', commitSha: workflow.head_sha, branch: workflow.head_branch ?? undefined }
  }
  return null
}

function isUniqueConstraintError(error: unknown) {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'P2002'
}

function googleClient() {
  const clientId = required('GOOGLE_CLIENT_ID')
  const clientSecret = required('GOOGLE_CLIENT_SECRET')
  const redirectUri = process.env.GOOGLE_OAUTH_REDIRECT_URI ?? `${backendUrl}/api/auth/google/callback`
  return { clientId, client: new OAuth2Client(clientId, clientSecret, redirectUri) }
}

function jwtSecret() {
  const secret = required('AUTH_JWT_SECRET')
  if (Buffer.byteLength(secret, 'utf8') < 32) throw new Error('AUTH_JWT_SECRET must be at least 32 characters long.')
  return new TextEncoder().encode(secret)
}

async function createAccessToken(user: { id: string; email: string; displayName: string | null }) {
  return new SignJWT({ email: user.email, name: user.displayName ?? '' })
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
    .setSubject(user.id)
    .setIssuer(jwtIssuer)
    .setAudience(jwtAudience)
    .setIssuedAt()
    .setExpirationTime('7d')
    .sign(jwtSecret())
}

function getBearerToken(request: { headers: { authorization?: string } }) {
  const authorization = request.headers.authorization
  return authorization?.startsWith('Bearer ') ? authorization.slice('Bearer '.length).trim() : null
}

async function getAuthenticatedUser(request: { headers: { authorization?: string } }) {
  const token = getBearerToken(request)
  if (!token) return null
  try {
    const { payload } = await jwtVerify(token, jwtSecret(), {
      algorithms: ['HS256'],
      issuer: jwtIssuer,
      audience: jwtAudience,
    })
    if (!payload.sub) return null
    return await prisma.user.findUnique({ where: { id: payload.sub } })
  } catch {
    return null
  }
}

async function requireAuthenticatedUser(request: { headers: { authorization?: string } }, reply: { code: (statusCode: number) => { send: (payload: unknown) => unknown } }) {
  const user = await getAuthenticatedUser(request)
  if (user) return user
  reply.code(401).send({ error: 'Authentication required. Sign in with Google before continuing.' })
  return null
}

async function synchroniseInstallation(installationId: number, userId: string) {
  const details = await getInstallationDetails({ appId: githubAppId, clientId: githubAppClientId, privateKey: githubPrivateKey }, installationId)
  return prisma.$transaction(async (transaction) => {
    const installation = await transaction.gitHubInstallation.upsert({
      where: { installationId: details.installationId },
      create: { installationId: details.installationId, accountId: details.accountId, accountLogin: details.accountLogin, accountType: details.accountType, repositoryAccess: details.repositoryAccess, userId },
      update: { accountId: details.accountId, accountLogin: details.accountLogin, accountType: details.accountType, repositoryAccess: details.repositoryAccess, status: 'CONNECTED', userId },
    })
    for (const repository of details.repositories) {
      await transaction.repository.upsert({
        where: { githubRepoId: repository.githubRepoId },
        create: { ...repository, installationId: installation.id },
        update: { ...repository, installationId: installation.id },
      })
    }
    await transaction.auditEvent.create({
      data: {
        type: 'github.installation_synchronised',
        message: `Synced ${details.repositories.length} GitHub repositories for ${details.accountLogin}.`,
        metadata: { installationId, repositoryCount: details.repositories.length },
        actorUserId: userId,
      },
    })
    return { installation, repositoryCount: details.repositories.length }
  })
}

app.get('/health', async () => ({ status: 'ok', service: 'rebound-backend' }))

app.get('/api/auth/google/start', async (request, reply) => {
  try {
    const { client } = googleClient()
    const state = crypto.randomBytes(32).toString('base64url')
    reply.header('Set-Cookie', cookie('google_oauth_state', state, { maxAge: 600, path: '/api/auth' }))
    return reply.redirect(client.generateAuthUrl({ access_type: 'offline', prompt: 'select_account', scope: ['openid', 'email', 'profile'], state }))
  } catch (error) {
    request.log.error(error, 'Google OAuth is not configured')
    return reply.code(503).send({ error: 'Google sign-in is not configured. Add GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET to apps/backend/.env.' })
  }
})

app.get<{ Querystring: { code?: string; state?: string; error?: string } }>('/api/auth/google/callback', async (request, reply) => {
  const expectedState = getCookie(request, 'google_oauth_state')
  const suppliedState = request.query.state
  const clearState = cookie('google_oauth_state', '', { maxAge: 0, path: '/api/auth' })
  if (request.query.error) return reply.header('Set-Cookie', clearState).code(401).send({ error: 'Google sign-in was cancelled or denied.' })
  if (!request.query.code || !expectedState || !suppliedState || !valuesMatch(expectedState, suppliedState)) {
    return reply.header('Set-Cookie', clearState).code(403).send({ error: 'Google sign-in session has expired. Start again.' })
  }
  try {
    const { clientId, client } = googleClient()
    const { tokens } = await client.getToken(request.query.code)
    if (!tokens.id_token) throw new Error('Google did not return an ID token.')
    const ticket = await client.verifyIdToken({ idToken: tokens.id_token, audience: clientId })
    const payload = ticket.getPayload()
    const email = payload?.email?.toLowerCase()
    const googleSubject = payload?.sub
    if (!email || !googleSubject || payload.email_verified !== true) {
      return reply.header('Set-Cookie', clearState).code(403).send({ error: 'A verified Google email address is required.' })
    }
    const userBySubject = await prisma.user.findUnique({ where: { googleSubject } })
    const userByEmail = userBySubject ? null : await prisma.user.findUnique({ where: { email } })
    if (userByEmail?.googleSubject && userByEmail.googleSubject !== googleSubject) {
      return reply.header('Set-Cookie', clearState).code(409).send({ error: 'This email is already linked to a different Google account.' })
    }
    const displayName = payload.name ?? payload.given_name ?? email
    const user = userBySubject
      ? await prisma.user.update({ where: { id: userBySubject.id }, data: { email, displayName } })
      : userByEmail
        ? await prisma.user.update({ where: { id: userByEmail.id }, data: { googleSubject, displayName } })
        : await prisma.user.create({ data: { email, displayName, googleSubject } })
    const token = await createAccessToken(user)
    const redirectUrl = new URL('/auth/callback', frontendUrl)
    redirectUrl.searchParams.set('token', token)
    redirectUrl.searchParams.set('email', user.email)
    redirectUrl.searchParams.set('name', user.displayName ?? '')
    return reply.header('Set-Cookie', clearState).redirect(redirectUrl.toString())
  } catch (error) {
    request.log.error(error, 'Unable to complete Google OAuth callback')
    return reply.header('Set-Cookie', clearState).code(502).send({ error: 'Google sign-in could not be completed. Try again.' })
  }
})

app.get('/api/auth/me', async (request, reply) => {
  const user = await requireAuthenticatedUser(request, reply)
  if (!user) return reply
  return { id: user.id, email: user.email, displayName: user.displayName }
})

app.post('/api/auth/logout', async (request, reply) => {
  const user = await requireAuthenticatedUser(request, reply)
  if (!user) return reply
  return reply.code(204).send()
})

app.post('/api/github/connect', async (request, reply) => {
  const user = await requireAuthenticatedUser(request, reply)
  if (!user) return reply
  const state = crypto.randomBytes(32).toString('base64url')
  await prisma.gitHubInstallationState.create({
    data: {
      state,
      userId: user.id,
      expiresAt: new Date(Date.now() + 10 * 60 * 1000),
    },
  })
  return { installationUrl: `https://github.com/apps/${encodeURIComponent(githubAppSlug)}/installations/new?state=${encodeURIComponent(state)}` }
})

app.get<{ Querystring: { installation_id?: string; state?: string; setup_action?: string } }>('/api/github/setup', async (request, reply) => {
  const installationId = Number(request.query.installation_id)
  const suppliedState = request.query.state
  if (!Number.isSafeInteger(installationId) || installationId <= 0) return reply.code(400).send({ error: 'A valid GitHub installation_id is required.' })
  let userId: string
  if (suppliedState) {
    const pending = await prisma.gitHubInstallationState.findUnique({ where: { state: suppliedState } })
    const now = new Date()
    if (!pending || pending.usedAt || pending.expiresAt <= now) {
      return reply.code(403).send({ error: 'GitHub installation session has expired or was already used. Start the connection again.' })
    }
    const claim = await prisma.gitHubInstallationState.updateMany({
      where: { id: pending.id, usedAt: null, expiresAt: { gt: now } },
      data: { usedAt: now },
    })
    if (claim.count !== 1) {
      return reply.code(403).send({ error: 'GitHub installation session has expired or was already used. Start the connection again.' })
    }
    userId = pending.userId
  } else {
    // GitHub does not include our state when an existing installation is updated
    // from GitHub's own settings page. It is safe to resync only an installation
    // we have already recorded; a first-time installation still requires state.
    if (request.query.setup_action !== 'update') {
      return reply.code(403).send({ error: 'GitHub installation state is missing. Start the connection again.' })
    }
    const existingInstallation = await prisma.gitHubInstallation.findUnique({ where: { installationId: BigInt(installationId) } })
    if (!existingInstallation || existingInstallation.status !== 'CONNECTED') {
      return reply.code(403).send({ error: 'This GitHub installation is not connected to a Rebound user. Start the connection again.' })
    }
    userId = existingInstallation.userId
  }
  try {
    await synchroniseInstallation(installationId, userId)
    const redirectUrl = new URL(frontendUrl)
    redirectUrl.searchParams.set('github', 'connected')
    return reply.redirect(redirectUrl.toString())
  } catch (error) {
    request.log.error(error, 'Unable to synchronise GitHub installation')
    if (typeof error === 'object' && error !== null && 'status' in error && error.status === 401) {
      return reply.code(502).send({ error: 'GitHub rejected the App credentials. Verify the App ID and generate a fresh private key for this exact GitHub App.' })
    }
    return reply.code(502).send({ error: 'GitHub installation was created, but repository synchronisation failed. Please try again.' })
  }
})

app.post<{ Body: GitHubWebhookPayload }>('/api/github/webhooks', {
  config: { rawBody: true },
  bodyLimit: 1_048_576,
}, async (request, reply) => {
  const eventName = request.headers['x-github-event']
  const deliveryId = request.headers['x-github-delivery']
  const signature = request.headers['x-hub-signature-256']
  const signatureResult = verifyWebhookSignature(request.rawBody, typeof signature === 'string' ? signature : undefined)

  if (signatureResult === 'not-configured') {
    request.log.error('GITHUB_WEBHOOK_SECRET is not configured')
    return reply.code(503).send({ error: 'Webhook delivery is unavailable until GITHUB_WEBHOOK_SECRET is configured.' })
  }
  if (!signatureResult) return reply.code(401).send({ error: 'Webhook signature verification failed.' })
  if (typeof eventName !== 'string' || typeof deliveryId !== 'string') {
    return reply.code(400).send({ error: 'GitHub webhook event and delivery headers are required.' })
  }

  const payload = request.body
  const installationId = webhookNumber(payload.installation?.id)
  if (!installationId) return reply.code(202).send({ accepted: false, reason: 'No installation context.' })

  const installation = await prisma.gitHubInstallation.findUnique({ where: { installationId: BigInt(installationId) } })
  if (!installation || installation.status !== 'CONNECTED') {
    return reply.code(202).send({ accepted: false, reason: 'Installation is not connected.' })
  }

  const repositoryGithubId = webhookNumber(payload.repository?.id)
  const repository = repositoryGithubId
    ? await prisma.repository.findFirst({
      where: { githubRepoId: BigInt(repositoryGithubId), installationId: installation.id },
      include: { monitoring: true },
    })
    : null
  const analysis = repository ? webhookAnalysis(eventName, payload, repository) : null

  try {
    await prisma.$transaction(async (transaction) => {
      await transaction.webhookDelivery.create({
        data: {
          deliveryId,
          eventName,
          action: payload.action,
          payload: payload as Prisma.InputJsonValue,
          installationId: installation.id,
          repositoryId: repository?.id,
        },
      })
      await transaction.auditEvent.create({
        data: {
          type: 'github.webhook.received',
          message: `Received GitHub ${eventName}${payload.action ? `.${payload.action}` : ''} event.`,
          metadata: {
            deliveryId,
            eventName,
            ...(payload.action ? { action: payload.action } : {}),
          },
          repositoryId: repository?.id,
        },
      })
      if (analysis && repository) {
        const run = await transaction.analysisRun.create({
          data: { ...analysis, repositoryId: repository.id },
        })
        await transaction.auditEvent.create({
          data: {
            type: 'analysis.queued',
            message: `Queued analysis for ${repository.fullName} after GitHub ${eventName}.`,
            metadata: { trigger: analysis.trigger },
            repositoryId: repository.id,
            analysisRunId: run.id,
          },
        })
      }
    })
  } catch (error) {
    if (isUniqueConstraintError(error)) return reply.code(202).send({ accepted: true, duplicate: true, analysisQueued: false })
    request.log.error(error, 'Unable to persist GitHub webhook delivery')
    return reply.code(500).send({ error: 'Webhook delivery could not be recorded.' })
  }

  return reply.code(202).send({ accepted: true, duplicate: false, analysisQueued: analysis !== null })
})

app.get('/api/github/repositories', async (request, reply) => {
  const user = await requireAuthenticatedUser(request, reply)
  if (!user) return reply
  const repositories = await prisma.repository.findMany({
    where: { installation: { userId: user.id, status: 'CONNECTED' } },
    include: { monitoring: true, installation: { select: { accountLogin: true } } },
    orderBy: [{ owner: 'asc' }, { name: 'asc' }],
  })
  return repositories.map((repository) => ({
    id: repository.id,
    name: repository.name,
    fullName: repository.fullName,
    owner: repository.owner,
    description: repository.description ?? 'No description provided',
    language: repository.language ?? 'GitHub',
    monitored: repository.monitoring?.status === 'ACTIVE',
    installationAccount: repository.installation.accountLogin,
  }))
})

app.put<{ Body: { repositoryIds?: string[] } }>('/api/repositories/monitoring', async (request, reply) => {
  const user = await requireAuthenticatedUser(request, reply)
  if (!user) return reply
  const repositoryIds = [...new Set(request.body?.repositoryIds ?? [])]
  const allowed = await prisma.repository.findMany({ where: { id: { in: repositoryIds }, installation: { userId: user.id, status: 'CONNECTED' } }, select: { id: true } })
  if (allowed.length !== repositoryIds.length) return reply.code(400).send({ error: 'One or more repositories are not available to this account.' })
  const allRepositories = await prisma.repository.findMany({ where: { installation: { userId: user.id, status: 'CONNECTED' } }, select: { id: true } })
  const selected = new Set(repositoryIds)
  await prisma.$transaction(allRepositories.map((repository) => prisma.repositoryMonitoringConfig.upsert({
    where: { repositoryId: repository.id },
    create: { repositoryId: repository.id, status: selected.has(repository.id) ? 'ACTIVE' : 'PAUSED' },
    update: { status: selected.has(repository.id) ? 'ACTIVE' : 'PAUSED' },
  })))
  return { monitoredRepositoryIds: repositoryIds }
})

async function monitoredRepositoriesForUser(userId: string, repositoryId?: string) {
  const repositories = await prisma.repository.findMany({
    where: {
      ...(repositoryId ? { id: repositoryId } : {}),
      installation: { userId, status: 'CONNECTED' },
      monitoring: { status: 'ACTIVE' },
    },
    include: { monitoring: true, installation: { select: { installationId: true } } },
    orderBy: [{ owner: 'asc' }, { name: 'asc' }],
  })
  if (repositoryId && repositories.length === 0) return null
  return repositories
}

function activityKind(type: string) {
  if (type.includes('failed') || type.includes('dismissed')) return 'warning'
  if (type.includes('completed') || type.includes('approved')) return 'success'
  return 'neutral'
}

function latestFailureSummary(executions: Array<{ command: string; exitCode: number | null; stdout: string; stderr: string }>) {
  const failedExecution = executions.find((execution) => execution.exitCode !== null && execution.exitCode !== 0)
  if (!failedExecution) return null

  const output = `${failedExecution.stderr}\n${failedExecution.stdout}`
  const command = failedExecution.command.replace(/^\[[^\]]+\]\s*/, '')
  const isDependencyPreflight = command.includes('npm network preflight')
  const stageMatch = command.match(/(?:run|run-script)\s+([\w:-]+)/)
  const stage = isDependencyPreflight ? 'dependency network preflight' : stageMatch?.[1] ?? 'repository check'
  const allLines = output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
  const relevantLines = allLines
    .filter((line) => /\/workspace\/|\berror\b/i.test(line))
    .filter((line, index, lines) => lines.indexOf(line) === index)
    .slice(0, 4)

  return {
    stage,
    command,
    summary: isDependencyPreflight
      ? 'Dependency network is unavailable; package installation did not start.'
      : `${stage[0].toUpperCase()}${stage.slice(1)} failed (exit code ${failedExecution.exitCode}).`,
    details: relevantLines.length ? relevantLines : allLines.slice(0, 4),
  }
}

app.get<{ Querystring: { repositoryId?: string } }>('/api/dashboard', async (request, reply) => {
  const user = await requireAuthenticatedUser(request, reply)
  if (!user) return reply
  const repositories = await monitoredRepositoriesForUser(user.id, request.query.repositoryId)
  if (!repositories) return reply.code(404).send({ error: 'The selected repository is not monitored by this account.' })
  const repositoryIds = repositories.map((repository) => repository.id)
  const [openFindings, latestAnalysis, recentEvents] = await Promise.all([
    prisma.finding.findMany({
      where: { status: 'OPEN', analysisRun: { repositoryId: { in: repositoryIds } } },
      select: { analysisRun: { select: { repositoryId: true } } },
    }),
    prisma.analysisRun.findFirst({
      where: { repositoryId: { in: repositoryIds } },
      include: {
        repository: { select: { id: true, name: true, fullName: true } },
        findings: { select: { id: true, status: true } },
        executions: {
          select: { command: true, exitCode: true, stdout: true, stderr: true },
          orderBy: { createdAt: 'asc' },
        },
      },
      orderBy: { createdAt: 'desc' },
    }),
    prisma.auditEvent.findMany({
      where: {
        OR: [
          { repositoryId: { in: repositoryIds } },
          { actorUserId: user.id, repositoryId: null },
        ],
      },
      include: { repository: { select: { id: true, name: true, fullName: true } } },
      orderBy: { createdAt: 'desc' },
      take: 4,
    }),
  ])
  const openByRepository = new Map<string, number>()
  for (const finding of openFindings) {
    const repositoryId = finding.analysisRun.repositoryId
    openByRepository.set(repositoryId, (openByRepository.get(repositoryId) ?? 0) + 1)
  }
  const latestRuns = await prisma.analysisRun.findMany({
    where: { repositoryId: { in: repositoryIds } },
    distinct: ['repositoryId'],
    orderBy: [{ repositoryId: 'asc' }, { createdAt: 'desc' }],
    select: { repositoryId: true, status: true, updatedAt: true },
  })
  const latestRunByRepository = new Map(latestRuns.map((run) => [run.repositoryId, run]))
  const healthyRepositoryCount = repositories.filter((repository) => {
    const run = latestRunByRepository.get(repository.id)
    return run?.status === 'COMPLETED' && !openByRepository.has(repository.id)
  }).length
  return {
    monitoredRepositoryCount: repositories.length,
    healthyRepositoryCount,
    openFindingCount: openFindings.length,
    latestAnalysis: latestAnalysis && {
      id: latestAnalysis.id,
      status: latestAnalysis.status,
      trigger: latestAnalysis.trigger,
      createdAt: latestAnalysis.createdAt,
      updatedAt: latestAnalysis.updatedAt,
      repository: latestAnalysis.repository,
      openFindingCount: latestAnalysis.findings.filter((finding) => finding.status === 'OPEN').length,
      failure: latestAnalysis.status === 'FAILED' ? latestFailureSummary(latestAnalysis.executions) : null,
    },
    repositories: repositories.map((repository) => {
      const run = latestRunByRepository.get(repository.id)
      return {
        id: repository.id,
        name: repository.name,
        description: repository.description ?? 'No description provided',
        monitoringStatus: repository.monitoring?.status ?? 'PAUSED',
        openFindingCount: openByRepository.get(repository.id) ?? 0,
        latestAnalysisStatus: run?.status ?? null,
        updatedAt: run?.updatedAt ?? repository.monitoring?.updatedAt ?? repository.updatedAt,
      }
    }),
    recentActivity: recentEvents.map((event) => ({
      id: event.id,
      type: event.type,
      title: event.message,
      repositoryId: event.repositoryId,
      repositoryName: event.repository?.name ?? null,
      createdAt: event.createdAt,
      kind: activityKind(event.type),
    })),
  }
})

app.get<{ Querystring: { repositoryId?: string } }>('/api/activity', async (request, reply) => {
  const user = await requireAuthenticatedUser(request, reply)
  if (!user) return reply
  const repositories = await monitoredRepositoriesForUser(user.id, request.query.repositoryId)
  if (!repositories) return reply.code(404).send({ error: 'The selected repository is not monitored by this account.' })
  const repositoryIds = repositories.map((repository) => repository.id)
  const events = await prisma.auditEvent.findMany({
    where: {
      OR: [
        { repositoryId: { in: repositoryIds } },
        { actorUserId: user.id, repositoryId: null },
      ],
    },
    include: { repository: { select: { id: true, name: true, fullName: true } } },
    orderBy: { createdAt: 'desc' },
    take: 100,
  })
  return events.map((event) => ({
    id: event.id,
    type: event.type,
    title: event.message,
    repositoryId: event.repositoryId,
    repositoryName: event.repository?.name ?? null,
    createdAt: event.createdAt,
    kind: activityKind(event.type),
  }))
})

app.get<{ Querystring: { repositoryId?: string; status?: 'open' | 'approved' | 'dismissed' } }>('/api/findings', async (request, reply) => {
  const user = await requireAuthenticatedUser(request, reply)
  if (!user) return reply
  const repositories = await monitoredRepositoriesForUser(user.id, request.query.repositoryId)
  if (!repositories) return reply.code(404).send({ error: 'The selected repository is not monitored by this account.' })
  const statuses = { open: 'OPEN', approved: 'APPROVED', dismissed: 'DISMISSED' } as const
  const findings = await prisma.finding.findMany({
    where: {
      ...(request.query.status ? { status: statuses[request.query.status] } : {}),
      analysisRun: { repositoryId: { in: repositories.map((repository) => repository.id) } },
    },
    include: {
      analysisRun: { include: { repository: { select: { id: true, name: true, fullName: true } } } },
      proposedFix: { include: { approvalDecisions: { orderBy: { createdAt: 'desc' }, take: 1 } } },
    },
    orderBy: { createdAt: 'desc' },
  })
  return findings.map((finding) => ({
    id: finding.id,
    title: finding.title,
    explanation: finding.explanation,
    severity: finding.severity,
    status: finding.status,
    affectedFiles: finding.affectedFiles,
    evidence: finding.evidence,
    createdAt: finding.createdAt,
    repository: finding.analysisRun.repository,
    proposedFix: finding.proposedFix && {
      id: finding.proposedFix.id,
      summary: finding.proposedFix.summary,
      patch: finding.proposedFix.patch,
      status: finding.proposedFix.status,
      latestDecision: finding.proposedFix.approvalDecisions[0]?.decision ?? null,
    },
  }))
})

app.post<{ Params: { findingId: string }; Body: { decision?: 'APPROVED' | 'DISMISSED' } }>('/api/findings/:findingId/decision', async (request, reply) => {
  const user = await requireAuthenticatedUser(request, reply)
  if (!user) return reply
  const decision = request.body?.decision
  if (decision !== 'APPROVED' && decision !== 'DISMISSED') return reply.code(400).send({ error: 'A valid approval decision is required.' })
  const [finding] = await prisma.finding.findMany({
    where: { id: request.params.findingId, analysisRun: { repository: { installation: { userId: user.id, status: 'CONNECTED' } } } },
    include: { proposedFix: true, analysisRun: { select: { repositoryId: true } } },
    take: 1,
  })
  if (!finding?.proposedFix) return reply.code(404).send({ error: 'A reviewable proposed fix was not found.' })
  await prisma.$transaction(async (transaction) => {
    await transaction.approvalDecision.create({ data: { decision, proposedFixId: finding.proposedFix!.id, userId: user.id } })
    await transaction.proposedFix.update({ where: { id: finding.proposedFix!.id }, data: { status: decision } })
    await transaction.finding.update({ where: { id: finding.id }, data: { status: decision === 'APPROVED' ? 'APPROVED' : 'DISMISSED' } })
    await transaction.auditEvent.create({
      data: {
        type: decision === 'APPROVED' ? 'finding.approved' : 'finding.dismissed',
        message: `${decision === 'APPROVED' ? 'Approved' : 'Dismissed'} proposed fix for ${finding.title}.`,
        actorUserId: user.id,
        repositoryId: finding.analysisRun.repositoryId,
      },
    })
  })
  return { findingId: finding.id, decision }
})

app.post<{ Body: { repositoryId?: string } }>('/api/analysis/sync', async (request, reply) => {
  const user = await requireAuthenticatedUser(request, reply)
  if (!user) return reply
  const repositories = await monitoredRepositoriesForUser(user.id, request.body?.repositoryId)
  if (!repositories) return reply.code(404).send({ error: 'The selected repository is not monitored by this account.' })
  try {
    const queuedRuns = await Promise.all(repositories.map(async (repository) => ({
      repository,
      commitSha: await getRepositoryHead(
        { appId: githubAppId, clientId: githubAppClientId, privateKey: githubPrivateKey },
        Number(repository.installation.installationId),
        repository.owner,
        repository.name,
        repository.defaultBranch,
      ),
    })))
    await prisma.$transaction(async (transaction) => {
      for (const { repository, commitSha } of queuedRuns) {
        const run = await transaction.analysisRun.create({
          data: { trigger: 'manual.sync', commitSha, branch: repository.defaultBranch, repositoryId: repository.id },
        })
        await transaction.auditEvent.create({
          data: {
            type: 'sync.queued',
            message: `Queued manual analysis for ${repository.fullName}.`,
            actorUserId: user.id,
            repositoryId: repository.id,
            analysisRunId: run.id,
          },
        })
      }
    })
    return { queuedRepositoryCount: queuedRuns.length, workerEnabled: true }
  } catch (error) {
    request.log.error(error, 'Unable to queue a manual analysis run')
    return reply.code(502).send({ error: 'Could not fetch the selected repository head from GitHub.' })
  }
})

const host = process.env.HOST ?? '127.0.0.1'
await app.listen({ port, host })
