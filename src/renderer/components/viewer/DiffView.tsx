import { useEffect, useId, useRef, useState } from 'react'
import type { CommentRow } from '../../../shared/ipc-contract'
import { cacheKey, useFiles } from '../../state/files'
import { useProjects } from '../../state/projects'
import { useToasts } from '../ui/Toast'
import { DiffContent, type DiffLayout } from './DiffContent'
import type { DiffFile as ParsedFile, DiffRow } from './diff-parse'

export { DiffContent, type DiffLayout } from './DiffContent'

/** The viewer body owns scrolling; the row canvas grows to fit the longest line. */
export function DiffView({ workspaceId, path }: { workspaceId: string; path: string }) {
  // A file switch also discards its editor and ignores any late comment requests.
  return <DiffFile key={cacheKey(workspaceId, path)} workspaceId={workspaceId} path={path} />
}

function DiffFile({ workspaceId, path }: { workspaceId: string; path: string }) {
  const readOnly = useProjects(
    (state) =>
      Object.values(state.workspacesByProject)
        .flat()
        .find((row) => row.id === workspaceId)?.bot?.access === 'view'
  )
  const diff = useFiles((s) => s.diffByPath[cacheKey(workspaceId, path)])
  const push = useToasts((s) => s.push)
  const [comments, setComments] = useState<CommentRow[]>([])
  const [editingLine, setEditingLine] = useState<string | null>(null)
  const [mutating, setMutating] = useState(false)
  const [layout, setLayout] = useState<DiffLayout>('unified')
  const request = useRef({ active: false, version: 0, mutating: false })
  const opener = useRef<HTMLButtonElement | null>(null)
  const editorId = useId()

  async function refreshComments() {
    const current = request.current
    const version = ++current.version
    try {
      const items = await window.loom.comments.list(workspaceId)
      if (current.active && current.version === version) setComments(items)
    } catch (err) {
      if (current.active && current.version === version)
        push(`Could not load comments: ${String(err)}`, 'err')
    }
  }

  useEffect(() => {
    const current = request.current
    current.active = true
    void refreshComments()
    return () => {
      current.active = false
      current.version++
    }
  }, [workspaceId, path])

  function closeEditor() {
    setEditingLine(null)
    // Wait for a successful save to re-enable the gutter button before focusing it.
    requestAnimationFrame(() => {
      if (opener.current?.isConnected) opener.current.focus()
    })
  }

  async function saveComment(commentPath: string, line: number, body: string): Promise<boolean> {
    const current = request.current
    if (readOnly || current.mutating) return false
    current.mutating = true
    setMutating(true)
    try {
      const comment = await window.loom.comments.add({ workspaceId, path: commentPath, line, body })
      if (current.active) {
        setComments((items) => [...items, comment])
        await refreshComments()
      }
      return true
    } catch (err) {
      if (current.active) push(`Could not save comment: ${String(err)}`, 'err')
      return false
    } finally {
      current.mutating = false
      if (current.active) setMutating(false)
    }
  }

  async function removeComment(id: string) {
    const current = request.current
    if (readOnly || current.mutating) return
    current.mutating = true
    setMutating(true)
    try {
      await window.loom.comments.remove(id)
      if (current.active) {
        setComments((items) => items.filter((item) => item.id !== id))
        await refreshComments()
      }
    } catch (err) {
      if (current.active) push(`Could not remove comment: ${String(err)}`, 'err')
    } finally {
      current.mutating = false
      if (current.active) setMutating(false)
    }
  }

  if (diff === undefined) return <div className="viewer-empty">Loading…</div>
  if (diff === '') return <div className="viewer-empty">No differences to display.</div>
  const commentsByLine = new Map<string, CommentRow[]>()
  for (const comment of comments) {
    const key = cacheKey(comment.path, String(comment.line))
    const items = commentsByLine.get(key) ?? []
    items.push(comment)
    commentsByLine.set(key, items)
  }
  function annotate(file: ParsedFile, row: DiffRow) {
    // Checkpoint views contain multiple files, so anchor on each file's actual new-side path.
    const commentPath = path.startsWith('@checkpoint/') ? file.path : path
    const newLine = row.newLine
    if (commentPath === null || newLine === null) return null
    const lineKey = cacheKey(commentPath, String(newLine))
    return {
      action: !readOnly && (
        <button
          type="button"
          className="diff-comment-add"
          aria-label={`Comment on line ${newLine}`}
          aria-expanded={editingLine === lineKey}
          aria-controls={editingLine === lineKey ? editorId : undefined}
          title={`Comment on ${commentPath}:${newLine}`}
          disabled={mutating}
          onClick={(event) => {
            opener.current = event.currentTarget
            setEditingLine(lineKey)
          }}
        >
          +
        </button>
      ),
      after: (
        <>
          {commentsByLine.get(lineKey)?.map((comment) => (
            <div
              key={comment.id}
              className="diff-comment-row"
              role="group"
              aria-label={`Comment on line ${newLine}`}
            >
              <svg
                className="diff-comment-glyph"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.5"
                aria-hidden="true"
              >
                <path d="M5 4h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H9l-6 4V6a2 2 0 0 1 2-2Z" />
              </svg>
              <div className="diff-comment-copy">
                <p className="diff-comment-body">{comment.body}</p>
                <time
                  className="diff-comment-time"
                  dateTime={new Date(comment.createdAt).toISOString()}
                  title={new Date(comment.createdAt).toLocaleString()}
                >
                  {new Date(comment.createdAt).toLocaleString([], {
                    month: 'short',
                    day: 'numeric',
                    hour: 'numeric',
                    minute: '2-digit'
                  })}
                </time>
              </div>
              {!readOnly && (
                <button
                  type="button"
                  className="diff-comment-remove"
                  aria-label={`Remove comment on line ${newLine}`}
                  disabled={mutating}
                  onClick={() => void removeComment(comment.id)}
                >
                  ×
                </button>
              )}
            </div>
          ))}
          {!readOnly && editingLine === lineKey && (
            <CommentComposer
              key={newLine}
              id={editorId}
              line={newLine}
              pending={mutating}
              onSave={(body) => saveComment(commentPath, newLine, body)}
              onClose={closeEditor}
            />
          )}
        </>
      )
    }
  }

  return (
    <div className="diff-view" role="region" aria-label={`Diff of ${path}`}>
      <div className="diff-toolbar">
        <div className="segmented" role="radiogroup" aria-label="Diff layout">
          {(['unified', 'split'] as const).map((value) => (
            <button
              key={value}
              type="button"
              role="radio"
              aria-checked={layout === value}
              data-on={layout === value}
              onClick={() => setLayout(value)}
            >
              {value === 'unified' ? 'Unified' : 'Split'}
            </button>
          ))}
        </div>
      </div>
      <DiffContent diff={diff} layout={layout} annotate={annotate} />
    </div>
  )
}

