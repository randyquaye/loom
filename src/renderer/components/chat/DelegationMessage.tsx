import type { DelegationOrigin } from '../../../shared/delegation'
import { useSessions } from '../../state/sessions'
import { CrossSessionBody } from './CrossSessionBody'

export function DelegationMessage({
  origin,
  text,
  workspaceId
}: {
  origin: DelegationOrigin
  text: string
  workspaceId?: string | undefined
}) {
  const sourceId = origin.kind === 'instruction' ? origin.parentSessionId : origin.childSessionId
  const source = useSessions((state) =>
    [...Object.values(state.sessionsByWorkspace), ...Object.values(state.childrenByParent)]
      .flat()
      .find((row) => row.id === sourceId)
  )
  const label =
    origin.kind === 'instruction'
      ? 'Task from parent'
      : origin.kind === 'question'
        ? 'Question from subagent'
        : 'Response from subagent'
  return (
    <details className="chat-peer">
      <summary>
        <svg className="icon chat-chevron" viewBox="0 0 16 16" aria-hidden="true">
          <path d="m6 4 4 4-4 4" />
        </svg>
        <span>{label}</span>
        <span className="chat-peer-source">{source?.title ?? sourceId.slice(0, 6)}</span>
      </summary>
      <CrossSessionBody
        text={text}
        {...(source ? { workspaceId: source.workspaceId } : {})}
        attachmentWorkspaceId={origin.kind === 'result' ? workspaceId : undefined}
      />
    </details>
  )
}
