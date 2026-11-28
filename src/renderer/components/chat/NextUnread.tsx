import { useProjects } from '../../state/projects'
import { useSessions } from '../../state/sessions'
import { useToasts } from '../ui/Toast'
import { openRelatedSession } from './session-navigation'

export function NextUnread() {
  const workspaces = useProjects((s) => s.workspacesByProject)
  const workspaceIds = new Set(Object.values(workspaces).flatMap((rows) => rows.map((row) => row.id)))
  const nextId = useSessions((s) => {
    const childIds = new Set([
      ...Object.values(s.childrenByParent)
        .flat()
        .map((row) => row.id),
      ...Object.values(s.sessionsByWorkspace)
        .flat()
        .filter((row) => row.parentSessionId)
        .map((row) => row.id)
    ])
    return (
      Object.entries(s.unreadBySession)
        .filter(([id, unread]) => !childIds.has(id) && unread.seq > 0 && workspaceIds.has(unread.workspaceId))
        .sort(([, a], [, b]) => b.eventId - a.eventId)[0]?.[0] ?? null
    )
  })
  if (nextId === null) return null

  return (
    <button
      type="button"
      className="btn next-unread"
      title="Jump to the most recent unread session"
      onClick={() => {
        const sessions = useSessions.getState()
        const unread = sessions.unreadBySession[nextId]
        if (!unread?.seq) return
        void openRelatedSession(unread.workspaceId, nextId)
          .then((opened) => {
            if (!opened) useToasts.getState().push('Unread session is closed or unavailable', 'err')
          })
          .catch(() => useToasts.getState().push('Could not open unread session', 'err'))
      }}
    >
      Next Unread
    </button>
  )
}
