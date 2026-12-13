import { getWorkspaceOrThrow } from '../db/repos/workspaces'
import {
  getActiveDeliveryProject,
  linkDeliveryWorkspace,
  listDeliveryProjects,
  setDeliveryProjectRetired,
  unlinkDeliveryWorkspace
} from '../projects/store'
import { listDeliveryTickets } from '../projects/tools'
import { createProjectWorkspace } from '../projects/workspace'
import { closeSessionRow, createSession, listSessions } from '../sessions/service'
import { handle, type IpcDeps } from './registry'

export function registerDeliveryProjectsIpc({ db, dataRoot }: IpcDeps): void {
  handle('deliveryProjects:list', () => listDeliveryProjects(db))
  handle('deliveryProjects:tickets', () => listDeliveryTickets(db))
  handle('deliveryProjects:create', ({ name }) => createProjectWorkspace(db, dataRoot, name))
  handle('deliveryProjects:link', ({ projectId, workspaceId }) => {
    const workspace = getWorkspaceOrThrow(db, workspaceId)
    if (workspace.archived || workspace.state !== 'ready') {
      throw new Error('Choose a ready workspace to link to this Project.')
    }
    return linkDeliveryWorkspace(db, projectId, workspaceId)
  })
  handle('deliveryProjects:unlink', ({ projectId, workspaceId }) =>
    unlinkDeliveryWorkspace(db, projectId, workspaceId)
  )
  handle('deliveryProjects:setRetired', ({ projectId, retired }) => {
    const project = setDeliveryProjectRetired(db, projectId, retired)
    if (retired && project.coordinatorWorkspaceId !== null) {
      for (const session of listSessions(db, project.coordinatorWorkspaceId)) closeSessionRow(db, session.id)
    }
    return project
  })
  handle('deliveryProjects:start', ({ projectId, backend, model, effort }) => {
    const { coordinatorWorkspaceId } = getActiveDeliveryProject(db, projectId)
    if (coordinatorWorkspaceId === null) throw new Error('This Project has no Coordinator workspace.')
    const existing = listSessions(db, coordinatorWorkspaceId).find((session) => !session.parentSessionId)
    return (
      existing ??
      createSession(db, { workspaceId: coordinatorWorkspaceId, backend, model, effort, title: 'Coordinator' })
    )
  })
}
