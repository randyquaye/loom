import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'
import { captureReviewSnapshot, deleteReviewSnapshots, readReviewDiff } from '../src/main/review/git'
import { restoreCheckpoint, saveCheckpoint } from '../src/main/git/checkpoint'
import { ensureContextIgnored } from '../src/main/git/exclude'
import { setGitRuntimeResolver } from '../src/main/git/run'

const exec = promisify(execFile)
const roots: string[] = []
const git = async (root: string, ...args: string[]) =>
  (await exec('git', ['-C', root, ...args])).stdout.trim()
async function repo(trackContext = true): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), 'loom-review-test-'))
  roots.push(root)
  await git(root, 'init', '-q')
  await git(root, 'config', 'user.email', 'test@example.com')
  await git(root, 'config', 'user.name', 'Test')
  await git(root, 'config', 'commit.gpgsign', 'false')
  await mkdir(path.join(root, '.context'))
  await writeFile(path.join(root, '.context', 'tracked'), 'private\n')
  await writeFile(path.join(root, '.gitignore'), 'ignored\n')
  await writeFile(path.join(root, 'file'), 'original\n')
  await git(root, 'add', ...(trackContext ? ['.'] : ['file', '.gitignore']))
  await git(root, 'commit', '-qm', 'initial')
  return root
}
afterEach(async () => {
  setGitRuntimeResolver(null)
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

describe('review Git boundary', () => {
  it('preserves HEAD, partial staging and working files while capturing worktree content', async () => {
    const root = await repo()
    const id = randomUUID()
    const base = await captureReviewSnapshot(root, id, 'base')
    await writeFile(path.join(root, 'file'), 'staged\n')
    await git(root, 'add', 'file')
    await writeFile(path.join(root, 'file'), 'unstaged\n')
    await writeFile(path.join(root, 'untracked'), 'new\n')
    await writeFile(path.join(root, 'ignored'), 'secret\n')
    await writeFile(path.join(root, '.context', 'untracked'), 'private\n')
    const head = await git(root, 'rev-parse', 'HEAD')
    const index = await readFile(path.join(root, '.git', 'index'))
    const status = await git(root, 'status', '--porcelain')
    const target = await captureReviewSnapshot(root, id, 'target')
    expect(await git(root, 'rev-parse', 'HEAD')).toBe(head)
    expect(await readFile(path.join(root, '.git', 'index'))).toEqual(index)
    expect(await git(root, 'show', ':file')).toBe('staged')
    expect(await git(root, 'status', '--porcelain')).toBe(status)
    expect(await readFile(path.join(root, 'file'), 'utf8')).toBe('unstaged\n')
    expect(await git(root, 'ls-tree', '-r', '--name-only', target.commit)).toBe('.gitignore\nfile\nuntracked')
    expect(await git(root, 'rev-list', '--parents', '-n', '1', target.commit)).toBe(target.commit)
    const diff = await readReviewDiff(root, base, target)
    expect(diff).toContain('+unstaged')
    expect(diff).toContain('+new')
    await writeFile(path.join(root, 'file'), 'later\n')
    await rm(path.join(root, 'untracked'))
    expect(await readReviewDiff(root, base, target)).toBe(diff)
  })

  it.each([false, true])(
    'excludes untracked context before object creation with ignore %s',
    async (ignored) => {
      const root = await repo(false)
      if (ignored) await ensureContextIgnored(root)
      const directory = await mkdtemp(path.join(tmpdir(), 'loom-review-worktree-'))
      roots.push(directory)
      const worktree = path.join(directory, 'checkout')
      await git(root, 'worktree', 'add', '--detach', worktree)
      await mkdir(path.join(worktree, '.context'))
      const context = path.join(worktree, '.context', 'private')
      await writeFile(context, `private ${randomUUID()}\n`)
      const blob = await git(worktree, 'hash-object', '--no-filters', context)
      await expect(git(worktree, 'cat-file', '-e', blob)).rejects.toThrow()
      const snapshot = await captureReviewSnapshot(worktree, randomUUID(), 'base')
      expect(await git(worktree, 'ls-tree', '-r', '--name-only', snapshot.commit)).toBe('.gitignore\nfile')
      await expect(git(worktree, 'cat-file', '-e', blob)).rejects.toThrow()
      expect(await readFile(context, 'utf8')).toContain('private ')
    }
  )

  it('deletes only its capture refs and leaves ordinary undo usable', async () => {
    const root = await repo()
    const checkpoint = await saveCheckpoint(root, 'ordinary undo')
    const id = randomUUID()
    const other = randomUUID()
    await captureReviewSnapshot(root, id, 'base')
    await captureReviewSnapshot(root, id, 'target')
    const retained = await captureReviewSnapshot(root, other, 'base')
    await deleteReviewSnapshots(root, id)
    expect(await git(root, 'for-each-ref', '--format=%(refname)', `refs/loom-review/${id}/`)).toBe('')
    expect(await git(root, 'rev-parse', `refs/loom-review/${other}/base`)).toBe(retained.commit)
    await writeFile(path.join(root, 'file'), 'later\n')
    await restoreCheckpoint(root, checkpoint)
    expect(await readFile(path.join(root, 'file'), 'utf8')).toBe('original\n')
  })

  it('rejects wrong roots, busy operations, unsupported runtimes and invalid ref components', async () => {
    const root = await repo()
    const id = randomUUID()
    await expect(captureReviewSnapshot(path.join(root, '.context'), id, 'base')).rejects.toThrow(
      /root|workspace/i
    )
    await writeFile(path.join(root, '.git', 'MERGE_HEAD'), 'busy\n')
    await expect(captureReviewSnapshot(root, id, 'base')).rejects.toThrow(/busy|merge/i)
    await rm(path.join(root, '.git', 'MERGE_HEAD'))
    await writeFile(path.join(root, '.git', 'index.lock'), '')
    await expect(captureReviewSnapshot(root, id, 'base')).rejects.toThrow(/busy|lock/i)
    await rm(path.join(root, '.git', 'index.lock'))
    await expect(captureReviewSnapshot(root, '../escape', 'base')).rejects.toThrow(/UUID|capture/i)
    await expect(captureReviewSnapshot(root, id, 'bad' as 'base')).rejects.toThrow(/side/i)
    await expect(deleteReviewSnapshots(root, '../escape')).rejects.toThrow(/UUID|capture/i)
    setGitRuntimeResolver(() => ({
      exec: async () => {
        throw new Error('must not execute')
      }
    }))
    await expect(captureReviewSnapshot(root, id, 'base')).rejects.toThrow(/local/i)
  })

  it('keeps already tracked files even when later ignored', async () => {
    const root = await repo()
    await writeFile(path.join(root, '.gitignore'), 'ignored\nfile\n')
    await writeFile(path.join(root, 'file'), 'tracked change\n')
    const snapshot = await captureReviewSnapshot(root, randomUUID(), 'base')
    expect(await git(root, 'show', `${snapshot.commit}:file`)).toBe('tracked change')
  })

  it.each([false, true])('captures force-staged ignored files with split index %s', async (split) => {
    const root = await repo()
    await writeFile(path.join(root, '.gitignore'), 'ignored*\n')
    await writeFile(path.join(root, 'ignored-source'), 'staged bytes\n')
    await git(root, 'add', '-f', 'ignored-source')
    if (split) await git(root, 'update-index', '--split-index')
    await writeFile(path.join(root, 'ignored-source'), 'working bytes\n')
    await writeFile(path.join(root, 'ignored-other'), 'unrelated secret\n')
    const index = await readFile(path.join(root, '.git', 'index'))
    const shared = await git(root, 'rev-parse', '--shared-index-path')
    const sharedBytes = shared ? await readFile(path.resolve(root, shared)) : null
    const snapshot = await captureReviewSnapshot(root, randomUUID(), 'base')
    expect(await git(root, 'show', `${snapshot.commit}:ignored-source`)).toBe('working bytes')
    expect(await git(root, 'ls-tree', '-r', '--name-only', snapshot.commit)).toBe(
      '.gitignore\nfile\nignored-source'
    )
    expect(await readFile(path.join(root, '.git', 'index'))).toEqual(index)
    expect(await git(root, 'show', ':ignored-source')).toBe('staged bytes')
    expect(await readFile(path.join(root, 'ignored-source'), 'utf8')).toBe('working bytes\n')
    if (shared) expect(await readFile(path.resolve(root, shared))).toEqual(sharedBytes)
  })

  it('reads saved diffs and deletes scoped refs during live index or merge activity', async () => {
    const root = await repo()
    const id = randomUUID()
    const base = await captureReviewSnapshot(root, id, 'base')
    await writeFile(path.join(root, 'file'), 'saved change\n')
    const target = await captureReviewSnapshot(root, id, 'target')
    const diff = await readReviewDiff(root, base, target)
    for (const marker of ['index.lock', 'MERGE_HEAD']) {
      const location = path.join(root, '.git', marker)
      await writeFile(location, 'busy\n')
      expect(await readReviewDiff(root, base, target)).toBe(diff)
      await expect(captureReviewSnapshot(root, randomUUID(), 'base')).rejects.toThrow(/busy/i)
      await deleteReviewSnapshots(root, id)
      await deleteReviewSnapshots(root, id)
      await rm(location)
    }
    await expect(readReviewDiff(path.join(root, '.context'), base, target)).rejects.toThrow(/root|workspace/i)
    setGitRuntimeResolver(() => ({
      exec: async () => {
        throw new Error('must not execute')
      }
    }))
    await expect(readReviewDiff(root, base, target)).rejects.toThrow(/local/i)
  })

  it('captures an unborn repository with no index without creating its real index', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'loom-review-test-'))
    roots.push(root)
    await git(root, 'init', '-q')
    await git(root, 'config', 'user.email', 'test@example.com')
    await git(root, 'config', 'user.name', 'Test')
    await git(root, 'config', 'commit.gpgsign', 'false')
    await writeFile(path.join(root, 'new'), 'unborn content\n')
    const snapshot = await captureReviewSnapshot(root, randomUUID(), 'base')
    expect(await git(root, 'show', `${snapshot.commit}:new`)).toBe('unborn content')
    await expect(readFile(path.join(root, '.git', 'index'))).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(git(root, 'rev-parse', '--verify', 'HEAD')).rejects.toThrow()
  })

  it('retains existing snapshots when repeated and disables external diff conversion', async () => {
    const root = await repo()
    const id = randomUUID()
    await writeFile(path.join(root, '.gitattributes'), 'file diff=review\n')
    await git(root, 'config', 'diff.external', 'false')
    await git(root, 'config', 'diff.review.textconv', 'false')
    const base = await captureReviewSnapshot(root, id, 'base')
    await writeFile(path.join(root, 'file'), 'changed\n')
    await expect(captureReviewSnapshot(root, id, 'base')).rejects.toThrow()
    expect(await git(root, 'rev-parse', `refs/loom-review/${id}/base`)).toBe(base.commit)
    const target = await captureReviewSnapshot(root, id, 'target')
    expect(await readReviewDiff(root, base, target)).toContain('+changed')
  })

  it('rejects missing, malformed, non-commit and mismatching snapshot objects', async () => {
    const root = await repo()
    const snapshot = await captureReviewSnapshot(root, randomUUID(), 'base')
    for (const bad of [
      { ...snapshot, commit: '0'.repeat(40) },
      { ...snapshot, commit: 'HEAD' },
      { ...snapshot, commit: snapshot.tree },
      { ...snapshot, tree: '0'.repeat(40) },
      { ...snapshot, tree: snapshot.commit }
    ]) {
      await expect(readReviewDiff(root, snapshot, bad)).rejects.toThrow(/snapshot|object/i)
    }
    const sameFiles = await captureReviewSnapshot(root, randomUUID(), 'base')
    expect(await readReviewDiff(root, snapshot, sameFiles)).toBe('')
  })
})
