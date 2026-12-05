import { randomUUID } from 'node:crypto'
import { appendFile, lstat, mkdir, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type Database from 'better-sqlite3'
import { CONTEXT_DIR, WORKTREE_BRANCH_PREFIX } from '../../shared/brand'
import type {
  ProjectRow,
  WorkspaceCheckout,
  WorkspaceRow,
  WorkspaceRuntimeKind,
  WorkspaceState
} from '../../shared/ipc-contract'
import { MAX_WORKSPACES_PER_PROJECT } from '../../shared/limits'
import type { AgentModes } from '../../shared/models'
import { readRepoSettings } from '../config/repo-settings'
import { getProjectOrThrow } from '../db/repos/projects'
import {
  allocatePort,
  countWorkspaces,
  deleteWorkspace,
  getWorkspaceOrThrow,
  insertWorkspace,
  repoBranchTaken,
  setWorkspaceRuntime,
  setWorkspaceState
} from '../db/repos/workspaces'
import { addClone, cloneDefaultBranch, removeClone } from '../git/clone'
import { ensureContextIgnored } from '../git/exclude'
import { refreshBaseRef, resolveBaseRef } from '../git/baseref'
import { envOverlay } from '../env/vars'
import { git } from '../git/run'
import { allocateSlug, slugify } from '../git/slug'
import { destroyTerminalsForCwd } from '../pty'
import { discardRuntime, loginEnvironment, removeRuntimeStorage, runtimeFor } from '../runtime'
import { botWorkspaceProfileFolders } from '../subscriptions/profiles'
import {
  addWorktree,
  isValidBranchRef,
  recoverStaleWorktree,
  removeWorktree,
  worktreePathFor,
  workspaceBranch
} from '../git/worktree'
import { copyWorkspaceFiles, resolveIncludeGlobs } from './copyfiles'
import { assertValidWorkspaceName, WorkspaceNameError } from './name'
import { createReviewService } from '../review/service'

const SETUP_MAX_BYTES = 8 * 1024 * 1024

type StateSink = (push: {
  workspaceId: string
  state: WorkspaceState
  name?: string
  projectId?: string
}) => void

let stateSink: StateSink | null = null
let removalSink: ((workspaceId: string) => void) | null = null

export function setWorkspaceRemovalSink(fn: typeof removalSink): void {
  removalSink = fn
}

/** Wired by main once the window exists; bootstrap pushes state transitions through it. */
export function setWorkspaceStateSink(fn: StateSink): void {
  stateSink = fn
}

function pushState(workspaceId: string, state: WorkspaceState): void {
  stateSink?.({ workspaceId, state })
}

/** Pushes the live row (state plus display name) so model renames reach the sidebar live. */
export function announceWorkspace(db: Database.Database, workspaceId: string): void {
  const row = getWorkspaceOrThrow(db, workspaceId)
  stateSink?.({ workspaceId, state: row.state, name: row.name, projectId: row.projectId })
}

export class WorkspaceLimitError extends Error {
  readonly code = 'WORKSPACE_LIMIT'

  constructor(projectName: string, limit: number) {
    // The code rides in the message: Electron's IPC boundary keeps only the text.
    super(`WORKSPACE_LIMIT: "${projectName}" already has the maximum of ${limit} workspaces`)
    this.name = 'WorkspaceLimitError'
  }
}

export class WorkspaceNameTakenError extends Error {
  readonly code = 'WORKSPACE_NAME_TAKEN'

  constructor(projectName: string, name: string) {
    super(`WORKSPACE_NAME_TAKEN: "${projectName}" already has a workspace called "${name}"`)
    this.name = 'WorkspaceNameTakenError'
  }
}

export class WorkspaceNotReadyError extends Error {
  readonly code = 'WORKSPACE_NOT_READY'

  constructor(workspaceId: string, state: string) {
    super(
      `WORKSPACE_NOT_READY: workspace ${workspaceId} cannot run a turn (state: ${state}); remove it or wait for setup to finish, then send again`
    )
    this.name = 'WorkspaceNotReadyError'
  }
}

const SETTLE_TIMEOUT_MS = 180_000

/**
 * The db row is the source of truth for bootstrap progress, so waiting is a poll, not a
 * subscription. Sends gate on this: a prompt that reaches a half-built worktree spawns the
 * CLI in a directory that is not a checkout, which codex answers with its trusted-dir refusal.
 */
export async function waitForWorkspaceSettled(
  db: Database.Database,
  workspaceId: string,
  timeoutMs: number = SETTLE_TIMEOUT_MS
): Promise<WorkspaceRow> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const row = getWorkspaceOrThrow(db, workspaceId)
    if (row.state === 'ready' || row.state === 'error') return row
    if (Date.now() > deadline) throw new WorkspaceNotReadyError(workspaceId, row.state)
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
}

