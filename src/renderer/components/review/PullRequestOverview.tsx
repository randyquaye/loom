import type { PrCheck, PullRequestReview, ReviewDecision } from '../../../shared/ipc-contract'
import { ChatMarkdown } from '../chat/ChatMarkdown'
import { CopyableLink } from '../ui/CopyableLink'
import './pr-overview.css'

const CHECK: Record<PrCheck['state'], { glyph: string; label: string; tone: string }> = {
  success: { glyph: '✓', label: 'Passed', tone: 'ok' },
  failure: { glyph: '✕', label: 'Failing', tone: 'danger' },
  pending: { glyph: '◌', label: 'Pending', tone: 'warn' },
  cancelled: { glyph: '⊘', label: 'Cancelled', tone: 'default' },
  skipped: { glyph: '–', label: 'Skipped', tone: 'default' }
}

const REVIEW: Record<ReviewDecision, { label: string; tone: string }> = {
  approved: { label: 'Approved', tone: 'ok' },
  changes_requested: { label: 'Changes requested', tone: 'danger' },
  review_required: { label: 'Review required', tone: 'warn' },
  none: { label: 'No review decision reported', tone: 'default' }
}

function WebLink({ url, children }: { url: string; children: React.ReactNode }) {
  if (!/^https?:\/\//i.test(url)) return <span>{children}</span>
  return (
    <CopyableLink
      value={url}
      title={`Open in your browser: ${url}`}
      className="pr-overview-link"
      onOpen={() => void window.loom.shell.openExternal(url)}
    >
      {children}
    </CopyableLink>
  )
}

function CommentDate({ timestamp }: { timestamp: number }) {
  const date = new Date(timestamp)
  if (!Number.isFinite(date.getTime())) return <span>Date unavailable</span>
  return <time dateTime={date.toISOString()}>{date.toLocaleString()}</time>
}

export function PullRequestOverview({
  review,
  onDiff
}: {
  review: Omit<PullRequestReview, 'files' | 'filesTruncated'>
  onDiff: () => void
}) {
  const decision = REVIEW[review.reviewDecision]
  return (
    <div className="pr-overview-container">
      <div className="pr-overview">
        <div className="pr-overview-reading">
          <section className="pr-overview-description" aria-label="Pull request description">
            <h2>Description</h2>
            {review.body.trim() ? (
              <ChatMarkdown text={review.body} onFileOpen={undefined} />
            ) : (
              <p className="pr-overview-muted">No description provided.</p>
            )}
          </section>
          <section className="pr-overview-discussion" aria-label="Issue discussion">
            <h2>Discussion</h2>
            <p className="pr-overview-muted">
              {review.activityNotice ||
                'Issue discussion only. Review threads and other activity are not included.'}
            </p>
            {review.comments.length === 0 ? (
              <p className="pr-overview-muted">No issue comments reported.</p>
            ) : (
              <ol className="pr-overview-comments">
                {review.comments.map((comment, index) => (
                  <li key={`${comment.url}-${index}`} className="pr-overview-comment">
                    <header>
                      <strong>{comment.author || 'Unknown author'}</strong>
                      <WebLink url={comment.url}>
                        <CommentDate timestamp={comment.createdAt} />
                      </WebLink>
                    </header>
                    {comment.body.trim() ? (
                      <ChatMarkdown text={comment.body} onFileOpen={undefined} />
                    ) : (
                      <p className="pr-overview-muted">Comment body unavailable.</p>
                    )}
                  </li>
                ))}
              </ol>
            )}
          </section>
        </div>
        <aside className="pr-overview-status" aria-label="Pull request status">
          <section>
            <h2>Review</h2>
            <p data-tone={decision.tone}>{decision.label}</p>
          </section>
          {review.requestedReviewers.length > 0 && (
            <section>
              <h2>Requested reviewers</h2>
              <ul className="pr-overview-checks">
                {review.requestedReviewers.map((reviewer) => (
                  <li key={reviewer}>{reviewer}</li>
                ))}
              </ul>
            </section>
          )}
          {review.labels.length > 0 && (
            <section>
              <h2>Labels</h2>
              <ul className="pr-overview-checks">
                {review.labels.map((label) => (
                  <li key={label}>{label}</li>
                ))}
              </ul>
            </section>
          )}
          <section>
            <h2>Checks</h2>
            {review.checks.length === 0 ? (
              <p className="pr-overview-muted">No checks reported.</p>
            ) : (
              <ul className="pr-overview-checks">
                {review.checks.map((check, index) => {
                  const state = CHECK[check.state]
                  return (
                    <li key={`${check.name}-${index}`}>
                      <span data-tone={state.tone} aria-hidden="true">
                        {state.glyph}
                      </span>
                      <span className="pr-overview-check-name">
                        {check.detailsUrl ? (
                          <WebLink url={check.detailsUrl}>{check.name}</WebLink>
                        ) : (
                          check.name
                        )}
                        <span className="pr-overview-muted">{state.label}</span>
                      </span>
                    </li>
                  )
                })}
              </ul>
            )}
          </section>
          <button type="button" className="btn" onClick={onDiff}>
            Review changes
          </button>
        </aside>
      </div>
    </div>
  )
}
