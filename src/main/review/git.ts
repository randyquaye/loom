import { copyFile, lstat, mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { ReviewSnapshot } from '../../shared/review'
import { busyReason } from '../git/checkpoint'
import { git, gitRaw, gitRuntimeFor, gitWithEnv } from '../git/run'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/

function captureRef(captureId: string, side: 'base' | 'target'): string {
  if (!UUID.test(captureId)) throw new Error('Review capture ID must be a UUID')
  if (side !== 'base' && side !== 'target') throw new Error('Invalid review snapshot side')
  return `refs/loom-review/${captureId}/${side}`
}

async function assertLocalRoot(worktreePath: string): Promise<void> {
  if (gitRuntimeFor(worktreePath) !== null)
    throw new Error('Review snapshots support local machine workspaces only')
  const root = await git(worktreePath, ['rev-parse', '--show-toplevel'])
  const [actual, requested] = await Promise.all([realpath(root), realpath(worktreePath)])
  if (actual !== requested) throw new Error(`Git root ${root} is not workspace ${worktreePath}`)
}

async function assertCaptureIdle(worktreePath: string): Promise<void> {
  const busy = await busyReason(worktreePath)
  if (busy !== null) throw new Error(`Repository is busy (${busy}); review snapshot refused`)
  for (const name of ['index.lock', 'HEAD.lock', 'packed-refs.lock', 'BISECT_LOG', 'sequencer']) {
    const location = await git(worktreePath, ['rev-parse', '--git-path', name])
    const present = await lstat(path.resolve(worktreePath, location)).then(
      () => true,
      (error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return false
        throw error
      }
    )
    if (present) throw new Error(`Repository is busy (${name}); review snapshot refused`)
  }
}

/** Save a standalone commit without staging into the user's index or moving HEAD. */
export async function captureReviewSnapshot(
  worktreePath: string,
  captureId: string,
  side: 'base' | 'target'
): Promise<ReviewSnapshot> {
  const ref = captureRef(captureId, side)
  await assertLocalRoot(worktreePath)
  await assertCaptureIdle(worktreePath)
  const temporary = await mkdtemp(path.join(tmpdir(), 'loom-review-'))
  const env = { GIT_INDEX_FILE: path.join(temporary, 'index') }
  try {
    const indexPath = path.resolve(
      worktreePath,
      await git(worktreePath, ['rev-parse', '--git-path', 'index'])
    )
    const copied = await copyFile(indexPath, env.GIT_INDEX_FILE).then(
      () => true,
      (error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return false
        throw error
      }
    )
    const indexGit = (args: string[]) =>
      gitWithEnv(worktreePath, ['-c', 'core.splitIndex=false', ...args], env)
    if (copied) {
      // A relocated split index may resolve its shared base beside the temporary index.
      const shared = await git(worktreePath, ['rev-parse', '--shared-index-path'])
      if (shared)
        await copyFile(path.resolve(worktreePath, shared), path.join(temporary, path.basename(shared)))
      await indexGit(['update-index', '--no-split-index'])
    } else {
      await indexGit(['read-tree', '--empty'])
    }
    // A wildcard prefix avoids Git treating the excluded ignored directory as explicit input.
    // Exclude both the path itself and descendants before add can write their blobs.
    await indexGit([
      'add',
      '-A',
      '--',
      '.',
      ':(top,exclude,glob)[.]context',
      ':(top,exclude,glob)[.]context/**'
    ])
    // Explicitly remove even tracked context, independently of repository excludes.
    await indexGit(['rm', '-r', '--cached', '--ignore-unmatch', '--', '.context'])
    const tree = await indexGit(['write-tree'])
    const commit = await git(worktreePath, ['commit-tree', tree, '-m', `Review ${captureId} ${side}`])
    // Never replace a previously retained snapshot, including concurrent captures.
    await git(worktreePath, ['update-ref', ref, commit, '0'.repeat(commit.length)])
    return { commit, tree }
  } finally {
    await rm(temporary, { recursive: true, force: true })
  }
}

async function verifySnapshot(worktreePath: string, snapshot: ReviewSnapshot): Promise<void> {
  if (!OBJECT_ID.test(snapshot.commit) || !OBJECT_ID.test(snapshot.tree))
    throw new Error('Invalid review snapshot object ID')
  try {
    const type = await git(worktreePath, ['cat-file', '-t', snapshot.commit])
    if (type !== 'commit') throw new Error('Snapshot object is not a commit')
    const tree = await git(worktreePath, ['rev-parse', '--verify', `${snapshot.commit}^{tree}`])
    if (tree !== snapshot.tree) throw new Error('Snapshot tree does not match commit')
    await git(worktreePath, ['cat-file', '-e', `${snapshot.tree}^{tree}`])
  } catch (error) {
    throw new Error(`Review snapshot object unavailable or mismatching: ${String(error)}`)
  }
}

/** Only retained object identities participate; later working files cannot affect the result. */
export async function readReviewDiff(
  worktreePath: string,
  base: ReviewSnapshot,
  target: ReviewSnapshot
): Promise<string> {
  await assertLocalRoot(worktreePath)
  await verifySnapshot(worktreePath, base)
  await verifySnapshot(worktreePath, target)
  return gitRaw(worktreePath, ['diff', '--no-ext-diff', '--no-textconv', base.commit, target.commit, '--'])
}

export async function deleteReviewSnapshots(worktreePath: string, captureId: string): Promise<void> {
  const refs = [captureRef(captureId, 'base'), captureRef(captureId, 'target')]
  await assertLocalRoot(worktreePath)
  for (const ref of refs) await git(worktreePath, ['update-ref', '-d', ref])
}