const CONTEXT_README = `# ${CONTEXT_DIR}

Notes, plans and reference material for this workspace. Loom creates this folder
for every workspace and excludes it through \`.git/info/exclude\`, so nothing in
here is committed or shared with the rest of the repository.
`

export interface CreateWorkspaceInput {
  db: Database.Database
  dataRoot: string
  projectId: string
  name: string
  /** A trusted invocation may reserve identity before asynchronous initialization. */
  id?: string
  /** Trusted authority check at insertion and before runtime/setup launch. */
  beforeInsert?: () => void
  /** Trusted files are prepared after checkout, before any repository runtime or setup code starts. */
  prepareWorkspace?: (workspace: WorkspaceRow) => Promise<void>
  baseRef?: string | null
  /** Trusted parent checkout for a pinned, local subagent snapshot. */
  sourcePath?: string
  checkout?: WorkspaceCheckout
  runtime?: WorkspaceRuntimeKind
  /** Who the workspace belongs to on a runner; this Mac has one user and leaves it out. */
  ownerId?: string | null
  /** The permission modes a runner stamps on the workspace; this Mac stamps none. */
  modes?: AgentModes | null
  coordinatorSessions?: boolean | undefined
}

export interface RemoveWorkspaceInput {
  db: Database.Database
  repoPath: string
  workspace: WorkspaceRow
  /** Needed to delete a clone: its folder is checked against this root before it is removed. */
  dataRoot?: string
}

export async function seedContextDir(worktreePath: string): Promise<void> {
  const dir = path.join(worktreePath, CONTEXT_DIR)
  const readme = path.join(dir, 'README.md')
  // A tracked symlink at either path would redirect these writes outside the
  // worktree, so refuse instead of following it.
  for (const target of [dir, readme]) {
    const existing = await lstat(target).catch(() => null)
    if (existing !== null && existing.isSymbolicLink()) {
      throw new Error(`refusing to seed .context through a symlink: ${target}`)
    }
  }
  await mkdir(dir, { recursive: true })
  await writeFile(readme, CONTEXT_README, 'utf8')
}

/**
 * Quick-start repos begin life unborn, and git cannot cut a worktree from an unborn
 * HEAD — which is exactly how every quickstart workspace ended in the error state.
 * Give such a repo one initial commit first; repos with history are untouched.
 */
export async function ensureInitialCommit(
  repoPath: string,
  log: (line: string) => Promise<void> = async () => {}
): Promise<void> {
  const hasHead = await git(repoPath, ['rev-parse', '--verify', 'HEAD'])
    .then(() => true)
    .catch(() => false)
  if (hasHead) return
  await log('repo has no commits yet; creating an initial commit')
  await git(repoPath, ['add', '-A'])
  await git(repoPath, [
    '-c',
    'user.name=Loom',
    '-c',
    'user.email=loom@localhost',
    'commit',
    '-q',
    '--allow-empty',
    '-m',
    'Loom quick start'
  ])
}

/**
 * Where a workspace's repository-level files and git folder are read from: the project
 * checkout for a worktree, the workspace itself for a clone, which has nothing outside it.
 */
export function repositoryRoot(
  project: Pick<ProjectRow, 'repoPath'>,
  workspace: Pick<WorkspaceRow, 'checkout' | 'worktreePath'>
): string {
  return workspace.checkout === 'clone' ? workspace.worktreePath : project.repoPath
}

