import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { apiBaseUrl, apiFetch } from './api'

type Step = 'sign-in' | 'connect' | 'repositories' | 'monitoring' | 'dashboard' | 'activity' | 'finding'
type RepoFilter = 'all' | string
type FindingFilter = 'all' | 'open' | 'approved' | 'dismissed'
type Repository = { id: string; name: string; description: string; language: string; selected: boolean; installationAccount: string }
type ConnectedRepositoryResponse = Omit<Repository, 'selected'> & { monitored: boolean }
type AuthenticatedUser = { id: string; email: string; displayName: string | null }
type Activity = { id: string; type: string; title: string; repositoryId: string | null; repositoryName: string | null; createdAt: string; kind: 'warning' | 'success' | 'neutral' }
type LatestAnalysis = {
  id: string; status: string; trigger: string; createdAt: string; updatedAt: string
  repository: { id: string; name: string; fullName: string }; openFindingCount: number
  failure: null | { stage: string; command: string; summary: string; details: string[] }
}
type Dashboard = {
  monitoredRepositoryCount: number
  healthyRepositoryCount: number
  openFindingCount: number
  latestAnalysis: LatestAnalysis | null
  repositories: Array<{ id: string; name: string; description: string; monitoringStatus: string; openFindingCount: number; latestAnalysisStatus: string | null; updatedAt: string }>
  recentActivity: Activity[]
}
type Finding = {
  id: string
  title: string
  explanation: string
  severity: string
  status: string
  affectedFiles: unknown
  evidence: unknown
  createdAt: string
  repository: { id: string; name: string; fullName: string }
  proposedFix: null | { id: string; summary: string; patch: string; status: string; latestDecision: string | null }
}

const flow = ['Google Sign-In', 'Connect GitHub App', 'Choose repositories', 'Configure monitoring', 'Review insights']
const Button = ({ children, onClick, variant = 'primary', disabled = false }: { children: ReactNode; onClick?: () => void; variant?: 'primary' | 'secondary' | 'ghost'; disabled?: boolean }) => <button className={'button ' + variant} onClick={onClick} disabled={disabled}>{children}</button>
const Logo = () => <div className="logo"><span className="logo-mark">✦</span><span>Rebound</span></div>

function RepoSelect({ value, setValue, options }: { value: RepoFilter; setValue: (value: RepoFilter) => void; options: Repository[] }) {
  return <label className="repo-filter"><span>Repository</span><select value={value} onChange={(event) => setValue(event.target.value)}><option value="all">All repositories</option>{options.map((repository) => <option key={repository.id} value={repository.id}>{repository.name}</option>)}</select></label>
}

function displayTime(value: string) {
  return new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }).format(new Date(value))
}

function ActivityList({ entries }: { entries: Activity[] }) {
  if (!entries.length) return <div className="empty-state"><span>○</span><strong>No activity yet</strong><p>GitHub events, sync requests, analyses, and review decisions will appear here.</p></div>
  return <div className="activity-list">{entries.map((activity) => <div className="activity" key={activity.id}><span className={'activity-dot ' + activity.kind} /><div><strong>{activity.title}</strong><small>{activity.repositoryName ?? 'Workspace activity'}</small></div><time>{displayTime(activity.createdAt)}</time></div>)}</div>
}

function affectedFiles(value: unknown) {
  if (Array.isArray(value)) return value.filter((item): item is string => typeof item === 'string')
  if (typeof value === 'string') return [value]
  return []
}

