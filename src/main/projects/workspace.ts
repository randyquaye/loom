import { randomUUID } from 'node:crypto'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type Database from 'better-sqlite3'
import { DELIVERY_PROJECT_REPO_PREFIX, type DeliveryProject } from '../../shared/delivery-projects'
import { insertProject } from '../db/repos/projects'
import { insertWorkspace } from '../db/repos/workspaces'
import { readFileJailed } from '../fs/read'
import { createDeliveryProject } from './store'

/** The existing session store needs a workspace row. A Project has no Git checkout. */
export async function createProjectWorkspace(
  db: Database.Database,
  dataRoot: string,
  name: string
): Promise<DeliveryProject> {
  const id = randomUUID()
  const workspaceId = randomUUID()
  const repositoryId = `${DELIVERY_PROJECT_REPO_PREFIX}${id}`
  const projectsRoot = path.join(dataRoot, 'delivery-projects')
  const workspacePath = path.join(projectsRoot, id)
  const contextPath = path.join(workspacePath, '.context')
  await mkdir(projectsRoot, { recursive: true })
  await mkdir(workspacePath)
  try {
    await mkdir(contextPath)
    await writeFile(path.join(contextPath, 'brief.md'), `# ${name.trim()}\n`, 'utf8')
    return db.transaction(() => {
      const createdAt = Date.now()
      insertProject(db, {
        id: repositoryId,
        name: name.trim(),
        repoPath: workspacePath,
        remoteUrl: null,
        createdAt,
        customPromptGeneral: null,
        customPromptCodeReview: null,
        customPromptFixErrors: null
      })
      insertWorkspace(db, {
        id: workspaceId,
        projectId: repositoryId,
        name: 'Coordinator',
        branch: '',
        worktreePath: workspacePath,
        createdAt,
        archived: false,
        state: 'ready',
        port: null,
        initializationFilesCopied: null,
        setupLogPath: null,
        checkout: 'worktree',
        runtime: 'machine',
        ownerId: null
      })
      return createDeliveryProject(db, { id, name, coordinatorWorkspaceId: workspaceId })
    })()
  } catch (error) {
    await rm(workspacePath, { recursive: true, force: true }).catch(() => {})
    throw error
  }
}

export async function projectContextForPrompt(workspacePath: string): Promise<string> {
  const files = await Promise.all(
    ['brief.md', 'decisions.md', 'handoff.md'].map(async (name) => {
      const relativePath = `.context/${name}`
      const file = await readFileJailed(workspacePath, relativePath).catch(() => null)
      if (!file?.text.trim()) return ''
      return `## ${relativePath}\n${file.text.slice(0, 4_000)}`
    })
  )
  const context = files.filter(Boolean).join('\n\n')
  return context === '' ? '' : `Project files at session start\n\n${context}\n\n---\n\n`
}

export const PROJECT_COORDINATOR_INSTRUCTIONS = `## Project Coordinator

Coordinate one Loom Project. Your workspace contains .context/ for its brief, decisions and handoff. Read those files if present when you start. Run loom project list to recover linked workspaces, ticket state and results. User directions and repository rules continue to govern work.

Record the agreed outcome and current milestone in .context/brief.md. Keep durable decisions and their reasons in .context/decisions.md. Keep a short .context/handoff.md with blockers and next actions. Save these when the plan changes and before ending a turn.

When the user asks you to start a new local repository, run loom project create-repository --name NAME --workspace NAME. This creates the repository and links its first workspace to this Project. Use the returned repository ID with loom project create-workspace for extra checkouts. Check loom project list for workspace readiness before starting a ticket. Retry an uncertain setup with the same ID and arguments.

Run loom project plan to save upcoming work in Backlog, or use --state todo for ready work. Run loom project start --ticket ID when a saved ticket can run. Run loom project dispatch for immediate work. Give each ticket a linked workspace, objective, relevant inputs, expected output, exclusions and acceptance criteria. Use the predecessor ticket ID when the task depends on an accepted result. Retry uncertain dispatch with the same ID and unchanged content. Reuse a workspace when its revision and current edits fit. Run loom project create-workspace when work requires a different base or separate checkout in a linked repository. Use lowercase letters, digits and dashes in workspace names. Run loom project --help for syntax.

Treat worker output as evidence to check against the ticket criteria. Run loom project accept with the actual evidence after checking the result. Record specific defects for revisions and ask the user to resolve decisions that block progress. Preserve scope and existing authorization limits. Work happens in worker sessions. End your turn when progress depends on a worker result or user direction.`
