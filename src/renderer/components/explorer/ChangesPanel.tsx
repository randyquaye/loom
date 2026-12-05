import { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import type { ChangeEntry } from '../../../shared/ipc-contract'
import { useFiles } from '../../state/files'
import { groupChanges, type ChangeNode } from './changeFolders'
import '../panels/panels.css'

/** Staged then unstaged; an untracked file occupies the unstaged column. */
function chipGlyphs(entry: ChangeEntry, supplied = false): string {
  if (supplied) return entry.status === 'untracked' ? 'U' : entry.status[0]!.toUpperCase()
  if (entry.status === 'untracked') return '·U'
  const letter =
    entry.status === 'modified'
      ? 'M'
      : entry.status === 'added'
        ? 'A'
        : entry.status === 'deleted'
          ? 'D'
          : 'R'
  return `${entry.staged ? letter : '·'}${entry.unstaged ? letter : '·'}`
}

export interface ChangesPanelProps {
  workspaceId: string
  loading?: boolean | undefined
  error?: string | null | undefined
  entries?: ChangeEntry[] | undefined
  selectedPath?: string | null | undefined
  onSelect?: ((path: string) => void) | undefined
}

export function ChangesPanel({
  workspaceId,
  error = null,
  loading = false,
  entries,
  selectedPath,
  onSelect
}: ChangesPanelProps) {
  const worktreeChanges = useFiles((s) => s.changesByWorkspace[workspaceId])
  const openDiff = useFiles((s) => s.openDiff)
  const openPath = useFiles((s) => s.openPathByWorkspace[workspaceId] ?? null)
  const mode = useFiles((s) => s.viewerModeByWorkspace[workspaceId] ?? 'content')
  const changes = entries ?? worktreeChanges
  const selected =
    selectedPath !== undefined ? selectedPath : entries === undefined && mode === 'diff' ? openPath : null
  const nodes = useMemo(() => groupChanges(changes ?? []), [changes])
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(() => new Set())
  const list = useRef<HTMLDivElement>(null)
  useEffect(() => {
    setCollapsed((paths) => new Set([...paths].filter((path) => !selected?.startsWith(`${path}/`))))
  }, [selected])
  useEffect(() => {
    list.current?.querySelector('[aria-current="true"]')?.scrollIntoView({ block: 'nearest' })
  }, [selected, nodes, collapsed])

  function renderNode(node: ChangeNode, depth: number): React.ReactNode {
    const style = { '--depth': depth } as CSSProperties
    if (node.children) {
      const expanded = !collapsed.has(node.path)
      return (
        <div key={node.path}>
          <button
            type="button"
            className="tree-row tree-dir"
            style={style}
            title={node.path}
            aria-expanded={expanded}
            onClick={() =>
              setCollapsed((paths) => {
                const next = new Set(paths)
                if (next.has(node.path)) next.delete(node.path)
                else next.add(node.path)
                return next
              })
            }
          >
            <span className="tree-caret" data-open={expanded} aria-hidden="true">
              ▸
            </span>
            <span className="tree-name">{node.name}</span>
          </button>
          {expanded && node.children.map((child) => renderNode(child, depth + 1))}
        </div>
      )
    }
    const entry = node.entry!
    const active = selected === entry.path
    const status = `${entry.status}${entry.staged ? ', staged' : ''}${entry.unstaged ? ', unstaged' : ''}`
    const additions = entry.additions
    const deletions = entry.deletions
    return (
      <button
        type="button"
        key={entry.path}
        style={style}
        className={`tree-row change-row${active ? ' tree-on' : ''}`}
        title={entry.path}
        aria-label={`${entry.path}, ${status}`}
        aria-current={active ? 'true' : undefined}
        onClick={() => {
          if (onSelect) onSelect(entry.path)
          else if (entries === undefined) void openDiff(workspaceId, entry.path)
        }}
      >
        <span className="change-status" data-status={entry.status} aria-hidden="true" title={status}>
          {chipGlyphs(entry, entries !== undefined)}
        </span>
        <span className="tree-name change-path">{node.name}</span>
        <span
          className="change-counts"
          aria-label={`${additions ?? 'Unknown'} additions, ${deletions ?? 'unknown'} deletions`}
        >
          <span data-count={additions !== undefined && additions > 0 ? 'additions' : undefined}>
            {additions !== undefined && additions > 0 ? `+${additions}` : additions === 0 ? '0' : '—'}
          </span>
          <span data-count={deletions !== undefined && deletions > 0 ? 'deletions' : undefined}>
            {deletions !== undefined && deletions > 0 ? `−${deletions}` : deletions === 0 ? '0' : '—'}
          </span>
        </span>
      </button>
    )
  }

  return (
    <div className="tree changes-list" ref={list}>
      {error !== null && (
        <div className="panel-empty" role="status" title={error}>
          Could not load changes. Try refreshing.
        </div>
      )}
      {changes === undefined || (loading && changes.length === 0)
        ? error === null && (
            <div className="panel-empty" role="status">
              Loading changes…
            </div>
          )
        : changes.length === 0
          ? error === null && (
              <div className="panel-empty">
                {entries === undefined ? 'No uncommitted changes.' : 'No changed files.'}
              </div>
            )
          : nodes.map((node) => renderNode(node, 0))}
    </div>
  )
}
