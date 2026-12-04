import { App } from 'octokit'

export type GitHubAppConfig = {
  appId: string
  clientId?: string
  privateKey: string
}

export type InstalledRepository = {
  githubRepoId: bigint
  owner: string
  name: string
  fullName: string
  defaultBranch: string
  private: boolean
  archived: boolean
  description: string | null
  language: string | null
}

export type InstallationDetails = {
  installationId: bigint
  accountId: bigint
  accountLogin: string
  accountType: string
  repositoryAccess: string
  repositories: InstalledRepository[]
}

function createApp(config: GitHubAppConfig) {
  // GitHub recommends the Client ID as the JWT issuer. The numeric App ID is
  // retained as a fallback for older App registrations.
  return new App({ appId: config.clientId ?? config.appId, privateKey: config.privateKey })
}

function isInstallationTokenAuthentication(
  value: unknown,
): value is { type: 'token'; tokenType: 'installation'; token: string } {
  return typeof value === 'object'
    && value !== null
    && 'type' in value
    && value.type === 'token'
    && 'tokenType' in value
    && value.tokenType === 'installation'
    && 'token' in value
    && typeof value.token === 'string'
}

/** Returns a short-lived installation token for one repository only. Keep this server-side. */
export async function getRepositoryInstallationToken(
  config: GitHubAppConfig,
  installationId: number,
  repositoryId: bigint,
) {
  const authentication = await createApp(config).octokit.auth({
    type: 'installation',
    installationId,
    repositoryIds: [Number(repositoryId)],
  })
  if (!isInstallationTokenAuthentication(authentication)) {
    throw new Error('GitHub did not return an installation access token.')
  }
  return authentication.token
}

/** Resolves the commit that a manual analysis run should inspect. */
export async function getRepositoryHead(
  config: GitHubAppConfig,
  installationId: number,
  owner: string,
  repository: string,
  ref: string,
) {
  const installationOctokit = await createApp(config).getInstallationOctokit(installationId)
  const response = await installationOctokit.request('GET /repos/{owner}/{repo}/commits/{ref}', {
    owner,
    repo: repository,
    ref,
  })
  return response.data.sha
}

/** Keeps GitHub App private keys and installation tokens on the server only. */
export async function getInstallationDetails(
  config: GitHubAppConfig,
  installationId: number,
): Promise<InstallationDetails> {
  // GitHub recommends the Client ID as the JWT issuer. The numeric App ID is
  // retained for records and remains a fallback for older App registrations.
  const app = createApp(config)
  const [installationResponse, installationOctokit] = await Promise.all([
    app.octokit.request('GET /app/installations/{installation_id}', { installation_id: installationId }),
    app.getInstallationOctokit(installationId),
  ])
  const repositories = await installationOctokit.paginate('GET /installation/repositories', { per_page: 100 })
  const installation = installationResponse.data
  const account = installation.account

  if (!account || !('login' in account)) {
    throw new Error('The GitHub installation does not have a supported user or organization account.')
  }

  return {
    installationId: BigInt(installation.id),
    accountId: BigInt(account.id),
    accountLogin: account.login,
    accountType: installation.target_type,
    repositoryAccess: installation.repository_selection,
    repositories: repositories.map((repository) => ({
      githubRepoId: BigInt(repository.id),
      owner: repository.owner.login,
      name: repository.name,
      fullName: repository.full_name,
      defaultBranch: repository.default_branch,
      private: repository.private,
      archived: repository.archived,
      description: repository.description,
      language: repository.language,
    })),
  }
}
