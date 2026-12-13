import { useEffect, useRef, useState, type ReactNode } from 'react'
import type { DeliveryProject } from '../../shared/delivery-projects'
import type { AgentEvent } from '../../shared/events'
import type { SessionRow } from '../../shared/ipc-contract'
import type { BackendId, Effort } from '../../shared/models'
import { Composer } from '../components/chat/Composer'
import { MessageList } from '../components/chat/MessageList'
import { ModelPicker } from '../components/chat/ModelPicker'
import { useToasts } from '../components/ui/Toast'
import { initialChoice, useDefaults, type LoadoutEntry } from '../state/defaults'
import { useSessions } from '../state/sessions'
import { ProjectTranscript } from './ProjectTranscript'
import './project-coordinator.css'

const NO_EVENTS: AgentEvent[] = []

export function ProjectCoordinator({
  project,
  onStart,
  sidebarHidden = false,
  onToggleSidebar
}: {
  project: DeliveryProject
  onStart: (backend: BackendId, model: string, effort: Effort) => Promise<SessionRow>
  sidebarHidden?: boolean
  onToggleSidebar?: () => void
}) {
  return (
    <main className="main glass">
      <div className="topbar workspace-topbar">
        {onToggleSidebar && (
          <button
            type="button"
            className="icon-btn workspace-pane-toggle"
            aria-pressed={sidebarHidden}
            title={sidebarHidden ? 'Show sidebar' : 'Hide sidebar'}
            aria-label={sidebarHidden ? 'Show sidebar' : 'Hide sidebar'}
            onClick={onToggleSidebar}
          >
            ◧
          </button>
        )}
        <span className="grow">{project.name}</span>
        <span className="settings-state">{project.retiredAt === null ? 'Coordinator' : 'Retired'}</span>
      </div>
      <CoordinatorConversation key={project.id} project={project} onStart={onStart} />
    </main>
  )
}

function CoordinatorConversation({
  project,
  onStart
}: {
  project: DeliveryProject
  onStart: (backend: BackendId, model: string, effort: Effort) => Promise<SessionRow>
}) {
  const [startedWorkspaceId, setStartedWorkspaceId] = useState<string | null>(null)
  const retired = project.retiredAt !== null
  const workspaceId = project.coordinatorWorkspaceId ?? startedWorkspaceId
  const sessions = useSessions((state) =>
    workspaceId === null ? undefined : state.sessionsByWorkspace[workspaceId]
  )
  const session = retired ? undefined : sessions?.find((entry) => !entry.parentSessionId)
  const load = useSessions((state) => state.load)
  const close = useSessions((state) => state.close)
  const push = useToasts((state) => state.push)
  const [refreshCount, setRefreshCount] = useState(0)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [endedSessions, setEndedSessions] = useState<SessionRow[]>([])
  const [historyId, setHistoryId] = useState('')
  const activeSessionId = session?.id
  const history = endedSessions.find((entry) => entry.id === historyId)

  useEffect(() => {
    if (workspaceId === null) return
    let active = true
    setLoadError(null)
    void load(workspaceId).catch((cause: unknown) => {
      if (active) setLoadError(String(cause))
    })
    return () => {
      active = false
    }
  }, [workspaceId, load, refreshCount])

  useEffect(() => {
    if (workspaceId === null) return
    let active = true
    void window.loom.sessions.closed(workspaceId).then(
      (rows) => {
        if (active) setEndedSessions(rows.filter((entry) => !entry.parentSessionId))
      },
      (cause: unknown) => {
        if (active) push(`Could not load Coordinator history: ${String(cause)}`, 'err')
      }
    )
    return () => {
      active = false
    }
  }, [workspaceId, activeSessionId, push])

  async function start(backend: BackendId, model: string, effort: Effort) {
    const row = await onStart(backend, model, effort)
    await load(row.workspaceId)
    setStartedWorkspaceId(row.workspaceId)
  }

  let conversation: ReactNode
  if (history !== undefined) {
    conversation = (
      <ProjectTranscript key={history.id} sessionId={history.id} workspaceId={history.workspaceId} />
    )
  } else if (retired) {
    conversation = <div className="project-coordinator-empty">This Project is retired.</div>
  } else if (session !== undefined) {
    conversation = <CoordinatorChat session={session} />
  } else if (workspaceId !== null && sessions === undefined) {
    conversation = (
      <div className="project-coordinator-empty">
        {loadError === null ? (
          <span role="status">Loading Coordinator…</span>
        ) : (
          <>
            <p role="alert">{loadError}</p>
            <button type="button" className="btn btn-primary" onClick={() => setRefreshCount((n) => n + 1)}>
              Retry
            </button>
          </>
        )}
      </div>
    )
  } else {
    conversation = <StartCoordinator onStart={start} />
  }

  return (
    <>
      {(endedSessions.length > 0 || session !== undefined) && (
        <div className="project-coordinator-actions">
          {endedSessions.length > 0 && (
            <select
              className="input project-coordinator-history"
              aria-label="Previous Coordinator sessions"
              value={historyId}
              onChange={(event) => setHistoryId(event.target.value)}
            >
              <option value="">Previous sessions</option>
              {endedSessions.map((entry) => (
                <option key={entry.id} value={entry.id}>
                  {entry.title} · {new Date(entry.closedAt ?? entry.createdAt).toLocaleString()}
                </option>
              ))}
            </select>
          )}
          {history !== undefined ? (
            <button type="button" className="btn btn-ghost" onClick={() => setHistoryId('')}>
              Back to Coordinator
            </button>
          ) : session !== undefined ? (
            <button
              type="button"
              className="btn btn-ghost"
              onClick={() => {
                void close(session.workspaceId, session.id).catch((cause: unknown) =>
                  push(`Could not end Coordinator session: ${String(cause)}`, 'err')
                )
              }}
            >
              End Coordinator session
            </button>
          ) : null}
        </div>
      )}
      {conversation}
    </>
  )
}

