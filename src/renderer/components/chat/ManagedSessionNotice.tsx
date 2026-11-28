import type { SessionRow } from '../../../shared/ipc-contract'
import { useSessions } from '../../state/sessions'
import { useUi } from '../../state/ui'
import { useToasts } from '../ui/Toast'

export async function openRelatedSession(workspaceId: string, sessionId: string): Promise<void> {
  try {
    await useSessions.getState().load(workspaceId)
    if (!useSessions.getState().sessionsByWorkspace[workspaceId]?.some((row) => row.id === sessionId))
      throw new Error('Session is closed')
    useSessions.getState().setActive(workspaceId, sessionId)
    useUi.getState().setVoiceMode(false)
    useUi.getState().navigate({ name: 'workspace', workspaceId })
    useUi.setState({ workspacePane: 'chat' })
  } catch {
    useToasts.getState().push('Related session is closed or unavailable', 'err')
  }
}

export function ManagedSessionNotice({ session }: { session: SessionRow }) {
  if (!session.parentSessionId || !session.parentWorkspaceId) return null
  return (
    <div className="chat-managed-notice" role="note">
      <span>Managed by</span>
      <button
        type="button"
        className="chat-peer-source"
        onClick={() => void openRelatedSession(session.parentWorkspaceId!, session.parentSessionId!)}
      >
        {session.parentTitle || 'parent session'}
      </button>
      <span>Use the parent conversation to direct this subagent.</span>
    </div>
  )
}