export default function App() {
  const [returnedFromGithub] = useState(new URLSearchParams(window.location.search).get('github') === 'connected')
  const [isLiveConnection, setIsLiveConnection] = useState(returnedFromGithub)
  const [step, setStep] = useState<Step>(returnedFromGithub ? 'repositories' : 'sign-in')
  const [availableRepositories, setAvailableRepositories] = useState<Repository[]>([])
  const [chosen, setChosen] = useState<string[]>([])
  const [filter, setFilter] = useState<RepoFilter>('all')
  const [findingFilter, setFindingFilter] = useState<FindingFilter>('all')
  const [dashboard, setDashboard] = useState<Dashboard | null>(null)
  const [activity, setActivity] = useState<Activity[]>([])
  const [findings, setFindings] = useState<Finding[]>([])
  const [syncing, setSyncing] = useState(false)
  const [savingMonitoring, setSavingMonitoring] = useState(false)
  const [connectionError, setConnectionError] = useState<string | null>(null)
  const [dataError, setDataError] = useState<string | null>(null)
  const [syncMessage, setSyncMessage] = useState<string | null>(null)
  const [authenticatedUser, setAuthenticatedUser] = useState<AuthenticatedUser | null>(null)
  const [sessionChecked, setSessionChecked] = useState(false)
  const [refreshVersion, setRefreshVersion] = useState(0)

  useEffect(() => {
    apiFetch('/api/auth/me')
      .then(async (response) => {
        if (response.status === 401) return null
        if (!response.ok) throw new Error('Your Google sign-in session could not be verified.')
        return response.json() as Promise<AuthenticatedUser>
      })
      .then((signedInUser) => {
        if (signedInUser) {
          setAuthenticatedUser(signedInUser)
          setIsLiveConnection(true)
        }
        setSessionChecked(true)
      })
      .catch((error: unknown) => {
        setConnectionError(error instanceof Error ? error.message : 'Your Google sign-in session could not be verified.')
        setSessionChecked(true)
      })
  }, [])

  useEffect(() => {
    if (!isLiveConnection) return
    apiFetch('/api/github/repositories')
      .then(async (response) => {
        if (!response.ok) throw new Error('Could not load repositories from the GitHub installation.')
        return response.json() as Promise<ConnectedRepositoryResponse[]>
      })
      .then((connectedRepositories) => {
        const mapped = connectedRepositories.map((repository) => ({ ...repository, selected: repository.monitored }))
        setAvailableRepositories(mapped)
        setChosen(mapped.filter((repository) => repository.selected).map((repository) => repository.id))
        setConnectionError(null)
        if (returnedFromGithub) {
          setStep('repositories')
          window.history.replaceState({}, '', window.location.pathname)
        } else if (sessionChecked) {
          setStep(mapped.some((repository) => repository.selected) ? 'dashboard' : mapped.length ? 'repositories' : 'connect')
        }
      })
      .catch((error: unknown) => setConnectionError(error instanceof Error ? error.message : 'Could not load GitHub repositories.'))
  }, [isLiveConnection, returnedFromGithub, sessionChecked])

  useEffect(() => {
    if (!isLiveConnection || !sessionChecked || !['dashboard', 'activity', 'finding'].includes(step)) return
    const query = new URLSearchParams()
    if (filter !== 'all') query.set('repositoryId', filter)
    const findingQuery = new URLSearchParams(query)
    if (findingFilter !== 'all') findingQuery.set('status', findingFilter)
    const suffix = query.size ? `?${query}` : ''
    const findingsSuffix = findingQuery.size ? `?${findingQuery}` : ''
    Promise.all([apiFetch(`/api/dashboard${suffix}`), apiFetch(`/api/activity${suffix}`), apiFetch(`/api/findings${findingsSuffix}`)])
      .then(async ([dashboardResponse, activityResponse, findingsResponse]) => {
        if (!dashboardResponse.ok || !activityResponse.ok || !findingsResponse.ok) throw new Error('Could not load the latest workspace data.')
        const [nextDashboard, nextActivity, nextFindings] = await Promise.all([
          dashboardResponse.json() as Promise<Dashboard>,
          activityResponse.json() as Promise<Activity[]>,
          findingsResponse.json() as Promise<Finding[]>,
        ])
        setDashboard(nextDashboard)
        setActivity(nextActivity)
        setFindings(nextFindings)
        setDataError(null)
      })
      .catch((error: unknown) => setDataError(error instanceof Error ? error.message : 'Could not load the latest workspace data.'))
  }, [filter, findingFilter, isLiveConnection, refreshVersion, sessionChecked, step])

  const selectedRepositories = useMemo(() => availableRepositories.filter((repository) => chosen.includes(repository.id)), [availableRepositories, chosen])
  const displayName = authenticatedUser?.displayName ?? authenticatedUser?.email ?? 'Your workspace'
  const initials = displayName.split(/\s+/).filter(Boolean).slice(0, 2).map((part) => part[0]).join('').toUpperCase() || 'RB'
  const firstName = displayName.trim().split(/\s+/)[0] || 'there'
  const organizationName = selectedRepositories[0]?.installationAccount ?? availableRepositories[0]?.installationAccount ?? 'GitHub'
  const toggle = (id: string) => setChosen((current) => current.includes(id) ? current.filter((item) => item !== id) : [...current, id])

  const connectGitHub = async () => {
    setConnectionError(null)
    try {
      const response = await apiFetch('/api/github/connect', { method: 'POST' })
      if (!response.ok) throw new Error('Could not start the GitHub App connection.')
      const { installationUrl } = await response.json() as { installationUrl: string }
      window.location.assign(installationUrl)
    } catch (error) {
      setConnectionError(error instanceof Error ? error.message : 'Could not start the GitHub App connection.')
    }
  }

  const startMonitoring = async () => {
    setSavingMonitoring(true)
    setConnectionError(null)
    try {
      const response = await apiFetch('/api/repositories/monitoring', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ repositoryIds: chosen }) })
      if (!response.ok) throw new Error('Could not save monitoring choices.')
      setStep('dashboard')
      setRefreshVersion((version) => version + 1)
    } catch (error) {
      setConnectionError(error instanceof Error ? error.message : 'Could not save monitoring choices.')
    } finally {
      setSavingMonitoring(false)
    }
  }

  const runSync = async () => {
    setSyncing(true)
    setSyncMessage(null)
    try {
      const response = await apiFetch('/api/analysis/sync', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(filter === 'all' ? {} : { repositoryId: filter }) })
      if (!response.ok) throw new Error('Could not record the manual sync request.')
      const result = await response.json() as { queuedRepositoryCount: number; workerEnabled: boolean }
      setSyncMessage(`Analysis queued for ${result.queuedRepositoryCount} ${result.queuedRepositoryCount === 1 ? 'repository' : 'repositories'}.`)
      setRefreshVersion((version) => version + 1)
    } catch (error) {
      setDataError(error instanceof Error ? error.message : 'Could not record the manual sync request.')
    } finally {
      setSyncing(false)
    }
  }

  const decide = async (finding: Finding, decision: 'APPROVED' | 'DISMISSED') => {
    const response = await apiFetch(`/api/findings/${finding.id}/decision`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ decision }) })
    if (!response.ok) throw new Error('Could not save your review decision.')
    setRefreshVersion((version) => version + 1)
  }

  if (step === 'sign-in') return <main className="auth-layout"><div className="auth-copy"><Logo /><div><p className="eyebrow">SELF-HEALING OPERATIONS</p><h1>Understand failures.<br /><em>Stay in control.</em></h1><p className="lead">A calm, approval-first workspace for monitoring your software and reviewing proposed repairs.</p></div><div className="principle"><span>◎</span><div><strong>Read-only by design</strong><p>Rebound never changes code or creates pull requests without your approval.</p></div></div></div><section className="auth-card"><div><p className="eyebrow">WELCOME</p><h2>Sign in to get started</h2><p>Use your work account to create a secure workspace.</p></div>{connectionError && <p className="fine-print">{connectionError}</p>}<Button onClick={() => window.location.assign(`${apiBaseUrl}/api/auth/google/start`)}><span className="google">G</span> Continue with Google</Button><small className="fine-print">You will be redirected to Google to securely sign in.</small></section></main>

  if (step === 'connect' || step === 'repositories' || step === 'monitoring') {
    const current = step === 'connect' ? 1 : step === 'repositories' ? 2 : 3
    return <main className="onboarding"><header><Logo /><div className="profile"><span>{initials}</span>{displayName}</div></header><div className="stepper">{flow.map((label, index) => <div className={'step ' + (index <= current ? 'active' : '')} key={label}><span>{index < current ? '✓' : index + 1}</span><small>{label}</small></div>)}</div><section className="setup-card">
      {step === 'connect' && <><div className="setup-icon github">◐</div><p className="eyebrow">STEP 2 OF 5</p><h1>Connect GitHub App</h1><p className="lead">GitHub will ask you to choose the account and repositories our App can read.</p>{connectionError && <p className="fine-print">{connectionError}</p>}<div className="permission-list"><p><span>✓</span> Read repository contents and metadata</p><p><span>✓</span> Read pull requests and workflow results</p><p><span>✓</span> Receive webhook notifications</p><p className="muted"><span>—</span> No code changes, branches, or pull requests without approval</p></div><Button onClick={connectGitHub}>Connect GitHub App →</Button><Button variant="ghost" onClick={() => setStep('sign-in')}>Back</Button></>}
      {step === 'repositories' && <><p className="eyebrow">STEP 3 OF 5</p><h1>Choose repositories to monitor</h1><p className="lead">These repositories are already allowed through your GitHub App installation. Choose which ones Rebound should monitor.</p>{connectionError && <p className="fine-print">{connectionError}</p>}<div className="org-row"><span className="org-avatar">{organizationName.slice(0, 1).toUpperCase()}</span><div><strong>{organizationName}</strong><small>Connected GitHub account</small></div><span className="connected">Connected</span></div><div className="repo-list">{availableRepositories.map((repository) => <label className={'repo-row ' + (chosen.includes(repository.id) ? 'selected' : '')} key={repository.id}><input type="checkbox" checked={chosen.includes(repository.id)} onChange={() => toggle(repository.id)} /><span className="repo-check">✓</span><span><strong>{repository.name}</strong><small>{repository.description}</small></span><code>{repository.language}</code></label>)}</div><div className="button-row"><Button variant="secondary" onClick={() => setStep('connect')}>Back</Button><Button disabled={!chosen.length} onClick={() => setStep('monitoring')}>Continue →</Button></div></>}
      {step === 'monitoring' && <><p className="eyebrow">STEP 4 OF 5</p><h1>Configure monitoring</h1><p className="lead">Choose what should start an analysis.</p><div className="setting-list">{['Pushes to monitored branches', 'Pull requests', 'Failed CI and test checks'].map((title) => <label className="toggle-row" key={title}><span><strong>{title}</strong><small>Start analysis when this event is received.</small></span><input type="checkbox" defaultChecked /><i /></label>)}</div><div className="cadence"><span><strong>Backup check frequency</strong><small>Checks state when no GitHub webhook arrives.</small></span><div><button className="chosen">Webhook instant</button><button>Hourly backup check</button><button>Daily backup check</button></div></div><div className="button-row"><Button variant="secondary" onClick={() => setStep('repositories')}>Back</Button><Button disabled={savingMonitoring} onClick={startMonitoring}>{savingMonitoring ? 'Saving…' : 'Start monitoring →'}</Button></div></>}
    </section></main>
  }

  const currentFinding = findings[0] ?? null
  return <div className="app-shell"><aside><Logo /><nav><button className={step === 'dashboard' ? 'nav-active' : ''} onClick={() => setStep('dashboard')}>⌂ <span>Overview</span></button><button className={step === 'finding' ? 'nav-active' : ''} onClick={() => setStep('finding')}>◈ <span>Findings</span><b>{dashboard?.openFindingCount ?? 0}</b></button><button className={step === 'activity' ? 'nav-active' : ''} onClick={() => setStep('activity')}>◫ <span>Activity</span></button></nav><div className="sidebar-bottom"><span className="avatar">{initials}</span><div><strong>{displayName}</strong><small>{organizationName}</small></div></div></aside><main className="dashboard">
    {step !== 'finding' && <header className="dashboard-head"><div><p className="eyebrow">{step === 'activity' ? 'AUDIT LOG' : 'OVERVIEW'}</p><h1>{step === 'activity' ? 'Activity timeline' : `Good morning, ${firstName}.`}</h1><p>{step === 'activity' ? 'Persisted GitHub, analysis, and review activity.' : 'Current health of your monitored software.'}</p></div><div className="header-actions"><RepoSelect value={filter} setValue={setFilter} options={selectedRepositories} />{step === 'dashboard' && <div className="run-sync-control"><Button onClick={runSync} disabled={syncing}>{syncing ? 'Queueing analysis…' : '↻ Run sync'}</Button><small>Queues an isolated build and type-check run for selected repositories.</small></div>}</div></header>}
    {dataError && <p className="fine-print">{dataError}</p>}
    {syncMessage && <div className="notice"><span>✓</span><p>{syncMessage}</p></div>}
    {step === 'dashboard' && <Overview dashboard={dashboard} activities={dashboard?.recentActivity ?? []} openFinding={() => setStep('finding')} openActivity={() => setStep('activity')} manageRepositories={() => setStep('repositories')} />}
    {step === 'activity' && <section className="panel audit-panel"><div className="panel-heading"><div><p className="eyebrow">READ-ONLY ACTIVITY</p><h2>{filter === 'all' ? 'Monitoring and review history' : 'Repository activity'}</h2></div><span className="status status-good">Persisted</span></div><p className="audit-intro">This timeline is sourced from the application audit log.</p><ActivityList entries={activity} /></section>}
    {step === 'finding' && <section className="finding-page"><button className="back-link" onClick={() => setStep('dashboard')}>← Back to overview</button><div className="finding-heading"><div><p className="eyebrow">FINDINGS</p><h1>Review proposed fixes</h1><p>Read-only findings for your selected monitored repositories.</p></div><div className="finding-filters"><RepoSelect value={filter} setValue={setFilter} options={selectedRepositories} /><label className="repo-filter"><span>Status</span><select value={findingFilter} onChange={(event) => setFindingFilter(event.target.value as FindingFilter)}><option value="all">All statuses</option><option value="open">Open</option><option value="approved">Approved</option><option value="dismissed">Dismissed</option></select></label></div></div>{currentFinding ? <FindingView finding={currentFinding} decide={decide} /> : <div className="panel empty-state finding-empty"><span>✓</span><h2>No matching findings</h2><p>There are no persisted findings for this repository and status filter. A real finding appears after the worker completes an analysis.</p></div>}</section>}
  </main></div>
}