function CoordinatorChat({ session }: { session: SessionRow }) {
  const events = useSessions((state) => state.eventsBySession[session.id])
  const unreadSeq = useSessions((state) => state.unreadBySession[session.id]?.seq ?? 0)
  const markRead = useSessions((state) => state.markRead)
  const loaded = events !== undefined

  useEffect(() => {
    if (!loaded || unreadSeq <= 0) return
    const read = () => {
      if (document.hasFocus() && document.visibilityState === 'visible') {
        void markRead(session.id).catch(() => {})
      }
    }
    read()
    window.addEventListener('focus', read)
    document.addEventListener('visibilitychange', read)
    return () => {
      window.removeEventListener('focus', read)
      document.removeEventListener('visibilitychange', read)
    }
  }, [session.id, loaded, unreadSeq, markRead])

  return (
    <div className="conversation-layout">
      <div className="parent-conversation">
        <MessageList sessionId={session.id} workspaceId={session.workspaceId} events={events ?? NO_EVENTS} />
        <Composer
          workspaceId={session.workspaceId}
          sessionId={session.id}
          disabled={!loaded}
          allowModelFork={false}
        />
      </div>
    </div>
  )
}

function StartCoordinator({
  onStart
}: {
  onStart: (backend: BackendId, model: string, effort: Effort) => Promise<void>
}) {
  const models = useSessions((state) => state.modelsByBackend)
  const loadout = useDefaults((state) => state.loadout)
  const [picked, setPicked] = useState<LoadoutEntry | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const pending = useRef(false)
  const { backend, model, effort } = picked ?? initialChoice(loadout, models)

  async function start() {
    if (pending.current || model === '') return
    pending.current = true
    setBusy(true)
    setError(null)
    try {
      await onStart(backend, model, effort)
    } catch (cause) {
      setError(String(cause))
    } finally {
      pending.current = false
      setBusy(false)
    }
  }

  return (
    <div className="project-coordinator-empty">
      <div className="project-coordinator-start">
        <ModelPicker
          backend={backend}
          model={model}
          effort={effort}
          onPick={(nextBackend, nextModel, nextEffort) =>
            setPicked({ backend: nextBackend, model: nextModel, effort: nextEffort })
          }
        />
        <button
          type="button"
          className="btn btn-primary"
          disabled={busy || model === ''}
          onClick={() => void start()}
        >
          {busy ? 'Starting…' : 'Start Coordinator'}
        </button>
      </div>
      {error && <p role="alert">{error}</p>}
    </div>
  )
}
