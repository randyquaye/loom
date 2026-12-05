import { useCallback, useEffect, useRef, useState } from 'react'
import type { ReviewCapture, ReviewDetail, ReviewEvidence } from '../../../shared/review'
import { useSessions } from '../../state/sessions'
import { DiffContent } from '../viewer/DiffContent'
import { EvidenceEntry, toEntries } from './evidence'
import './review.css'

export const ASSOCIATION_LABEL =
  'Session context for this capture interval. Attribution and run revision are not established.'

export const STATUS_LABEL: Record<ReviewCapture['status'], string> = {
  recording: 'Recording',
  complete: 'Complete',
  interrupted: 'Interrupted',
  failed: 'Failed'
}

/** Keyed by workspace so no state or in-flight response survives a workspace switch. */
export function ReviewView({ workspaceId }: { workspaceId: string }) {
  return (
    <div className="review-shell">
      <ReviewPanel key={workspaceId} workspaceId={workspaceId} />
    </div>
  )
}

function ReviewPanel({ workspaceId }: { workspaceId: string }) {
  const sessions = useSessions((s) => s.sessionsByWorkspace[workspaceId] ?? [])
  const topLevel = sessions.filter((row) => !row.parentSessionId && row.closedAt === null)
  const [sessionId, setSessionId] = useState('')
  const [captures, setCaptures] = useState<ReviewCapture[] | null>(null)
  const [listError, setListError] = useState<string | null>(null)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [detail, setDetail] = useState<ReviewDetail | null>(null)
  const [detailError, setDetailError] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const [pending, setPending] = useState<string | null>(null)
  // Monotonic tokens: only the latest list/read request may write state.
  const listToken = useRef(0)
  const readToken = useRef(0)
  const alive = useRef(true)
  const actionPending = useRef(false)
  const selectedCapture = useRef<string | null>(null)
  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
      listToken.current++
      readToken.current++
    }
  }, [])

  const sessionTitle = (id: string): string =>
    sessions.find((row) => row.id === id)?.title || `Session ${id.slice(0, 8)}`

  const reload = useCallback(async () => {
    const token = ++listToken.current
    try {
      const rows = await window.loom.reviews.list(workspaceId)
      if (!alive.current || token !== listToken.current) return
      setCaptures([...rows].sort((a, b) => b.startedAt - a.startedAt))
      setListError(null)
    } catch (err) {
      if (!alive.current || token !== listToken.current) return
      setListError(`Could not load captures: ${String(err)}`)
    }
  }, [workspaceId])

  const select = useCallback(
    async (id: string) => {
      const token = ++readToken.current
      selectedCapture.current = id
      setSelectedId(id)
      setDetail(null)
      setDetailError(null)
      try {
        const next = await window.loom.reviews.read(workspaceId, id)
        if (!alive.current || token !== readToken.current) return
        setDetail(next)
      } catch (err) {
        if (!alive.current || token !== readToken.current) return
        setDetailError(`Could not read capture: ${String(err)}`)
      }
    },
    [workspaceId]
  )

  useEffect(() => {
    void reload()
  }, [reload])

  const run = async (label: string, action: () => Promise<void>) => {
    if (actionPending.current) return
    actionPending.current = true
    setPending(label)
    setActionError(null)
    try {
      await action()
    } catch (err) {
      if (alive.current) setActionError(`${label} failed: ${String(err)}`)
    } finally {
      actionPending.current = false
      if (alive.current) {
        setPending(null)
        await reload()
      }
    }
  }

  const recording = captures?.find((c) => c.status === 'recording') ?? null

  const start = () =>
    run('Start capture', async () => {
      const selection = readToken.current
      const capture = await window.loom.reviews.begin(workspaceId, sessionId)
      if (alive.current && selection === readToken.current) void select(capture.id)
    })
  const finish = (id: string) =>
    run('Finish capture', async () => {
      const selection = readToken.current
      const capture = await window.loom.reviews.finish(workspaceId, id)
      if (alive.current && selection === readToken.current) void select(capture.id)
    })
  const remove = (id: string) =>
    run('Delete capture', async () => {
      await window.loom.reviews.remove(workspaceId, id)
      if (!alive.current || selectedCapture.current !== id) return
      readToken.current++
      selectedCapture.current = null
      setSelectedId(null)
      setDetail(null)
      setDetailError(null)
    })

  return (
    <div className="review-view">
      <section className="review-sidebar" aria-label="Review captures">
        <p className="review-instructions">
          Start a capture, work in chat, then finish when agents are idle. All changes during the interval are
          included.
        </p>
        <div className="review-start">
          <label className="review-field">
            <span>Session</span>
            <select
              aria-label="Session"
              value={sessionId}
              onChange={(e) => setSessionId(e.target.value)}
              disabled={pending !== null}
            >
              <option value="">Choose a session</option>
              {topLevel.map((row) => (
                <option key={row.id} value={row.id}>
                  {row.title || row.id.slice(0, 8)}
                </option>
              ))}
            </select>
          </label>
          <button
            type="button"
            className="btn btn-primary"
            disabled={sessionId === '' || pending !== null || recording !== null}
            onClick={() => void start()}
          >
            {pending === 'Start capture' ? 'Starting…' : 'Start capture'}
          </button>
        </div>
        {recording !== null && (
          <p className="review-note">Finish the recording capture before starting another.</p>
        )}
        {actionError !== null && (
          <p className="review-error" role="alert">
            {actionError}
          </p>
        )}
        <div className="review-list-head">
          <h2>Captures</h2>
          <button
            type="button"
            className="btn btn-ghost"
            onClick={() => void reload()}
            disabled={pending !== null}
          >
            Reload
          </button>
        </div>
        {listError !== null && (
          <p className="review-error" role="alert">
            {listError}
          </p>
        )}
        {captures === null && listError === null && <p className="review-note">Loading captures…</p>}
        {captures?.length === 0 && <p className="review-note">No captures in this workspace.</p>}
        <ul className="review-list">
          {captures?.map((capture) => (
            <li key={capture.id} className="review-item" data-selected={capture.id === selectedId}>
              <button
                type="button"
                className="review-item-main"
                aria-current={capture.id === selectedId ? 'true' : undefined}
                onClick={() => void select(capture.id)}
              >
                <span className="review-status" data-status={capture.status}>
                  {STATUS_LABEL[capture.status]}
                </span>
                <span>{new Date(capture.startedAt).toLocaleString()}</span>
                <span className="review-muted">{sessionTitle(capture.sessionId)}</span>
              </button>
              <div className="review-item-actions">
                {capture.status === 'recording' && (
                  <button
                    type="button"
                    className="btn"
                    disabled={pending !== null}
                    onClick={() => void finish(capture.id)}
                  >
                    {pending === 'Finish capture' ? 'Finishing…' : 'Finish capture'}
                  </button>
                )}
                <button
                  type="button"
                  className="btn btn-ghost"
                  disabled={pending !== null}
                  aria-label={`Delete capture started ${new Date(capture.startedAt).toLocaleString()}`}
                  onClick={() => void remove(capture.id)}
                >
                  Delete
                </button>
              </div>
            </li>
          ))}
        </ul>
      </section>
      <CaptureDetail
        selected={selectedId !== null}
        detail={detail}
        error={detailError}
        sessionTitle={sessionTitle}
      />
    </div>
  )
}

