import type { DelegationOrigin } from '../../../shared/delegation'
import { useSessions } from '../../state/sessions'
import { openRelatedSession } from './ManagedSessionNotice'

export function DelegationMessage({ origin, text }: { origin: DelegationOrigin; text: string }) {
  const sourceId = origin.kind === 'instruction' ? origin.parentSessionId : origin.childSessionId
  const source = useSessions((state) =>
    Object.values(state.sessionsByWorkspace)
      .flat()
      .find((row) => row.id === sourceId)
  )
  const label =
    origin.kind === 'instruction'
      ? 'Task from parent'
      : origin.kind === 'question'
        ? 'Question from subagent'
        : 'Result from subagent'
  return (
    <details className="chat-peer" open>
      <summary>
        <span>{label}</span>
        {source ? (
          <button
            type="button"
            className="chat-peer-source"
            onClick={(event) => {
              event.preventDefault()
              void openRelatedSession(source.workspaceId, source.id)
            }}
          >
            {source.title}
          </button>
        ) : (
          <span>{sourceId.slice(0, 6)}</span>
        )}
      </summary>
      <div className="chat-peer-body">{text}</div>
    </details>
  )
}
