import path from 'node:path'
import type { Stats } from 'node:fs'
import { lstat, readFile, realpath, rm } from 'node:fs/promises'
import { WORKSPACES_DIR, WORKTREE_BRANCH_PREFIX } from '../../shared/brand'
import { git } from './run'

export interface WorktreeEntry {
  path: string
  head: string
  branch: string | null
  bare: boolean
}

export interface AddedWorktree {
  path: string
  branch: string
}

export class WorktreePathEscapeError extends Error {
  readonly code = 'WORKTREE_PATH_ESCAPE'

  constructor(root: string, target: string) {
    super(`WORKTREE_PATH_ESCAPE: ${target} is outside ${root}`)
    this.name = 'WorktreePathEscapeError'
  }
}

export function workspaceBranch(slug: string): string {
  return `${WORKTREE_BRANCH_PREFIX}${slug}`
}

export function workspacesRootFor(dataRoot: string, projectSlug: string): string {
  return path.resolve(dataRoot, WORKSPACES_DIR, projectSlug)
}

/** Worktrees are only ever created strictly inside `<dataRoot>/workspaces/<projectSlug>/`. */
export function assertInsideWorkspacesRoot(dataRoot: string, projectSlug: string, target: string): string {
  const root = workspacesRootFor(dataRoot, projectSlug)
  const resolved = path.resolve(target)
  if (!resolved.startsWith(`${root}${path.sep}`)) throw new WorktreePathEscapeError(root, resolved)
  return resolved
}

export function worktreePathFor(dataRoot: string, projectSlug: string, slug: string): string {
  const root = workspacesRootFor(dataRoot, projectSlug)
  return assertInsideWorkspacesRoot(dataRoot, projectSlug, path.resolve(root, slug))
}

export async function addWorktree(
  repoPath: string,
  dataRoot: string,
  projectSlug: string,
  slug: string,
  baseRef: string | null = null
): Promise<AddedWorktree> {
  // Resolved and containment-checked before git creates anything on disk.
  const target = worktreePathFor(dataRoot, projectSlug, slug)
  const branch = workspaceBranch(slug)
  // baseRef lets a workspace start from an existing branch or PR head; the new
  // loom branch is created from it rather than from HEAD.
  const args =
    baseRef === null
      ? ['worktree', 'add', '-b', branch, '--', target]
      : ['worktree', 'add', '-b', branch, '--', target, baseRef]
  await git(repoPath, args)
  return { path: target, branch }
}

export async function removeWorktree(repoPath: string, worktreePath: string, branch: string): Promise<void> {
  // The worktree must go first: git refuses to delete a branch that is checked out.
  if (await isRegisteredWorktree(repoPath, worktreePath)) {
    try {
      await git(repoPath, ['worktree', 'remove', '--force', '--', worktreePath])
    } catch (err) {
      // Git can unregister a worktree even when deleting its files fails.
      if (await isRegisteredWorktree(repoPath, worktreePath)) throw err
      await removeOrphanDir(repoPath, worktreePath)
    }
  } else {
    await removeOrphanDir(repoPath, worktreePath)
  }
  const hasBranch = await git(repoPath, ['rev-parse', '--verify', `refs/heads/${branch}`])
    .then(() => true)
    .catch(() => false)
  if (hasBranch) await git(repoPath, ['branch', '-D', '--', branch])
}

const WORKTREE_LINE_PREFIX = 'worktree '.length

async function isRegisteredWorktree(repoPath: string, worktreePath: string): Promise<boolean> {
  const out = await git(repoPath, ['worktree', 'list', '--porcelain'])
  const real = await realpath(worktreePath).catch(() => worktreePath)
  return out.split('\n').some((line) => {
    if (!line.startsWith('worktree ')) return false
    const listed = line.slice(WORKTREE_LINE_PREFIX)
    return listed === worktreePath || listed === real
  })
}

/**
 * A bootstrap that died between inserting the row and a successful `git worktree add`
 * leaves footprints: a branch with no registered worktree, and a target dir git never
 * populated. Either makes the next attempt fatal ("a branch named ... already exists",
 * "already exists"), so clear both before adding. A dir that grew a .git of its own is
 * left alone: that is a repository we do not understand, not litter.
 */
