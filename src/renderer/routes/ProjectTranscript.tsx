import { useEffect, useState } from 'react'
import type { AgentEvent } from '../../shared/events'
import { MessageList } from '../components/chat/MessageList'

export function ProjectTranscript({ sessionId, workspaceId }: { sessionId: string; workspaceId?: string }) {
  const [events, setEvents] = useState<AgentEvent[] | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let active = true
    let revision = 0
    const refresh = () => {
      const current = ++revision
      void window.loom.sessions.events(sessionId).then(
        (rows) => {
          if (active && current === revision) {
            setEvents(rows)
            setError(null)
          }
        },
        (cause: unknown) => {
          if (active && current === revision) setError(`Could not load this transcript: ${String(cause)}`)
        }
      )
    }
    refresh()
    const unsubscribe = window.loom.onSessionEvent((push) => {
      if (push.sessionId === sessionId && ['text.done', 'turn.done'].includes(push.event.type)) refresh()
    })
    return () => {
      active = false
      unsubscribe()
    }
  }, [sessionId])

  if (error !== null) return <p role="alert">{error}</p>
  if (events === null) return <p role="status">Loading transcript…</p>
  return (
    <div className="conversation-layout">
      <div className="parent-conversation">
        <MessageList sessionId={sessionId} workspaceId={workspaceId} events={events} readOnly />
      </div>
    </div>
  )
}
