import { useLayoutEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import { useProjects } from '../../state/projects'
import { XtermPane, type TerminalTargets } from './XtermPane'

export interface WorkspaceTerminalTargets extends TerminalTargets {
  workspaceId: string
}

export function WorkspaceTerminals({ targets }: { targets: WorkspaceTerminalTargets | null }) {
  const workspaces = useProjects((state) => state.workspacesByProject)
  return Object.values(workspaces)
    .flat()
    .filter(
      (workspace) => !workspace.cloud && workspace.state === 'ready' && workspace.bot?.access !== 'view'
    )
    .map(({ id }) => (
      <LocalTerminal key={id} workspaceId={id} targets={targets?.workspaceId === id ? targets : null} />
    ))
}

function LocalTerminal({ workspaceId, targets }: { workspaceId: string; targets: TerminalTargets | null }) {
  const [container, setContainer] = useState<HTMLDivElement | null>(null)
  const dock = targets?.dock ?? null
  useLayoutEffect(() => {
    if (dock === null) return
    if (container === null) {
      const portal = document.createElement('div')
      // Preserve the explorer, splitter and terminal as siblings in the flex layout.
      portal.style.display = 'contents'
      setContainer(portal)
      return
    }
    dock.appendChild(container)
    return () => container.remove()
  }, [container, dock])

  if (container === null) return null
  return createPortal(
    <XtermPane
      workspaceId={workspaceId}
      dock={dock}
      centerTabs={targets?.centerTabs ?? null}
      centerBody={targets?.centerBody ?? null}
    />,
    container
  )
}
