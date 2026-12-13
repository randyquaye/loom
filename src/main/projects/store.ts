import { randomUUID } from 'node:crypto'
import type Database from 'better-sqlite3'
import { DELIVERY_PROJECT_REPO_PREFIX, type DeliveryProject } from '../../shared/delivery-projects'
import { getWorkspaceOrThrow } from '../db/repos/workspaces'

interface DbDeliveryProject {
  id: string
  name: string
  created_at: number
  retired_at: number | null
  coordinator_workspace_id: string | null
  workspace_ids: string
}

const SELECT = `
  SELECT id, name, created_at, retired_at, coordinator_workspace_id,
    (SELECT json_group_array(workspace_id ORDER BY linked_at, workspace_id)
     FROM delivery_project_workspaces
     WHERE project_id = delivery_projects.id) AS workspace_ids
  FROM delivery_projects`

function toDeliveryProject(row: DbDeliveryProject): DeliveryProject {
  return {
    id: row.id,
    name: row.name,
    createdAt: row.created_at,
    retiredAt: row.retired_at,
    coordinatorWorkspaceId: row.coordinator_workspace_id,
    workspaceIds: JSON.parse(row.workspace_ids) as string[]
  }
}

export function listDeliveryProjects(db: Database.Database): DeliveryProject[] {
  const rows = db.prepare(`${SELECT} ORDER BY created_at, id`).all() as DbDeliveryProject[]
  return rows.map(toDeliveryProject)
}

export function getDeliveryProject(db: Database.Database, id: string): DeliveryProject | null {
  const row = db.prepare(`${SELECT} WHERE id = ?`).get(id) as DbDeliveryProject | undefined
  return row === undefined ? null : toDeliveryProject(row)
}

export function getDeliveryProjectOrThrow(db: Database.Database, id: string): DeliveryProject {
  const project = getDeliveryProject(db, id)
  if (!project) throw new Error(`DELIVERY_PROJECT_NOT_FOUND: no Project with id ${id}`)
  return project
}

export function getActiveDeliveryProject(db: Database.Database, id: string): DeliveryProject {
  const project = getDeliveryProjectOrThrow(db, id)
  if (project.retiredAt !== null) throw new Error('This Project is retired. Reopen it to continue.')
  return project
}

export function setDeliveryProjectRetired(
  db: Database.Database,
  id: string,
  retired: boolean
): DeliveryProject {
  db.prepare(
    'UPDATE delivery_projects SET retired_at = CASE WHEN ? THEN COALESCE(retired_at, ?) ELSE NULL END WHERE id = ?'
  ).run(retired ? 1 : 0, Date.now(), id)
  return getDeliveryProjectOrThrow(db, id)
}

export function getDeliveryProjectByCoordinator(
  db: Database.Database,
  workspaceId: string
): DeliveryProject | null {
  const row = db.prepare(`${SELECT} WHERE coordinator_workspace_id = ?`).get(workspaceId) as
    DbDeliveryProject | undefined
  return row === undefined ? null : toDeliveryProject(row)
}

export function createDeliveryProject(
  db: Database.Database,
  input: { id?: string; name: string; coordinatorWorkspaceId?: string }
): DeliveryProject {
  const id = input.id ?? randomUUID()
  const name = input.name.trim()
  if (!name) throw new Error('Enter a Project name.')
  return db.transaction(() => {
    db.prepare('INSERT INTO delivery_projects (id, name, created_at) VALUES (?, ?, ?)').run(
      id,
      name,
      Date.now()
    )
    if (input.coordinatorWorkspaceId !== undefined) {
      return setDeliveryProjectCoordinator(db, id, input.coordinatorWorkspaceId)
    }
    return getDeliveryProjectOrThrow(db, id)
  })()
}

export function setDeliveryProjectCoordinator(
  db: Database.Database,
  projectId: string,
  workspaceId: string
): DeliveryProject {
  const project = getDeliveryProjectOrThrow(db, projectId)
  if (project.coordinatorWorkspaceId === workspaceId) return project
  if (project.coordinatorWorkspaceId !== null) throw new Error('This Project already has a Coordinator.')
  const workspace = getWorkspaceOrThrow(db, workspaceId)
  if (workspace.projectId !== `${DELIVERY_PROJECT_REPO_PREFIX}${projectId}`) {
    throw new Error('The Coordinator workspace does not belong to this Project.')
  }
  db.prepare(
    'UPDATE delivery_projects SET coordinator_workspace_id = ? WHERE id = ? AND coordinator_workspace_id IS NULL'
  ).run(workspaceId, projectId)
  const updated = getDeliveryProjectOrThrow(db, projectId)
  if (updated.coordinatorWorkspaceId !== workspaceId)
    throw new Error('This Project already has a Coordinator.')
  return updated
}

export function linkDeliveryWorkspace(
  db: Database.Database,
  projectId: string,
  workspaceId: string
): DeliveryProject {
  getActiveDeliveryProject(db, projectId)
  const workspace = getWorkspaceOrThrow(db, workspaceId)
  if (
    workspace.ownerId !== null ||
    workspace.runtime !== 'machine' ||
    workspace.projectId.startsWith(DELIVERY_PROJECT_REPO_PREFIX) ||
    getDeliveryProjectByCoordinator(db, workspaceId)
  ) {
    throw new Error('Projects can link local repository workspaces.')
  }
  db.prepare(
    `INSERT INTO delivery_project_workspaces (project_id, workspace_id, linked_at) VALUES (?, ?, ?)
     ON CONFLICT (project_id, workspace_id) DO NOTHING`
  ).run(projectId, workspaceId, Date.now())
  return getDeliveryProjectOrThrow(db, projectId)
}

export function unlinkDeliveryWorkspace(
  db: Database.Database,
  projectId: string,
  workspaceId: string
): DeliveryProject {
  getActiveDeliveryProject(db, projectId)
  db.prepare('DELETE FROM delivery_project_workspaces WHERE project_id = ? AND workspace_id = ?').run(
    projectId,
    workspaceId
  )
  return getDeliveryProjectOrThrow(db, projectId)
}
