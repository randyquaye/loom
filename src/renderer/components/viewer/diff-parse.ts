export type DiffRowKind = 'add' | 'del' | 'ctx' | 'hunk' | 'note'

export interface DiffRow {
  kind: DiffRowKind
  text: string
  oldLine: number | null
  newLine: number | null
}

export interface DiffFile {
  /** New-side path; null when the file was deleted. Comments anchor here. */
  path: string | null
  oldPath: string | null
  rows: DiffRow[]
  additions: number
  deletions: number
  binary: boolean
  truncated: boolean
}

const ESCAPES: Record<string, string> = {
  a: '\u0007',
  b: '\b',
  f: '\f',
  n: '\n',
  r: '\r',
  t: '\t',
  v: '\u000b',
  '"': '"',
  '\\': '\\'
}

/** Git quotes paths containing control characters and UTF-8 octal byte escapes. */
function unquote(path: string): string | null {
  if (!path.startsWith('"')) return path
  if (!path.endsWith('"')) return null
  const encoder = new TextEncoder()
  const bytes: number[] = []
  for (const part of path.slice(1, -1).match(/\\[0-7]{1,3}|\\.|[^\\]+/g) ?? []) {
    if (/^\\[0-7]{1,3}$/.test(part)) bytes.push(parseInt(part.slice(1), 8))
    else
      bytes.push(...encoder.encode(part.startsWith('\\') ? (ESCAPES[part.slice(1)] ?? part.slice(1)) : part))
  }
  return new TextDecoder().decode(Uint8Array.from(bytes))
}

/** `--- a/x` / `+++ b/x` header to its path; /dev/null and unknown prefixes give null. */
function sidePath(header: string, prefix: 'a/' | 'b/'): string | null {
  const path = unquote(header.slice(4))
  return path?.startsWith(prefix) ? path.slice(2) : null
}

/** `a/P b/P` (optionally quoted) to P; unquoted paths with spaces need both sides equal. */
function gitHeaderPath(rest: string): string | null {
  const quoted = /(?:^|\s)("(?:[^"\\]|\\.)*")$/.exec(rest)?.[1]
  if (quoted !== undefined) return sidePath(`+++ ${quoted}`, 'b/')
  const half = (rest.length - 5) / 2
  const path = rest.slice(5 + half)
  if (
    Number.isInteger(half) &&
    rest.startsWith('a/') &&
    rest.slice(2 + half, 5 + half) === ' b/' &&
    rest.slice(2, 2 + half) === path
  )
    return path
  return null
}

function emptyFile(): DiffFile {
  return { path: null, oldPath: null, rows: [], additions: 0, deletions: 0, binary: false, truncated: false }
}

/** Parses git (and main's synthesised) unified diffs into per-file rows with old/new line numbers. */
export function parseDiff(diff: string): DiffFile[] {
  const files: DiffFile[] = []
  let file: DiffFile | null = null
  let inHunk = false
  let oldNext = 0
  let newNext = 0
  const current = (): DiffFile => {
    if (file === null) {
      file = emptyFile()
      files.push(file)
    }
    return file
  }
  for (const line of diff.replace(/\n$/, '').split(/\r?\n/)) {
    if (line.startsWith('diff --git ')) {
      file = emptyFile()
      files.push(file)
      inHunk = false
      // Binary diffs have no ---/+++ headers; fall back to the `b/` side here.
      file.path = gitHeaderPath(line.slice('diff --git '.length))
      continue
    }
    const target = current()
    const note = (text: string) => target.rows.push({ kind: 'note', text, oldLine: null, newLine: null })
    if (/^\+?… \d+ more (?:diff )?lines not shown$/.test(line)) {
      target.truncated = true
      note(line.replace(/^\+/, ''))
    } else if (line.startsWith('binary or unreadable file: ')) {
      target.binary = true
      target.path = line.slice('binary or unreadable file: '.length)
    } else if (line.startsWith('Binary files ')) {
      target.binary = true
      const newSide = / and (.+) differ$/.exec(line)?.[1]
      if (newSide !== undefined) target.path = sidePath(`+++ ${newSide}`, 'b/')
    } else if (line.startsWith('\\ ')) {
      note(line)
    } else if (line.startsWith('@@')) {
      const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line)
      inHunk = hunk !== null
      oldNext = Number(hunk?.[1] ?? 0)
      // The untracked preview writes `+<count>` with a zero start: its lines begin at 1.
      newNext = hunk?.[3] === undefined && oldNext === 0 ? 1 : Number(hunk?.[2] ?? 0)
      if (oldNext === 0) oldNext = 1
      target.rows.push({ kind: 'hunk', text: line, oldLine: null, newLine: null })
    } else if (!inHunk) {
      if (line.startsWith('--- ')) target.oldPath = sidePath(line, 'a/')
      else if (line.startsWith('+++ ')) target.path = sidePath(line, 'b/')
    } else if (line.startsWith('+')) {
      target.additions++
      target.rows.push({ kind: 'add', text: line.slice(1), oldLine: null, newLine: newNext++ })
    } else if (line.startsWith('-')) {
      target.deletions++
      target.rows.push({ kind: 'del', text: line.slice(1), oldLine: oldNext++, newLine: null })
    } else if (line.startsWith(' ') || line === '') {
      target.rows.push({ kind: 'ctx', text: line.slice(1), oldLine: oldNext++, newLine: newNext++ })
    } else {
      note(line)
    }
  }
  return files
}

export interface SplitRow {
  left: DiffRow | null
  right: DiffRow | null
}

/** Side-by-side rows: each deletion run pairs with the addition run after it. Hunks/notes span both. */
export function splitRows(rows: DiffRow[]): SplitRow[] {
  const out: SplitRow[] = []
  let dels: DiffRow[] = []
  let adds: DiffRow[] = []
  const flush = () => {
    for (let i = 0; i < Math.max(dels.length, adds.length); i++)
      out.push({ left: dels[i] ?? null, right: adds[i] ?? null })
    dels = []
    adds = []
  }
  for (const row of rows) {
    if (row.kind === 'del') {
      if (adds.length > 0) flush()
      dels.push(row)
    } else if (row.kind === 'add') adds.push(row)
    else {
      flush()
      out.push({ left: row, right: row })
    }
  }
  flush()
  return out
}