export async function workspaceEnv(
  db: Database.Database,
  workspaceId: string
): Promise<Record<string, string>> {
  const workspace = getWorkspaceOrThrow(db, workspaceId)
  const project = getProjectOrThrow(db, workspace.projectId)
  const root = repositoryRoot(project, workspace)
  const defaultBranch =
    workspace.checkout === 'clone'
      ? ((await cloneDefaultBranch(root)) ?? 'main')
      : await git(root, ['symbolic-ref', '--short', 'HEAD']).catch(() => 'main')
  const owner =
    workspace.ownerId === null
      ? undefined
      : (db
          .prepare(
            `SELECT m.kind,json_extract(b.config,'$.name') AS name FROM org_members m
      LEFT JOIN bots b ON b.user_id=m.user_id WHERE m.user_id=?`
          )
          .get(workspace.ownerId) as { kind: string; name: string | null } | undefined)
  const bot = owner?.kind === 'bot'
  const botName = owner?.name ?? 'Loom bot'
  const botEmail = `bot-${workspace.ownerId}@loom.invalid`
  return {
    LOOM_WORKSPACE_NAME: workspace.name,
    LOOM_WORKSPACE_ID: workspace.id,
    LOOM_WORKSPACE_PATH: workspace.worktreePath,
    LOOM_ROOT_PATH: root,
    LOOM_DEFAULT_BRANCH: defaultBranch,
    LOOM_PORT: workspace.port === null ? '' : String(workspace.port),
    // A container is not the user's own machine, wherever its host happens to be.
    LOOM_IS_LOCAL: workspace.runtime === 'container' ? '0' : '1',
    // User variables last; LOOM_* names are reserved, so nothing above can be shadowed.
    ...(bot ? {} : await envOverlay(project.id, workspace.ownerId)),
    ...(await loginEnvironment(workspace)),
    ...(bot
      ? {
          GIT_AUTHOR_NAME: botName,
          GIT_AUTHOR_EMAIL: botEmail,
          GIT_COMMITTER_NAME: botName,
          GIT_COMMITTER_EMAIL: botEmail
        }
      : {})
  }
}

/**
 * Creates the row first (state `initializing`, port allocated) and returns it,
 * then initializes in the background: worktree, context seed, files-to-copy,
 * setup script. A slow setup never blocks the UI; failures land in state
 * `error` with the init/setup logs on disk.
 */
export async function createWorkspace({
  db,
  dataRoot,
  projectId,
  name,
  id,
  beforeInsert,
  prepareWorkspace,
  baseRef = null,
  sourcePath,
  checkout = 'worktree',
  runtime = 'machine',
  ownerId = null,
  modes = null,
  coordinatorSessions = false
}: CreateWorkspaceInput): Promise<WorkspaceRow> {
  const project = getProjectOrThrow(db, projectId)
  assertValidWorkspaceName(name)
  if (runtime === 'container' && checkout !== 'clone') {
    throw new Error(
      'a container workspace needs a clone checkout: a worktree keeps its git data outside the folder'
    )
  }
  const slug = allocateSlug(slugify(name), (candidate) =>
    repoBranchTaken(db, project.repoPath, workspaceBranch(candidate))
  )
  const branch = workspaceBranch(slug)
  // check-ref-format reads no repository; a clone's source may be a URL, so any directory serves.
  if (!(await isValidBranchRef(checkout === 'clone' ? dataRoot : project.repoPath, branch))) {
    throw new WorkspaceNameError(`"${name}" cannot be used as the git ref ${branch}`)
  }
  const workspace: WorkspaceRow = {
    id: id ?? randomUUID(),
    projectId,
    name,
    branch,
    worktreePath: worktreePathFor(dataRoot, slugify(project.name), slug),
    createdAt: Date.now(),
    archived: false,
    state: 'initializing',
    port: allocatePort(db),
    initializationFilesCopied: null,
    setupLogPath: null,
    checkout,
    runtime,
    ownerId,
    coordinatorSessions
  }
  try {
    // Count and insert atomically so two concurrent creates cannot both pass
    // the per-project cap.
    db.transaction(() => {
      beforeInsert?.()
      if (countWorkspaces(db, projectId, ownerId) >= MAX_WORKSPACES_PER_PROJECT) {
        throw new WorkspaceLimitError(project.name, MAX_WORKSPACES_PER_PROJECT)
      }
      insertWorkspace(db, workspace, modes)
    })()
  } catch (err) {
    if (isUniqueViolation(err)) throw new WorkspaceNameTakenError(project.name, name)
    throw err
  }
  void initializeWorkspace({
    db,
    dataRoot,
    projectSlug: slugify(project.name),
    repoPath: project.repoPath,
    remoteUrl: project.remoteUrl,
    workspace,
    baseRef,
    ...(sourcePath === undefined ? {} : { sourcePath }),
    ...(beforeInsert === undefined ? {} : { beforeInsert }),
    ...(prepareWorkspace === undefined ? {} : { prepareWorkspace })
  })
  return workspace
}

