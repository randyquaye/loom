import { inspectorHidesRight, usePanels } from './panels'
import { useSessions } from './sessions'
import { useUi } from './ui'

/** Derived layout only: automatic hiding never changes the user's saved panel preference. */
export function useSubagentView(withLeft: boolean) {
  const route = useUi((s) => s.route)
  const pane = useUi((s) => s.workspacePane)
  const workspaceId = route.name === 'workspace' ? route.workspaceId : ''
  const parentId = useSessions((s) => s.activeSessionByWorkspace[workspaceId])
  const child = useSessions((s) =>
    parentId
      ? s.childrenByParent[parentId]?.find((row) => row.id === s.inspectedChildByParent[parentId])
      : undefined
  )
  const autoHideRight = usePanels((s) =>
    inspectorHidesRight({
      ...s,
      withLeft,
      inspectorParentId: child && pane === 'chat' ? (parentId ?? null) : null
    })
  )
  return { child, parentId, autoHideRight }
}
