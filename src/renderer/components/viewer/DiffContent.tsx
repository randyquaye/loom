import { Fragment, memo, useMemo, type ReactNode } from 'react'
import {
  parseDiff,
  splitRows,
  type DiffFile as ParsedFile,
  type DiffRow,
  type DiffRowKind
} from './diff-parse'
import '../panels/panels.css'
import './diff.css'

export type DiffLayout = 'unified' | 'split'

const SIGN: Record<DiffRowKind, string> = { add: '+', del: '−', hunk: '', note: '', ctx: '' }

/** Optional per-row extras: a gutter action and content rendered below the row. */
export type Annotate = (file: ParsedFile, row: DiffRow) => { action?: ReactNode; after?: ReactNode } | null

function fileLabel(file: ParsedFile): string {
  const { path, oldPath } = file
  if (path !== null && oldPath !== null && path !== oldPath) return `${oldPath} → ${path}`
  return path ?? oldPath ?? 'Unknown file'
}

function Side({ row, line, action }: { row: DiffRow | null; line: number | null; action?: ReactNode }) {
  return (
    <div className="diff-side" data-kind={row?.kind ?? 'empty'}>
      <span className="diff-comment-gutter">{action}</span>
      <span className="diff-line-number" aria-hidden="true">
        {line}
      </span>
      <span className="diff-gutter" aria-hidden="true">
        {row === null ? '' : SIGN[row.kind]}
      </span>
      <span className="diff-text">{row?.text}</span>
    </div>
  )
}

function FileRows({
  file,
  layout,
  annotate
}: {
  file: ParsedFile
  layout: DiffLayout
  annotate?: Annotate | undefined
}) {
  if (layout === 'split')
    return splitRows(file.rows).map(({ left, right }, i) => {
      const full = left !== null && (left.kind === 'hunk' || left.kind === 'note')
      const extras = right === null ? null : (annotate?.(file, right) ?? null)
      return (
        <Fragment key={i}>
          {full ? (
            <div className="diff-row" data-kind={left.kind}>
              <span className="diff-text">{left.text}</span>
            </div>
          ) : (
            <div className="diff-split-row">
              <Side row={left} line={left?.oldLine ?? null} />
              <Side row={right} line={right?.newLine ?? null} action={extras?.action} />
            </div>
          )}
          {extras?.after}
        </Fragment>
      )
    })
  return file.rows.map((row, i) => {
    const extras = annotate?.(file, row) ?? null
    return (
      <Fragment key={i}>
        <div className="diff-row" data-kind={row.kind}>
          <span className="diff-comment-gutter">{extras?.action}</span>
          <span className="diff-line-number" aria-hidden="true">
            {row.oldLine}
          </span>
          <span className="diff-line-number" aria-hidden="true">
            {row.newLine}
          </span>
          <span className="diff-gutter" aria-hidden={row.kind !== 'add' && row.kind !== 'del'}>
            {SIGN[row.kind]}
          </span>
          <span className="diff-text">{row.text}</span>
        </div>
        {extras?.after}
      </Fragment>
    )
  })
}

/**
 * Read-only raw diff: per-file headers with counts, unified or split rows, and
 * explicit binary/truncated states. `path` keeps only the file whose new or old path matches.
 */
export const DiffContent = memo(function DiffContent({
  diff,
  layout = 'unified',
  path,
  annotate
}: {
  diff: string
  layout?: DiffLayout
  path?: string
  annotate?: Annotate | undefined
}) {
  const files = useMemo(
    () => parseDiff(diff).filter((file) => path === undefined || file.path === path || file.oldPath === path),
    [diff, path]
  )
  if (diff === '' || files.length === 0)
    return (
      <div className="viewer-empty">
        {path === undefined || diff === '' ? 'No differences to display.' : `No changes to ${path}.`}
      </div>
    )
  return (
    <div className="diff-body" data-layout={layout}>
      {files.map((file, i) => (
        <section key={`${i}:${fileLabel(file)}`} className="diff-file" aria-label={fileLabel(file)}>
          <header className="diff-file-header">
            <span className="diff-file-path" title={fileLabel(file)}>
              {fileLabel(file)}
            </span>
            {file.truncated && <span className="diff-file-badge">Truncated</span>}
            <span className="diff-stat diff-stat-add">+{file.additions}</span>
            <span className="diff-stat diff-stat-del">−{file.deletions}</span>
          </header>
          {file.binary ? (
            <div className="diff-state">Binary or unreadable file. No text diff to show.</div>
          ) : (
            <FileRows file={file} layout={layout} annotate={annotate} />
          )}
        </section>
      ))}
    </div>
  )
})
