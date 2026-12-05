import { lstat } from 'node:fs/promises'
import path from 'node:path'
import { readFileJailed } from '../fs/read'
import { git, gitRaw, gitRuntimeFor } from './run'

import type { ChangeEntry } from '../../shared/ipc-contract'
export type { ChangeEntry } from '../../shared/ipc-contract'

const DIFF_LINE_CAP = 4000

function kindOf(xy: string): ChangeEntry['status'] {
  if (xy === '??') return 'untracked'
  if (xy.includes('D')) return 'deleted'
  if (xy.includes('R')) return 'renamed'
  if (xy.includes('A')) return 'added'
  return 'modified'
}

/**
 * `status --porcelain=v1 -z`: NUL-separated `XY path` records, with renames and
 * copies carrying the source path as an extra record. -z also disables path
 * quoting, so names arrive verbatim.
 */
export async function listChanges(worktreePath: string): Promise<ChangeEntry[]> {
  const out = await gitRaw(worktreePath, [
    '--no-optional-locks',
    'status',
    '--porcelain=v1',
    '-z',
    '--untracked-files=all'
  ])
  if (out === '') return []
  const records = out.split('\0')
  const entries: ChangeEntry[] = []
  const renameSources = new Map<string, string>()
  for (let i = 0; i < records.length; i++) {
    const record = records[i]
    if (record === undefined || record.length < 4) continue
    const xy = record.slice(0, 2)
    if (xy === '!!') continue
    if (xy[0] === 'R' || xy[0] === 'C') {
      const source = records[++i]
      if (source !== undefined && xy[0] === 'R') renameSources.set(record.slice(3), source)
    }
    entries.push({
      path: record.slice(3),
      status: kindOf(xy),
      // Untracked entries carry '?' in both columns: neither staged nor unstaged.
      staged: xy !== '??' && xy[0] !== ' ' && xy[0] !== '?',
      unstaged: xy !== '??' && xy[1] !== ' '
    })
  }
  // Compare the working tree directly to HEAD: summing index and worktree diffs
  // double-counts edits that cancel between those layers.
  const base = await git(worktreePath, ['rev-parse', '--verify', 'HEAD']).catch(() =>
    git(worktreePath, ['hash-object', '-t', 'tree', '/dev/null'])
  )
  const numstat = await gitRaw(worktreePath, [
    '--no-optional-locks',
    'diff',
    '--no-ext-diff',
    '--no-textconv',
    '--numstat',
    '-z',
    '--find-renames',
    base,
    '--'
  ]).catch(() => null)
  const counts = new Map<string, { additions?: number; deletions?: number }>()
  const stats = numstat?.split('\0') ?? []
  for (let i = 0; i < stats.length; i++) {
    const record = stats[i] ?? ''
    const match = /^(\d+|-)\t(\d+|-)\t(.*)$/s.exec(record)
    if (!match) continue
    let name = match[3] ?? ''
    if (name === '') {
      i++ // source path is a separate NUL record for renames
      name = stats[++i] ?? ''
    }
    counts.set(
      name,
      match[1] === '-' || match[2] === '-'
        ? {}
        : {
            additions: Number(match[1]),
            deletions: Number(match[2])
          }
    )
  }
  for (const entry of entries) {
    if (entry.status === 'untracked') {
      // Container paths must never use host filesystem reads for optional counts.
      if (gitRuntimeFor(worktreePath) !== null) continue
      try {
        // Git counts a symlink's link text, never the contents of its target.
        if ((await lstat(path.join(worktreePath, entry.path))).isSymbolicLink()) continue
        const { text } = await readFileJailed(worktreePath, entry.path)
        entry.additions = text === '' ? 0 : text.split('\n').length - (text.endsWith('\n') ? 1 : 0)
        entry.deletions = 0
      } catch {
        /* Binary, oversized and unreadable counts stay unknown. */
      }
    } else if (numstat !== null) {
      const own = counts.get(entry.path)
      const source = counts.get(renameSources.get(entry.path) ?? '')
      if (source !== undefined) {
        // Git can report a fully rewritten rename as separate deletion/addition records.
        if (source.additions !== undefined && own?.additions !== undefined) {
          entry.additions = own.additions + source.additions
          entry.deletions = own.deletions! + source.deletions!
        }
      } else if (own !== undefined) Object.assign(entry, own)
      else {
        // No numstat record means no content delta; only report zero for readable local text.
        if (gitRuntimeFor(worktreePath) !== null) continue
        try {
          await readFileJailed(worktreePath, entry.path)
          entry.additions = 0
          entry.deletions = 0
        } catch {
          /* Content kind is unavailable, so counts remain unknown. */
        }
      }
    }
  }
  return entries
}

function capDiff(diff: string): string {
  const lines = diff.split('\n')
  if (lines.length <= DIFF_LINE_CAP) return diff
  return `${lines.slice(0, DIFF_LINE_CAP).join('\n')}\n… ${lines.length - DIFF_LINE_CAP} more diff lines not shown`
}

/**
 * Worktree-vs-HEAD diff for one path. Untracked paths have no HEAD side, so
 * their diff is synthesised as all-additions from the (jailed, size-capped)
 * file content; unreadable or binary files degrade to a one-line note.
 */
export async function diffFor(worktreePath: string, relPath: string): Promise<string> {
  const tracked = await git(worktreePath, ['diff', '--no-ext-diff', 'HEAD', '--', relPath]).catch(() => '')
  if (tracked !== '') return capDiff(tracked)
  try {
    const { text } = await readFileJailed(worktreePath, relPath)
    const lines = text.split('\n')
    const shown = lines.slice(0, DIFF_LINE_CAP)
    const body = shown.map((line) => `+${line}`).join('\n')
    const more =
      lines.length > DIFF_LINE_CAP ? `\n+… ${lines.length - DIFF_LINE_CAP} more lines not shown` : ''
    return `--- /dev/null\n+++ b/${relPath}\n@@ -0,0 +${shown.length} @@\n${body}${more}`
  } catch {
    return `binary or unreadable file: ${relPath}`
  }
}
