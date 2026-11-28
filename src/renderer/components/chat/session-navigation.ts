import { useFiles } from '../../state/files'
import { useProjects } from '../../state/projects'
import { useSessions } from '../../state/sessions'
import { useUi } from '../../state/ui'

export async function openRelatedSession(workspaceId: string, sessionId: string): Promise<boolean> {
  const available = () =>
    Object.values(useProjects.getState().workspacesByProject).some((rows) =>
      rows.some((row) => row.id === workspaceId)
    )
  if (!available()) return false
  await useSessions.getState().load(workspaceId)
  const row = useSessions.getState().sessionsByWorkspace[workspaceId]?.find((row) => row.id === sessionId)
  if (!available() || !row) return false
  if (row.parentSessionId) {
    if (!row.parentWorkspaceId) return false
    workspaceId = row.parentWorkspaceId
    sessionId = row.parentSessionId
    if (!available()) return false
    await useSessions.getState().load(workspaceId)
    if (
      !available() ||
      !useSessions.getState().sessionsByWorkspace[workspaceId]?.some((parent) => parent.id === sessionId)
    )
      return false
  }
  useSessions.getState().setActive(workspaceId, sessionId)
  useUi.getState().setVoiceMode(false)
  useUi.getState().navigate({ name: 'workspace', workspaceId })
  return true
}

export async function openWorkspaceFile(workspaceId: string, path: string, line?: number) {
  await useFiles.getState().openAt(workspaceId, path, line)
  if (useFiles.getState().openPathByWorkspace[workspaceId] !== path) return
  useUi.getState().navigate({ name: 'workspace', workspaceId }, 'viewer')
}