function Overview({ dashboard, activities, openFinding, openActivity, manageRepositories }: { dashboard: Dashboard | null; activities: Activity[]; openFinding: () => void; openActivity: () => void; manageRepositories: () => void }) {
  const latest = dashboard?.latestAnalysis
  const latestState = latest?.status === 'FAILED'
    ? <FailureSummary failure={latest.failure} />
    : <div className="empty-state"><span>{latest?.openFindingCount ? '!' : '✓'}</span><strong>{latest?.openFindingCount ? `${latest.openFindingCount} open finding${latest.openFindingCount === 1 ? '' : 's'}` : 'No open findings in this run'}</strong>{latest && <p>Triggered by {latest.trigger} on {displayTime(latest.createdAt)}.</p>}{latest?.openFindingCount ? <button className="text-button" onClick={openFinding}>Review findings →</button> : null}</div>
  return <><section className="health-grid"><article><span className="metric-label">MONITORED</span><strong>{dashboard?.monitoredRepositoryCount ?? 0}</strong><small>repositories</small></article><article><span className="metric-label">HEALTHY</span><strong>{dashboard?.healthyRepositoryCount ?? 0}</strong><small>completed without open findings</small></article><article className={dashboard?.openFindingCount ? 'warning-card' : ''}><span className="metric-label">NEEDS ATTENTION</span><strong>{dashboard?.openFindingCount ?? 0}</strong><small>open findings</small></article><article><span className="metric-label">LATEST RUN</span><strong>{latest?.status ?? '—'}</strong><small>{latest ? displayTime(latest.updatedAt) : 'No analysis run yet'}</small></article></section><section className="dashboard-grid"><article className="panel agent-panel"><div className="panel-heading"><div><p className="eyebrow">LATEST ANALYSIS</p><h2>{latest?.repository.name ?? 'No analysis run yet'}</h2></div>{latest && <span className={'status ' + (latest.status === 'FAILED' || latest.openFindingCount ? 'status-warning' : latest.status === 'COMPLETED' ? 'status-good' : 'status-muted')}>{latest.status}</span>}</div>{latest ? latestState : <div className="empty-state"><span>○</span><strong>Waiting for the first isolated check</strong><p>Use Run sync to queue a type-check and build. Agent-generated findings come in the next phase.</p></div>}</article><article className="panel activity-panel"><div className="panel-heading"><div><p className="eyebrow">MONITORING</p><h2>Recent activity</h2></div><button className="text-button" onClick={openActivity}>View all</button></div><ActivityList entries={activities} /></article></section><section className="panel repository-panel"><div className="panel-heading"><div><p className="eyebrow">REPOSITORIES</p><h2>Monitoring status</h2></div><button className="text-button" onClick={manageRepositories}>Manage repositories</button></div>{dashboard?.repositories.length ? dashboard.repositories.map((repository) => <div className="repository-status" key={repository.id}><span className="repo-icon">⌘</span><div><strong>{repository.name}</strong><small>{repository.description}</small></div><span className={'status ' + (repository.openFindingCount ? 'status-warning' : 'status-good')}>{repository.openFindingCount ? `${repository.openFindingCount} finding${repository.openFindingCount === 1 ? '' : 's'}` : repository.latestAnalysisStatus ?? repository.monitoringStatus}</span><span className="updated">Updated {displayTime(repository.updatedAt)}</span></div>) : <div className="empty-state"><span>○</span><strong>No monitored repositories</strong><p>Select a repository to begin monitoring.</p></div>}</section></>
}