interface InitializeInput {
  db: Database.Database
  dataRoot: string
  projectSlug: string
  repoPath: string
  remoteUrl: string | null
  workspace: WorkspaceRow
  baseRef: string | null
  sourcePath?: string
  beforeInsert?: () => void
  prepareWorkspace?: (workspace: WorkspaceRow) => Promise<void>
}

/** Cuts the worktree from the project repository, which may first need a commit and a fetch. */
async function checkOutWorktree(input: InitializeInput, log: (line: string) => Promise<void>): Promise<void> {
  const { repoPath, workspace } = input
  const slug = workspace.branch.slice(WORKTREE_BRANCH_PREFIX.length)
  await ensureInitialCommit(repoPath, log)
  // Refresh the selected branch, or origin's default branch when none was selected.
  let baseRef = input.sourcePath === undefined ? await refreshBaseRef(repoPath, input.baseRef) : input.baseRef
  if (baseRef !== null) {
    await log(`resolve base ref ${baseRef}`)
    baseRef =
      input.sourcePath === undefined
        ? await resolveBaseRef(repoPath, baseRef)
        : await git(repoPath, ['rev-parse', '--verify', `${baseRef}^{commit}`])
    await log(`base ref -> ${baseRef}`)
  }
  // A bootstrap that died mid-add leaves a branch and a husk dir behind; both make
  // `git worktree add` fatal on the next attempt, so clear them before trying again.
  await recoverStaleWorktree(repoPath, workspace.branch, workspace.worktreePath, log)
  await log(`worktree add ${workspace.branch} -> ${workspace.worktreePath}`)
  await addWorktree(repoPath, input.dataRoot, input.projectSlug, slug, baseRef)
}

type RemoteAccess = (ownerId: string | null) => Promise<Record<string, string>>

/** With nothing wired, git reaches remotes as the machine it runs on does. */
const AS_THIS_MACHINE: RemoteAccess = async () => ({})
let remoteAccess = AS_THIS_MACHINE

/**
 * Wired by a runner that keeps its users' GitHub logins: what git needs in its environment
 * to reach a remote as a workspace's owner. Null puts the machine's own access back.
 */
export function setRemoteAccess(next: RemoteAccess | null): void {
  remoteAccess = next ?? AS_THIS_MACHINE
}

async function checkOutClone(input: InitializeInput, log: (line: string) => Promise<void>): Promise<void> {
  const { repoPath, workspace } = input
  await log(`clone ${repoPath} -> ${workspace.worktreePath} on ${workspace.branch}`)
  await addClone({
    source: input.sourcePath ?? repoPath,
    target: workspace.worktreePath,
    branch: workspace.branch,
    baseRef: input.baseRef,
    originUrl: input.remoteUrl,
    remoteEnv: await remoteAccess(workspace.ownerId),
    refresh: input.sourcePath === undefined
  })
}