function CommentComposer({
  id,
  line,
  pending,
  onSave,
  onClose
}: {
  id: string
  line: number
  pending: boolean
  onSave(body: string): Promise<boolean>
  onClose(): void
}) {
  const [body, setBody] = useState('')
  const ref = useRef<HTMLTextAreaElement>(null)
  const saving = useRef(false)
  useEffect(() => ref.current?.focus(), [])

  async function save() {
    if (pending || saving.current || body.trim() === '') return
    saving.current = true
    try {
      if (await onSave(body.trim())) onClose()
    } finally {
      saving.current = false
    }
  }

  return (
    <form
      id={id}
      className="diff-comment-form"
      aria-label={`Review comment on line ${line}`}
      aria-busy={pending}
      onSubmit={(event) => {
        event.preventDefault()
        void save()
      }}
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          event.preventDefault()
          event.stopPropagation()
          if (!pending) onClose()
        }
      }}
    >
      <textarea
        ref={ref}
        value={body}
        onChange={(event) => setBody(event.target.value)}
        aria-label={`Comment on line ${line}`}
        placeholder="Leave a review comment…"
        maxLength={4000}
        disabled={pending}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
            event.preventDefault()
            void save()
          }
        }}
      />
      <div className="diff-comment-actions">
        <span className="diff-comment-hint">↵ save · ⇧↵ newline</span>
        <button type="button" className="btn btn-ghost" disabled={pending} onClick={onClose}>
          Cancel
        </button>
        <button type="submit" className="btn btn-primary" disabled={pending || body.trim() === ''}>
          Save
        </button>
      </div>
    </form>
  )
}
