import { deriveBlocks } from '../../../shared/blocks'
import type { SessionRow } from '../../../shared/ipc-contract'
import { useSessions } from '../../state/sessions'

export function AgentPair({ session, running = false }: { session: SessionRow; running?: boolean }) {
  return (
    <span className="tab-agent-pair" aria-hidden="true">
      <span className="tab-agent-parent">
        <span className="tab-backend-mark" data-backend={session.parentBackend} />
      </span>
      <span className="tab-agent-child">
        <span className="tab-backend-mark" data-backend={session.backend} data-running={running} />
      </span>
    </span>
  )
}

export function SubagentStatus({ sessionId }: { sessionId: string }) {
  const events = useSessions((s) => s.eventsBySession[sessionId])
  const running = useSessions((s) => s.activity.bySession[sessionId] !== undefined)
  const waiting =
    events &&
    deriveBlocks(events).some(
      (block) => block.kind === 'question' && !block.resolved && block.answers === undefined
    )
  const done = events?.findLast((event) => event.type === 'turn.done')
  const failed = done?.type === 'turn.done' && done.stopReason === 'error'
  const state = waiting
    ? 'Waiting'
    : running
      ? 'Running'
      : failed
        ? 'Failed'
        : done?.stopReason === 'interrupted'
          ? 'Interrupted'
          : 'Idle'
  return (
    <span className="subagent-status" data-state={state} role="status">
      {state}
    </span>
  )
}