export async function recoverStaleWorktree(
  repoPath: string,
  branch: string,
  worktreePath: string,
  log: (line: string) => Promise<void> = async () => {}
): Promise<void> {
  if (await isRegisteredWorktree(repoPath, worktreePath)) return
  const hasBranch = await git(repoPath, ['rev-parse', '--verify', `refs/heads/${branch}`])
    .then(() => true)
    .catch(() => false)
  if (hasBranch) {
    await log(`stale branch ${branch} has no registered worktree; deleting it`)
    await git(repoPath, ['branch', '-D', '--', branch])
  }
  const info = await lstat(worktreePath).catch(() => null)
  if (info === null || !info.isDirectory()) return
  const gitEntry = await lstat(path.join(worktreePath, '.git')).catch(() => null)
  if (gitEntry !== null) return
  await log(`leftover dir ${worktreePath} is not a checkout; removing it`)
  await rm(worktreePath, { recursive: true, force: true })
}

/** Only an absent path is safe to treat as already deleted; other errors must reach the caller. */
async function lstatIfExists(target: string): Promise<Stats | null> {
  return lstat(target).catch((err: NodeJS.ErrnoException) => {
    if (err.code === 'ENOENT') return null
    throw err
  })
}

/** A stale linked-worktree pointer must name missing metadata in this repository. */
async function isStaleWorktreePointer(repoPath: string, worktreePath: string): Promise<boolean> {
  const contents = await readFile(path.join(worktreePath, '.git'), 'utf8')
  const match = /^gitdir: ([^\r\n]+)\r?\n?$/.exec(contents)
  if (!match?.[1]) return false
  const gitDir = path.resolve(worktreePath, match[1])
  const commonDir = await git(repoPath, ['rev-parse', '--path-format=absolute', '--git-common-dir'])
  if (path.dirname(gitDir) !== path.join(commonDir, 'worktrees')) return false
  return (await lstatIfExists(gitDir)) === null
}

/** Deletes checkout leftovers, while refusing standalone or unrelated repositories. */
async function removeOrphanDir(repoPath: string, worktreePath: string): Promise<void> {
  const info = await lstatIfExists(worktreePath)
  if (info === null) return
  if (!info.isDirectory()) throw new Error(`refusing to delete non-directory worktree: ${worktreePath}`)
  const gitEntry = await lstatIfExists(path.join(worktreePath, '.git'))
  if (gitEntry !== null && !(gitEntry.isFile() && (await isStaleWorktreePointer(repoPath, worktreePath)))) {
    throw new Error(`refusing to delete unregistered worktree dir that contains .git: ${worktreePath}`)
  }
  await rm(worktreePath, { recursive: true, force: true })
}

export async function listWorktrees(repoPath: string): Promise<WorktreeEntry[]> {
  return parseWorktreeList(await git(repoPath, ['worktree', 'list', '--porcelain']))
}

/** git is the authority on ref syntax; exit status 1 means the name is unusable. */
export async function isValidBranchRef(repoPath: string, branch: string): Promise<boolean> {
  try {
    await git(repoPath, ['check-ref-format', `refs/heads/${branch}`])
    return true
  } catch {
    return false
  }
}

export function parseWorktreeList(porcelain: string): WorktreeEntry[] {
  return porcelain
    .split('\n\n')
    .filter((block) => block.trim() !== '')
    .map(parseWorktreeBlock)
}

function parseWorktreeBlock(block: string): WorktreeEntry {
  let entryPath = ''
  let head = ''
  let branch: string | null = null
  let bare = false
  for (const line of block.split('\n')) {
    const space = line.indexOf(' ')
    const key = space === -1 ? line : line.slice(0, space)
    const value = space === -1 ? '' : line.slice(space + 1)
    switch (key) {
      case 'worktree':
        entryPath = value
        break
      case 'HEAD':
        head = value
        break
      case 'branch':
        branch = value.replace(/^refs\/heads\//, '')
        break
      case 'bare':
        bare = true
        break
      default:
        break
    }
  }
  return { path: entryPath, head, branch, bare }
}
