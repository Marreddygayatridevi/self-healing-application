export type IntegrationStatus = 'connected' | 'disconnected' | 'suspended'
export type RepositoryMonitoringStatus = 'active' | 'paused'

export type GitHubInstallation = {
  installationId: number
  accountLogin: string
  accountType: 'User' | 'Organization'
  status: IntegrationStatus
}
