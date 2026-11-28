import { useEffect, useState } from 'react'
import type { SessionRow } from '../../../shared/ipc-contract'
import { useProjects } from '../../state/projects'
import { useSessions } from '../../state/sessions'
import { useToasts } from '../ui/Toast'
import { MessageList } from './MessageList'
import { AgentPair, SubagentStatus } from './SubagentIdentity'
import { openWorkspaceFile } from './session-navigation'

export function SubagentInspector({ session }: { session: SessionRow }) {
  const events = useSessions((s) => s.eventsBySession[session.id])
  const unread = useSessions((s) => s.unreadBySession[session.id]?.seq ?? 0)
  const running = useSessions((s) => s.activity.bySession[session.id] !== undefined)
  const workspace = useProjects((s) =>
    Object.values(s.workspacesByProject)
      .flat()
      .find((row) => row.id === session.workspaceId)
  )
  const [error, setError] = useState('')
  const [retry, setRetry] = useState(0)
  useEffect(() => {
    let disposed = false
    setError('')
    void useSessions
      .getState()
      .loadTranscript(session.id)
      .catch((cause: unknown) => {
        if (!disposed) setError(String(cause))
      })
    return () => {
      disposed = true
    }
  }, [session.id, retry])
  useEffect(() => {
    const read = () => {
      if (events !== undefined && document.hasFocus() && document.visibilityState === 'visible')
        void useSessions
          .getState()
          .markRead(session.id)
          .catch(() => {})
    }
    read()
    window.addEventListener('focus', read)
    document.addEventListener('visibilitychange', read)
    return () => {
      window.removeEventListener('focus', read)
      document.removeEventListener('visibilitychange', read)
    }
  }, [session.id, unread, events])

  return (
    <section className="subagent-inspector" role="region" aria-label="Subagent inspector">
      <header className="subagent-inspector-header">
        <div className="subagent-inspector-title">
          <AgentPair session={session} running={running} />
          <strong title={session.title}>{session.title}</strong>
          <button
            type="button"
            className="icon-btn"
            aria-label="Export subagent transcript"
            title="Export as Markdown"
            onClick={() => {
              window.loom.sessions
                .exportMarkdown(session.id)
                .then((path) => {
                  if (path) useToasts.getState().push(`Exported to ${path}`)
                })
                .catch((cause: unknown) =>
                  useToasts.getState().push(`Export failed: ${String(cause)}`, 'err')
                )
            }}
          >
            ↧
          </button>
          <button
            type="button"
            className="icon-btn"
            aria-label="Hide subagent pane"
            title="Hide subagent pane"
            onClick={(event) => {
              event.currentTarget
                .closest('.main')
                ?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')
                ?.focus()
              useSessions.getState().inspectChild(session.parentSessionId!, null)
            }}
          >
            ×
          </button>
        </div>
        <div className="subagent-inspector-meta">
          <span>Read only</span>
          <span aria-hidden="true">·</span>
          <SubagentStatus sessionId={session.id} />
          <span aria-hidden="true">·</span>
          <span title={workspace?.worktreePath}>
            {session.workspaceId === session.parentWorkspaceId
              ? 'Shared files'
              : (workspace?.name ?? session.workspaceId)}
          </span>
        </div>
      </header>
      {error ? (
        <div className="chat-list">
          <p role="alert">Could not load transcript: {error}</p>
          <button type="button" className="btn" onClick={() => setRetry((n) => n + 1)}>
            Reload transcript
          </button>
        </div>
      ) : events === undefined ? (
        <div className="chat-list muted" role="status">
          Loading transcript…
        </div>
      ) : (
        <MessageList
          sessionId={session.id}
          workspaceId={session.workspaceId}
          events={events}
          readOnly
          onFileOpen={(path, line) => void openWorkspaceFile(session.workspaceId, path, line)}
        />
      )}
    </section>
  )
}
