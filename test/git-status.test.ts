import { execFile } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { describe, expect, it } from 'vitest'
import { diffFor, listChanges } from '../src/main/git/status'

const exec = promisify(execFile)

async function repo(): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), 'loom-status-'))
  const run = (...args: string[]) => exec('git', ['-C', root, ...args])
  await run('init', '-q', '-b', 'main')
  await run('config', 'user.email', 't@example.com')
  await run('config', 'user.name', 't')
  // Test repos must commit even when the developer's global config enables SSH signing.
  await run('config', 'commit.gpgsign', 'false')
  await writeFile(path.join(root, 'a.txt'), 'one\n')
  await writeFile(path.join(root, 'b.txt'), 'two\n')
  await run('add', '.')
  await run('commit', '-q', '-m', 'init')
  return root
}

describe('git status and diff', () => {
  it('reports nothing on a clean worktree', async () => {
    const root = await repo()
    expect(await listChanges(root)).toEqual([])
  })

  it('classifies unstaged, staged, deleted and untracked changes', async () => {
    const root = await repo()
    await writeFile(path.join(root, 'a.txt'), 'one changed\n')
    await rm(path.join(root, 'b.txt'))
    await writeFile(path.join(root, 'c.txt'), 'new\n')
    await writeFile(path.join(root, 'd.txt'), 'staged\n')
    await exec('git', ['-C', root, 'add', 'd.txt'])

    const byPath = Object.fromEntries((await listChanges(root)).map((e) => [e.path, e]))

    expect(byPath['a.txt']).toMatchObject({ status: 'modified', staged: false, unstaged: true })
    expect(byPath['b.txt']).toMatchObject({ status: 'deleted', staged: false, unstaged: true })
    expect(byPath['c.txt']).toMatchObject({ status: 'untracked', staged: false, unstaged: false })
    expect(byPath['d.txt']).toMatchObject({ status: 'added', staged: true, unstaged: false })
  })

  it('diffs tracked changes against HEAD', async () => {
    const root = await repo()
    await writeFile(path.join(root, 'a.txt'), 'one changed\n')

    const diff = await diffFor(root, 'a.txt')

    expect(diff).toContain('-one')
    expect(diff).toContain('+one changed')
  })

  it('diffs deletions and synthesises untracked files as all-additions', async () => {
    const root = await repo()
    await rm(path.join(root, 'b.txt'))
    await writeFile(path.join(root, 'c.txt'), 'new\n')

    expect(await diffFor(root, 'b.txt')).toContain('-two')
    const untracked = await diffFor(root, 'c.txt')
    expect(untracked).toContain('--- /dev/null')
    expect(untracked).toContain('+new')
  })
})

describe('worktree change counts', () => {
  it('counts net HEAD changes when staged and unstaged edits cancel', async () => {
    const root = await repo()
    await writeFile(path.join(root, 'a.txt'), 'changed\n')
    await exec('git', ['-C', root, 'add', 'a.txt'])
    await writeFile(path.join(root, 'a.txt'), 'one\n')
    expect((await listChanges(root)).find((e) => e.path === 'a.txt')).toMatchObject({
      additions: 0,
      deletions: 0
    })
  })
  it('keeps renamed paths verbatim and counts untracked text without binary guesses', async () => {
    const root = await repo()
    await exec('git', ['-C', root, 'mv', 'a.txt', 'renamed\tfile.txt'])
    await writeFile(path.join(root, 'new.txt'), 'first\nsecond')
    await writeFile(path.join(root, 'binary'), Buffer.from([0, 1, 2]))
    const entries = await listChanges(root)
    expect(entries.find((e) => e.path === 'renamed\tfile.txt')).toMatchObject({
      status: 'renamed',
      additions: 0,
      deletions: 0
    })
    expect(entries.find((e) => e.path === 'new.txt')).toMatchObject({ additions: 2, deletions: 0 })
    expect(entries.find((e) => e.path === 'binary')?.additions).toBeUndefined()
  })
})

it('leaves tracked binary counts unknown and counts staged and unstaged text together', async () => {
  const root = await repo()
  await writeFile(path.join(root, 'a.txt'), 'one\nstaged\n')
  await exec('git', ['-C', root, 'add', 'a.txt'])
  await writeFile(path.join(root, 'a.txt'), 'one\nstaged\nunstaged\n')
  await writeFile(path.join(root, 'b.txt'), Buffer.from([0, 1, 2]))
  const entries = await listChanges(root)
  expect(entries.find((e) => e.path === 'a.txt')).toMatchObject({ additions: 2, deletions: 0 })
  expect(entries.find((e) => e.path === 'b.txt')?.additions).toBeUndefined()
})
it('counts a fully rewritten staged rename against its original content', async () => {
  const root = await repo()
  await exec('git', ['-C', root, 'mv', 'a.txt', 'renamed.txt'])
  await writeFile(path.join(root, 'renamed.txt'), 'entirely different\n')
  expect((await listChanges(root)).find((e) => e.path === 'renamed.txt')).toMatchObject({
    additions: 1,
    deletions: 1
  })
})
it('counts staged additions before the first commit', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'loom-unborn-'))
  await exec('git', ['-C', root, 'init', '-q'])
  await writeFile(path.join(root, 'new.txt'), 'new\n')
  await exec('git', ['-C', root, 'add', 'new.txt'])
  expect(await listChanges(root)).toMatchObject([{ path: 'new.txt', additions: 1, deletions: 0 }])
})

it('does not follow untracked symlinks for counts or list ignored targets', async () => {
  const { symlink } = await import('node:fs/promises')
  const root = await repo()
  await writeFile(path.join(root, '.gitignore'), 'ignored.txt\n')
  await writeFile(path.join(root, 'ignored.txt'), 'private\ncontent\n')
  await symlink('ignored.txt', path.join(root, 'inside-link'))
  await symlink(path.join(tmpdir(), 'not-in-workspace'), path.join(root, 'outside-link'))
  const entries = await listChanges(root)
  expect(entries.some((e) => e.path === 'ignored.txt')).toBe(false)
  expect(entries.find((e) => e.path === 'inside-link')).toMatchObject({ status: 'untracked' })
  expect(entries.find((e) => e.path === 'inside-link')?.additions).toBeUndefined()
  expect(entries.find((e) => e.path === 'outside-link')?.additions).toBeUndefined()
})
