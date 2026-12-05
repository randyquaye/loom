import { describe, expect, it } from 'vitest'
import { parseDiff, splitRows } from './diff-parse'

const lines = (rows: { kind: string; oldLine: number | null; newLine: number | null }[]) =>
  rows.map((r) => [r.kind, r.oldLine, r.newLine])

describe('parseDiff', () => {
  it('numbers both sides across hunks; deletions and no-newline notes skip the new side', () => {
    const [file] = parseDiff(
      [
        'diff --git a/a.ts b/a.ts',
        'index 1..2 100644',
        '--- a/a.ts',
        '+++ b/a.ts',
        '@@ -3,3 +3,3 @@ fn',
        ' keep',
        '-old',
        '\\ No newline at end of file',
        '+new',
        '@@ -20 +20,2 @@',
        ' tail',
        '+added'
      ].join('\n')
    )
    expect(file?.path).toBe('a.ts')
    expect(lines(file?.rows ?? [])).toEqual([
      ['hunk', null, null],
      ['ctx', 3, 3],
      ['del', 4, null],
      ['note', null, null],
      ['add', null, 4],
      ['hunk', null, null],
      ['ctx', 20, 20],
      ['add', null, 21]
    ])
  })

  // Comment anchors are (new-side path, new-side line); these shapes come from main's diffFor.
  it('anchors the untracked preview from line 1 and marks its truncation', () => {
    const [file] = parseDiff(
      '--- /dev/null\n+++ b/new.md\n@@ -0,0 +2 @@\n+one\n+two\n+… 9 more lines not shown'
    )
    expect(file?.path).toBe('new.md')
    expect(file?.truncated).toBe(true)
    expect(file?.rows.filter((r) => r.kind === 'add').map((r) => r.newLine)).toEqual([1, 2])
  })

  it('decodes git-quoted UTF-8 paths and keeps each checkpoint file separate', () => {
    const files = parseDiff(
      [
        'diff --git "a/caf\\303\\251.txt" "b/caf\\303\\251.txt"',
        '--- "a/caf\\303\\251.txt"',
        '+++ "b/caf\\303\\251.txt"',
        '@@ -1 +1 @@',
        '+x',
        'diff --git a/gone.txt b/gone.txt',
        '--- a/gone.txt',
        '+++ /dev/null',
        '@@ -1 +0,0 @@',
        '-y'
      ].join('\n')
    )
    expect(files.map((f) => [f.path, f.oldPath])).toEqual([
      ['café.txt', 'café.txt'],
      [null, 'gone.txt']
    ])
    expect(files[1]?.rows.some((r) => r.newLine !== null)).toBe(false)
  })

  it('reports binary files and the capped-diff tail as file states, not code', () => {
    expect(parseDiff('binary or unreadable file: img.png')).toMatchObject([
      { path: 'img.png', binary: true, rows: [] }
    ])
    const [bin] = parseDiff('diff --git a/x.bin b/x.bin\nBinary files a/x.bin and b/x.bin differ')
    expect(bin).toMatchObject({ path: 'x.bin', binary: true })
    const [capped] = parseDiff('--- a/a\n+++ b/a\n@@ -1 +1 @@\n+z\n… 4 more diff lines not shown')
    expect(capped?.truncated).toBe(true)
    expect(capped?.rows.at(-1)?.kind).toBe('note')
  })
})

describe('parseDiff edge inputs', () => {
  it('recovers binary paths containing spaces, including from the Binary files line', () => {
    expect(parseDiff('diff --git a/my file.bin b/my file.bin')[0]?.path).toBe('my file.bin')
    const [renamed] = parseDiff('diff --git a/x y.png b/z w.png\nBinary files a/x y.png and b/z w.png differ')
    expect(renamed).toMatchObject({ path: 'z w.png', binary: true })
  })

  it('never gives a line number to an unrecognised line inside a hunk', () => {
    const [file] = parseDiff('--- a/a\n+++ b/a\n@@ -1,2 +1,2 @@\n same\ngarbage\n+next')
    expect(lines(file?.rows ?? []).slice(1)).toEqual([
      ['ctx', 1, 1],
      ['note', null, null],
      ['add', null, 2]
    ])
  })
})

describe('splitRows', () => {
  it('pairs a deletion run with the following addition run and leaves context on both sides', () => {
    const [file] = parseDiff('--- a/a\n+++ b/a\n@@ -1,3 +1,2 @@\n-a\n-b\n+c\n d')
    expect(splitRows(file?.rows ?? []).map(({ left, right }) => [left?.text, right?.text])).toEqual([
      ['@@ -1,3 +1,2 @@', '@@ -1,3 +1,2 @@'],
      ['a', 'c'],
      ['b', undefined],
      ['d', 'd']
    ])
  })
})