function FailureSummary({ failure }: { failure: LatestAnalysis['failure'] }) {
  if (!failure) return <div className="empty-state failure-summary"><span>!</span><strong>Analysis failed before a diagnostic was recorded.</strong></div>
  return <div className="failure-summary"><span className="failure-icon">!</span><div><strong>{failure.summary}</strong><p>Command: <code>{failure.command}</code></p>{failure.details.length > 0 && <ul>{failure.details.map((detail) => <li key={detail}><code>{detail}</code></li>)}</ul>}</div></div>
}

function FindingView({ finding, decide }: { finding: Finding; decide: (finding: Finding, decision: 'APPROVED' | 'DISMISSED') => Promise<void> }) {
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const files = affectedFiles(finding.affectedFiles)
  const review = async (decision: 'APPROVED' | 'DISMISSED') => {
    setSaving(true)
    setError(null)
    try { await decide(finding, decision) } catch (reason) { setError(reason instanceof Error ? reason.message : 'Could not save your review decision.') } finally { setSaving(false) }
  }
  return <><div className="finding-grid"><article className="panel finding-summary"><p className="eyebrow">{finding.severity} FINDING</p><h2>{finding.title}</h2><p>{finding.explanation}</p><div className="affected"><span>⌘</span><div><small>AFFECTED FILES</small>{files.length ? files.map((file) => <code key={file}>{file}</code>) : <code>No file path recorded</code>}</div></div></article><article className="panel proposed-fix"><div className="panel-heading"><div><p className="eyebrow">PROPOSED FIX</p><h2>{finding.proposedFix?.summary ?? 'No proposed fix yet'}</h2></div><span className={'status ' + (finding.status === 'OPEN' ? 'status-warning' : finding.status === 'APPROVED' ? 'status-good' : 'status-muted')}>{finding.status.toLowerCase()}</span></div>{finding.proposedFix ? <><pre>{finding.proposedFix.patch || 'No patch has been recorded.'}</pre><div className="safety-note"><span>◎</span><p>Phase 1 is read-only. Approval records your decision only; no branch or pull request will be created.</p></div>{error && <p className="fine-print">{error}</p>}{finding.status === 'OPEN' && <div className="approval-actions"><Button disabled={saving} onClick={() => void review('APPROVED')}>Approve proposed fix</Button><Button disabled={saving} variant="secondary" onClick={() => void review('DISMISSED')}>Dismiss</Button></div>}</> : <div className="empty-state"><span>○</span><strong>Awaiting proposed fix</strong><p>The worker has not saved a proposed fix for this finding.</p></div>}</article></div><article className="panel explanation"><p className="eyebrow">ANALYSIS EXPLANATION</p><p>{finding.explanation}</p></article></>
}
