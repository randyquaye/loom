/** The backing repository row is reserved for a Project's non-Git Coordinator. */
export const DELIVERY_PROJECT_REPO_PREFIX = 'loom-delivery-project:'

export interface DeliveryProject {
  id: string
  name: string
  createdAt: number
  retiredAt: number | null
  coordinatorWorkspaceId: string | null
  workspaceIds: string[]
}

export interface DeliveryTicket {
  id: string
  projectId: string
  projectName: string
  workspaceId: string | null
  workspaceName: string | null
  repositoryId: string | null
  repositoryName: string | null
  sessionId: string | null
  after: string | null
  text: string
  criteria: string
  createdAt: number
  state: 'backlog' | 'todo' | 'queued' | 'running' | 'returned' | 'failed' | 'accepted'
  result: string | null
  evidence: string | null
}
