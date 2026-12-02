import { getProjectOrThrow } from '../db/repos/projects'
import { getWorkspaceOrThrow, listWorkspaces, setWorkspaceArchived } from '../db/repos/workspaces'
import { readRepoSettings } from '../config/repo-settings'
import { createTerminal, terminalIdForCwd, writeTerminal } from '../pty'
import { runtimeFor } from '../runtime'
import { suspendWorkspaceSessions } from '../sessions/service'
import { createWorkspace, removeWorkspace, repositoryRoot, workspaceEnv } from '../workspace/bootstrap'
import type { WorkspacePlacement } from '../workspace/placement'
import { handle, type Caller, type IpcDeps } from './registry'

export function registerWorkspacesIpc(
  deps: IpcDeps,
  placement: WorkspacePlacement,
  authorize?: (caller: Caller | undefined, workspaceId: string) => void
): void {
  const cloudOnly = (): never => {
    throw new Error('This action requires a connected cloud workspace')
  }
  handle('workspaces:power', cloudOnly)
  handle('workspaces:start', cloudOnly)
  handle('workspaces:stop', cloudOnly)
  handle('ports:list', cloudOnly)
  handle('ports:forward', cloudOnly)
  handle('ports:unforward', cloudOnly)
  handle('workspaces:list', ({ projectId }) => listWorkspaces(deps.db, projectId))

  handle('workspaces:add', ({ projectId, name, baseRef, cloud, coordinatorSessions }) => {
    // A cloud request is answered by the runner; one that reaches here has no runner to go to.
    if (cloud) throw new Error('No cloud runner is configured for this Loom')
    return createWorkspace({
      db: deps.db,
      dataRoot: deps.dataRoot,
      projectId,
      name,
      baseRef,
      coordinatorSessions,
      ...placement
    })
  })

  handle('workspaces:remove', async ({ id }) => {
    const workspace = getWorkspaceOrThrow(deps.db, id)
    const project = getProjectOrThrow(deps.db, workspace.projectId)
    suspendWorkspaceSessions(deps.db, id)
    await removeWorkspace({ db: deps.db, repoPath: project.repoPath, workspace, dataRoot: deps.dataRoot })
  })

  handle('workspaces:setArchived', ({ id, archived }) => {
    getWorkspaceOrThrow(deps.db, id)
    if (archived) suspendWorkspaceSessions(deps.db, id)
    setWorkspaceArchived(deps.db, id, archived)
  })

  handle('workspaces:scripts', async ({ workspaceId }) => {
    const workspace = getWorkspaceOrThrow(deps.db, workspaceId)
    const project = getProjectOrThrow(deps.db, workspace.projectId)
    const settings = await readRepoSettings(repositoryRoot(project, workspace))
    return {
      runMode: settings.runMode,
      actions: settings.run.map((action) => ({
        id: action.id,
        icon: action.icon,
        isDefault: action.isDefault
      }))
    }
  })

  handle('workspaces:runAction', async ({ workspaceId, actionId }, caller) => {
    const workspace = getWorkspaceOrThrow(deps.db, workspaceId)
    const project = getProjectOrThrow(deps.db, workspace.projectId)
    const settings = await readRepoSettings(repositoryRoot(project, workspace))
    const action = settings.run.find((entry) => entry.id === actionId)
    if (action === undefined) throw new Error(`unknown run action ${actionId}`)
    const env = await workspaceEnv(deps.db, workspaceId)
    let terminalId = terminalIdForCwd(workspace.worktreePath)
    if (terminalId === null) {
      const runtime = runtimeFor(workspace, deps.dataRoot)
      await runtime.ensureRunning()
      authorize?.(caller, workspaceId)
      terminalId = createTerminal(workspace.worktreePath, env, runtime)
    }
    authorize?.(caller, workspaceId)
    writeTerminal(terminalId, `${action.command}\n`)
    return terminalId
  })
}