async function initializeWorkspace(input: InitializeInput): Promise<void> {
  const { db, repoPath, workspace } = input
  // Under the data root, not /tmp: macOS clears temp on reboot, and a log that vanishes
  // leaves the next failure undiagnosable ("setup log: unavailable").
  const logDir = path.join(input.dataRoot, 'logs', workspace.id)
  await mkdir(logDir, { recursive: true })
  const initLog = path.join(logDir, 'init.log')
  setWorkspaceRuntime(db, workspace.id, { initLog })
  const log = async (line: string) => {
    await appendFile(initLog, `${new Date().toISOString()} ${line}\n`).catch(() => {})
  }
  try {
    const isClone = workspace.checkout === 'clone'
    await (isClone ? checkOutClone(input, log) : checkOutWorktree(input, log))
    input.beforeInsert?.()
    const root = repositoryRoot({ repoPath }, workspace)
    await seedContextDir(workspace.worktreePath)
    await ensureContextIgnored(root)
    input.beforeInsert?.()
    await input.prepareWorkspace?.(workspace)
    input.beforeInsert?.()
    const settings = await readRepoSettings(root)
    // Gitignored seeds such as .env come from the project checkout, which a clone does not have.
    const copied = isClone
      ? 0
      : await copyWorkspaceFiles(
          repoPath,
          workspace.worktreePath,
          await resolveIncludeGlobs(repoPath, settings)
        )
    setWorkspaceRuntime(db, workspace.id, { copied })
    const wanted = isClone ? (await resolveIncludeGlobs(root, settings)).length : 0
    await log(
      wanted > 0
        ? `files to copy: skipped ${wanted} pattern(s). There is no project folder here to copy from; ` +
            'use environment values or the setup script instead'
        : `copied ${copied} file(s)`
    )
    input.beforeInsert?.()
    setWorkspaceState(db, workspace.id, 'setting_up')
    pushState(workspace.id, 'setting_up')
    const runtime = runtimeFor(workspace, input.dataRoot)
    input.beforeInsert?.()
    await runtime.ensureRunning()
    input.beforeInsert?.()
    if (settings.setup !== null) {
      const setupLog = path.join(logDir, 'setup.log')
      setWorkspaceRuntime(db, workspace.id, { setupLog })
      const env = await workspaceEnv(db, workspace.id)
      await log(`setup: ${settings.setup}`)
      try {
        input.beforeInsert?.()
        const { stdout, stderr } = await runtime.exec('zsh', ['-lc', settings.setup], {
          cwd: workspace.worktreePath,
          env,
          maxBuffer: SETUP_MAX_BYTES
        })
        await writeFile(setupLog, `${stdout}${stderr}`, 'utf8').catch(() => {})
      } catch (err) {
        const detail = err as { stdout?: string; stderr?: string }
        await writeFile(setupLog, `${detail.stdout ?? ''}${detail.stderr ?? ''}`, 'utf8').catch(() => {})
        throw new Error(`setup script failed: ${detail.stderr ?? String(err)}`)
      }
    }
    setWorkspaceState(db, workspace.id, 'ready')
    pushState(workspace.id, 'ready')
    await log('ready')
  } catch (err) {
    await log(`error: ${String(err)}`)
    setWorkspaceState(db, workspace.id, 'error')
    pushState(workspace.id, 'error')
    // A failure before the setup step has no setup log of its own; point the UI at the
    // init log instead of leaving the banner saying "unavailable".
    if (getWorkspaceOrThrow(db, workspace.id).setupLogPath === null) {
      setWorkspaceRuntime(db, workspace.id, { setupLog: initLog })
    }
  }
}

export async function removeWorkspace({
  db,
  repoPath,
  workspace,
  dataRoot
}: RemoveWorkspaceInput): Promise<void> {
  const releaseReview = await createReviewService(db).prepareWorkspaceRemoval(workspace.id)
  try {
    removalSink?.(workspace.id)
    destroyTerminalsForCwd(workspace.worktreePath)
    const profileFolders = botWorkspaceProfileFolders(db, workspace, dataRoot)
    // The container goes first: its processes still hold files in the folder being deleted.
    await discardRuntime(workspace)
    if (workspace.checkout === 'clone') await removeClone(workspace.worktreePath, dataRoot)
    else await removeWorktree(repoPath, workspace.worktreePath, workspace.branch)
    await removeRuntimeStorage(workspace, dataRoot)
    for (const folder of profileFolders) await rm(folder, { recursive: true, force: true })
    deleteWorkspace(db, workspace.id)
  } finally {
    releaseReview()
  }
}

function isUniqueViolation(err: unknown): boolean {
  return err instanceof Error && err.message.includes('UNIQUE constraint failed')
}
