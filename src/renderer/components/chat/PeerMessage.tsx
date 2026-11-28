import type { SessionMessageOrigin } from '../../../shared/events'
import { useToasts } from '../ui/Toast'
import { formatStamp } from './transcript'
import { CrossSessionBody } from './CrossSessionBody'
import { openRelatedSession } from './session-navigation'

export function PeerMessage({
  peer,
  text,
  at
}: {
  peer: SessionMessageOrigin
  text: string
  at: number | undefined
}) {
  const shortId = peer.sessionId.slice(0, 6)
  const title = peer.title || shortId

  async function openSource() {
    try {
      if (await openRelatedSession(peer.workspaceId, peer.sessionId)) return
      useToasts.getState().push('Source session is closed or unavailable', 'err')
    } catch {
      useToasts.getState().push('Could not open source session', 'err')
    }
  }

  return (
    <details className="chat-peer">
      <summary>
        <svg className="icon chat-chevron" viewBox="0 0 16 16" aria-hidden="true">
          <path d="m6 4 4 4-4 4" />
        </svg>
        <span>Interaction with session</span>
        <span className="chat-peer-source">{title}</span>
      </summary>
      <div className="chat-peer-content">
        <button
          type="button"
          className="chat-peer-source"
          aria-label={`Open session ${title}`}
          title={`Open session ${peer.sessionId}`}
          onClick={() => void openSource()}
        >
          Open source session
        </button>
        <div className="chat-peer-meta">
          {at !== undefined && (
            <>
              <time dateTime={new Date(at).toISOString()}>{formatStamp(at)}</time>
              <span aria-hidden="true">·</span>
            </>
          )}
          <span className="chat-peer-id" title={peer.sessionId}>
            {shortId}
          </span>
        </div>
        <CrossSessionBody text={peer.body ?? text} workspaceId={peer.workspaceId} />
      </div>
    </details>
  )
}
