import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { busyReason } from '../git/checkpoint'
import { git, gitRuntimeFor, gitWithEnv } from '../git/run'
import { ensureContextIgnored } from '../git/exclude'

/** A private baseline, never a commit on the parent's branch or real index. */
export async function captureSubagentSnapshot(
  worktreePath: string
): Promise<{ head: string; commit: string }> {
  if (await busyReason(worktreePath))
    throw new Error('Finish the current Git operation before isolating a subagent')
  await ensureContextIgnored(worktreePath)
  const head = await git(worktreePath, ['rev-parse', '--verify', 'HEAD'])
  const runtime = gitRuntimeFor(worktreePath)
  const temporary =
    runtime === null
      ? await mkdtemp(path.join(tmpdir(), 'loom-delegation-'))
      : (
          await runtime.exec('mktemp', ['-d', '/tmp/loom-delegation-XXXXXXXX'], { cwd: worktreePath })
        ).stdout.trim()
  if (runtime !== null && !/^\/tmp\/loom-delegation-[A-Za-z0-9_-]+$/.test(temporary))
    throw new Error('Invalid snapshot temporary directory')
  const env = { GIT_INDEX_FILE: path.join(temporary, 'index') }
  try {
    await gitWithEnv(worktreePath, ['read-tree', head], env)
    await gitWithEnv(worktreePath, ['rm', '--cached', '-r', '--ignore-unmatch', '--', '.context'], env)
    await gitWithEnv(worktreePath, ['add', '-A', '--', '.'], env)
    const tree = await gitWithEnv(worktreePath, ['write-tree'], env)
    await gitWithEnv(worktreePath, ['diff-files', '--quiet'], env)
    const remaining = await gitWithEnv(worktreePath, ['ls-files', '--others', '--exclude-standard'], env)
    if (remaining || (await git(worktreePath, ['rev-parse', 'HEAD'])) !== head)
      throw new Error('Parent files changed during snapshot; retry creation')
    const commit = await git(worktreePath, [
      '-c',
      'user.name=Loom',
      '-c',
      'user.email=loom@localhost',
      '-c',
      'commit.gpgsign=false',
      'commit-tree',
      tree,
      '-p',
      head,
      '-m',
      'Loom subagent starting files'
    ])
    return { head, commit }
  } finally {
    if (runtime === null) await rm(temporary, { recursive: true, force: true })
    else await runtime.exec('rm', ['-rf', '--', temporary], { cwd: worktreePath })
  }
}
