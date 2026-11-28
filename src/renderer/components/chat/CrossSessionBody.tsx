import { ChatMarkdown } from './ChatMarkdown'
import { openWorkspaceFile } from './session-navigation'

export function CrossSessionBody({
  text,
  workspaceId,
  attachmentWorkspaceId
}: {
  text: string
  workspaceId?: string
  attachmentWorkspaceId?: string | undefined
}) {
  const openFile = (path: string, line?: number) => {
    // Loom materializes large delegated results in the receiving parent's workspace.
    const target = path.startsWith('.context/attachments/subagent-')
      ? (attachmentWorkspaceId ?? workspaceId)
      : workspaceId
    if (target) void openWorkspaceFile(target, path, line)
  }
  return (
    <div className="chat-peer-body">
      <ChatMarkdown
        text={text}
        workspaceId={workspaceId}
        onFileOpen={workspaceId || attachmentWorkspaceId ? openFile : undefined}
      />
    </div>
  )
}
