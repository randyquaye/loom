import { useCallback, useEffect, useRef, useState } from 'react'
import type { ReviewCapture, ReviewDetail } from '../../../shared/review'
import { useSessions } from '../../state/sessions'
import { EvidenceEntry, toEntries } from './evidence'
import { ASSOCIATION_LABEL, STATUS_LABEL } from './ReviewView'
import './review.css'

/**
 * Right-pane reader of this workspace's captured evidence beside a PR diff.
 * Captures are never linked to the PR automatically; revisions are shown side by side.
 */
export function ReviewGuide(props: {
  workspaceId: string
  baseSha: string
  headSha: string
  localCapture?: boolean
}) {
  return <Guide key={props.workspaceId} {...props} />
}

function Guide({
  workspaceId,
  baseSha,
  headSha,
  localCapture = false
}: {
  workspaceId: string
  baseSha: string
  headSha: string
  localCapture?: boolean
}) {
  const sessions = useSessions((s) => s.sessionsByWorkspace[workspaceId] ?? [])
  const [captures, setCaptures] = useState<ReviewCapture[] | null>(null)
  const [listError, setListError] = useState<string | null>(null)
  const [selectedId, setSelectedId] = useState('')
  const [detail, setDetail] = useState<ReviewDetail | null>(null)
  const [detailError, setDetailError] = useState<string | null>(null)
  const [index, setIndex] = useState(0)
  // Only the latest list/read may write state; unmount invalidates everything in flight.
  const listToken = useRef(0)
  const readToken = useRef(0)

  const reload = useCallback(async () => {
    const token = ++listToken.current
    setListError(null)
    try {
      const rows = await window.loom.reviews.list(workspaceId)
      if (token === listToken.current) setCaptures([...rows].sort((a, b) => b.startedAt - a.startedAt))
    } catch (err) {
      if (token === listToken.current) setListError(`Could not load captures: ${String(err)}`)
    }
  }, [workspaceId])

  useEffect(() => {
    void reload()
    return () => {
      listToken.current++
      readToken.current++
    }
  }, [reload])

  async function select(id: string) {
    const token = ++readToken.current
    setSelectedId(id)
    setDetail(null)
    setDetailError(null)
    setIndex(0)
    if (id === '') return
    try {
      const next = await window.loom.reviews.read(workspaceId, id)
      if (token === readToken.current) setDetail(next)
    } catch (err) {
      if (token === readToken.current) setDetailError(`Could not read capture: ${String(err)}`)
    }
  }

  const sessionTitle = (id: string) =>
    sessions.find((row) => row.id === id)?.title || `Session ${id.slice(0, 8)}`

  const entries = detail === null ? [] : toEntries(detail.events)
  const entry = entries[Math.min(index, entries.length - 1)]
  const capture = detail?.capture
  return (
    <section className="review-guide" aria-label="Captured evidence">
      <div className="review-start">
        {captures !== null && captures.length > 0 && (
          <label className="review-field">
            <span>Capture</span>
            <select aria-label="Capture" value={selectedId} onChange={(e) => void select(e.target.value)}>
              <option value="">Choose a capture</option>
              {captures.map((row) => (
                <option key={row.id} value={row.id}>
                  {STATUS_LABEL[row.status]} · {new Date(row.startedAt).toLocaleString()} ·{' '}
                  {sessionTitle(row.sessionId)}
                </option>
              ))}
            </select>
          </label>
        )}
        <button type="button" className="btn btn-ghost" onClick={() => void reload()}>
          {listError === null ? 'Reload' : 'Retry'}
        </button>
      </div>
      <p className="review-warning">
        Not linked to this pull request{localCapture ? '' : ' or known to be from its branch'}.
      </p>
      {listError !== null && (
        <p className="review-error" role="alert">
          {listError}
        </p>
      )}
      {captures === null && listError === null && (
        <p className="review-note" aria-busy="true">
          Loading captures…
        </p>
      )}
      {captures?.length === 0 && (
        <p className="review-note">No captures in this workspace. Start one from Review.</p>
      )}
      {selectedId !== '' && detailError !== null && (
        <p className="review-error" role="alert">
          {detailError}
        </p>
      )}
      {selectedId !== '' && detail === null && detailError === null && (
        <p className="review-note" aria-busy="true">
          Loading capture…
        </p>
      )}
      {capture !== undefined && (
        <>
          <details className="review-sources">
            <summary>Revisions</summary>
            <dl className="review-endpoints">
              <dt>PR base</dt>
              <dd>{baseSha}</dd>
              <dt>PR head</dt>
              <dd>{headSha}</dd>
              <dt>Capture base</dt>
              <dd>
                {capture.base ? `commit ${capture.base.commit} · tree ${capture.base.tree}` : 'Not retained'}
              </dd>
              <dt>Capture final</dt>
              <dd>
                {capture.target
                  ? `commit ${capture.target.commit} · tree ${capture.target.tree}`
                  : 'Not retained'}
              </dd>
            </dl>
            <p className="review-note">
              {capture.base?.commit === baseSha && capture.target?.commit === headSha
                ? 'Snapshot commits match the PR revisions; that alone does not link them.'
                : 'Snapshot commits differ from the PR revisions. Snapshots are separate commits, so this is expected.'}
            </p>
          </details>
          {detail !== null && detail.unavailable !== null && (
            <p className="review-error" role="alert">
              {detail.unavailable}
            </p>
          )}
          <p className="review-label">{ASSOCIATION_LABEL}</p>
          {entry === undefined ? (
            <p className="review-note">No prompts, responses or tool records in this interval.</p>
          ) : (
            <>
              <div className="review-guide-nav">
                <button
                  type="button"
                  className="btn btn-ghost"
                  disabled={index === 0}
                  onClick={() => setIndex(index - 1)}
                >
                  Previous
                </button>
                <span aria-live="polite">
                  Event {index + 1} of {entries.length}
                </span>
                <button
                  type="button"
                  className="btn btn-ghost"
                  disabled={index >= entries.length - 1}
                  onClick={() => setIndex(index + 1)}
                >
                  Next
                </button>
              </div>
              <div className="review-entry" data-kind={entry.kind}>
                <EvidenceEntry entry={entry} />
              </div>
            </>
          )}
        </>
      )}
    </section>
  )
}