function CaptureDetail(props: {
  selected: boolean
  detail: ReviewDetail | null
  error: string | null
  sessionTitle: (id: string) => string
}) {
  const { selected, detail, error, sessionTitle } = props
  if (!selected) return <p className="review-empty">Choose a capture to read it.</p>
  if (error !== null)
    return (
      <p className="review-empty review-error" role="alert">
        {error}
      </p>
    )
  if (detail === null)
    return (
      <p className="review-empty" aria-busy="true">
        Loading capture…
      </p>
    )
  const { capture } = detail
  return (
    <section className="review-detail" aria-label="Capture detail">
      <header className="review-detail-head">
        <p>
          <span className="review-status" data-status={capture.status}>
            {STATUS_LABEL[capture.status]}
          </span>{' '}
          {sessionTitle(capture.sessionId)} · events {capture.startSeq}–{capture.endSeq ?? 'open'}
        </p>
        <details className="review-sources">
          <summary>
            Sources: {capture.base?.tree.slice(0, 12) ?? 'unavailable'} →{' '}
            {capture.target?.tree.slice(0, 12) ?? 'unavailable'}
          </summary>
          <dl className="review-endpoints">
            <dt>Base</dt>
            <dd>
              {capture.base ? `commit ${capture.base.commit} · tree ${capture.base.tree}` : 'Not retained'}
            </dd>
            <dt>Final</dt>
            <dd>
              {capture.target
                ? `commit ${capture.target.commit} · tree ${capture.target.tree}`
                : 'Not retained'}
            </dd>
          </dl>
        </details>
        {capture.error !== null && <p className="review-error">{capture.error}</p>}
        {detail.unavailable !== null && (
          <p className="review-error" role="alert">
            {detail.unavailable}
          </p>
        )}
      </header>
      <div className="review-panes">
        <section className="review-pane" aria-label="Frozen diff" tabIndex={0}>
          <h3>Diff between retained endpoints</h3>
          <FrozenDiff capture={capture} diff={detail.diff} />
        </section>
        <section className="review-pane" aria-label="Session evidence" tabIndex={0}>
          <h3>Session evidence</h3>
          <p className="review-label">{ASSOCIATION_LABEL}</p>
          <Evidence events={detail.events} />
        </section>
      </div>
    </section>
  )
}

export function FrozenDiff({ capture, diff }: { capture: ReviewCapture; diff: string | null }) {
  if (capture.base === null || capture.target === null)
    return <p className="review-note">No diff: both endpoints must be retained.</p>
  if (diff === null) return <p className="review-note">Diff unavailable for these endpoints.</p>
  if (diff === '') return <p className="review-note">No changes between endpoints.</p>
  return <DiffContent diff={diff} />
}

function Evidence({ events }: { events: ReviewEvidence[] }) {
  const entries = toEntries(events)
  if (entries.length === 0)
    return <p className="review-note">No prompts, responses or tool records in this interval.</p>
  return (
    <ol className="review-evidence">
      {entries.map((entry) => (
        <li key={entry.key} className="review-entry" data-kind={entry.kind}>
          <EvidenceEntry entry={entry} />
        </li>
      ))}
    </ol>
  )
}
