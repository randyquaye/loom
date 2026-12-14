import { useEffect, useLayoutEffect, useState, type CSSProperties } from 'react'
import { CommandPalette } from './components/ui/CommandPalette'
import { ModalHost } from './components/ui/ModalHost'
import { NotificationCards } from './components/notifications/NotificationCards'
import { UpdateNotice } from './components/updates/UpdateNotice'
import { Splitter } from './components/ui/Splitter'
import { ToastViewport } from './components/ui/Toast'
import { Sidebar } from './components/sidebar/Sidebar'
import { WorkspaceTerminals, type WorkspaceTerminalTargets } from './components/terminal/WorkspaceTerminals'
import { Home } from './routes/Home'
import { Conversations } from './routes/Conversations'
import { Notifications } from './routes/Notifications'
import { ProjectCoordinator } from './routes/ProjectCoordinator'
import { ProjectTickets } from './routes/ProjectTickets'
import { Settings } from './routes/Settings'
import { Workspace } from './routes/Workspace'
import { watchBotAccess } from './routes/settings/BotsPage'
import { SIDEBAR_DEFAULT, SIDEBAR_MIN, sidebarMax, rightMax, usePanels } from './state/panels'
import { useDeliveryProjects } from './state/delivery-projects'
import { usePreferences } from './state/preferences'
import { useUi } from './state/ui'
import { useSubagentView } from './state/subagent-view'
import { useFiles } from './state/files'

export function App() {
  useEffect(watchBotAccess, [])
  const route = useUi((s) => s.route)
  const deliveryProject = useDeliveryProjects((state) =>
    route.name === 'project-coordinator'
      ? state.projects.find((project) => project.id === route.projectId)
      : undefined
  )
  const workspaceId = route.name === 'workspace' ? route.workspaceId : null
  const hasCoordinatorFiles = (deliveryProject?.coordinatorWorkspaceId ?? null) !== null
  const [pinnedWorkspaceId, setPinnedWorkspaceId] = useState<string | null>(null)
  if (pinnedWorkspaceId !== null && pinnedWorkspaceId !== workspaceId) setPinnedWorkspaceId(null)
  const [terminalTargets, setTerminalTargets] = useState<WorkspaceTerminalTargets | null>(null)
  const sidebarW = usePanels((s) => s.sidebarW)
  const savedRightW = usePanels((s) => s.rightW)
  const maxRight = usePanels(rightMax)
  const maxSidebar = usePanels(sidebarMax)
  const setSidebarW = usePanels((s) => s.setSidebarW)
  const setColumns = usePanels((s) => s.setColumns)
  const commit = usePanels((s) => s.commit)
  const leftHidden = usePanels((s) => s.leftHidden)
  const setLeftHidden = usePanels((s) => s.setLeftHidden)
  const rightHidden = usePanels((s) => s.rightHidden)
  const autoHideSidebar = usePreferences((s) => s.autoHideSidebar)
  const isWorkspace = workspaceId !== null
  const workspacePane = useUi((s) => s.workspacePane)
  const viewingPr = useFiles(
    (state) =>
      route.name === 'workspace' &&
      workspacePane === 'viewer' &&
      state.viewerModeByWorkspace[route.workspaceId] === 'pull-request'
  )
  const rightW = viewingPr ? Math.min(savedRightW, maxRight) : savedRightW
  const withLeft =
    !isWorkspace || (!viewingPr && (autoHideSidebar ? pinnedWorkspaceId === workspaceId : !leftHidden))
  const peekSidebar = autoHideSidebar && !withLeft && !viewingPr
  const { child, parentId, autoHideRight } = useSubagentView(withLeft)
  useLayoutEffect(() => {
    usePanels.getState().setInspectorParentId(child && workspacePane === 'chat' ? (parentId ?? null) : null)
  }, [child, parentId, workspacePane])
  useEffect(() => {
    if (!child) usePanels.getState().setInspectorRightFor(null)
  }, [child])
  const withRight =
    (isWorkspace && (viewingPr || (!rightHidden && !autoHideRight))) || (hasCoordinatorFiles && !rightHidden)

  // Re-clamp the docked panels when space opens up or closes in the workspace.
  useEffect(() => {
    if (!viewingPr) setColumns(withLeft, withRight)
  }, [withLeft, withRight, viewingPr, setColumns])

  function toggleSidebar() {
    if (autoHideSidebar) setPinnedWorkspaceId(withLeft ? null : workspaceId)
    else setLeftHidden(withLeft)
  }

  // ⌘N is the sidebar's New: the prompt-first workspace modal. Ignored while any modal is open,
  // so the shortcut never remounts (and drops the prompt of) the modal being typed in.
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key !== 'n' || !e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return
      const ui = useUi.getState()
      if (ui.modals.addWorkspaceFor !== null) return
      e.preventDefault()
      ui.openAddWorkspace(null)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  // Track count stays constant within a route family: hidden sides become 0px tracks
  // rather than vanishing, which is what lets the grid transition interpolate.
  const columns =
    isWorkspace || hasCoordinatorFiles
      ? [
          `${withLeft ? sidebarW : 0}px`,
          withLeft ? '8px' : '0px',
          'minmax(0, 1fr)',
          withRight ? '8px' : '0px',
          `${withRight ? rightW : 0}px`
        ].join(' ')
      : `${sidebarW}px 8px minmax(0, 1fr)`

  return (
    <>
      <div
        className="app-shell"
        data-left-hidden={withLeft ? 'false' : 'true'}
        data-right-hidden={withRight ? 'false' : 'true'}
        style={{ gridTemplateColumns: columns }}
      >
        <div
          className="sidebar-slot"
          data-peek={peekSidebar}
          style={peekSidebar ? ({ '--sidebar-width': `${sidebarW}px` } as CSSProperties) : undefined}
        >
          <Sidebar />
        </div>
        <Splitter
          label="Resize sidebar"
          panel="before"
          value={sidebarW}
          min={SIDEBAR_MIN}
          max={maxSidebar}
          defaultValue={SIDEBAR_DEFAULT}
          onChange={setSidebarW}
          onCommit={commit}
        />
        {route.name === 'home' && <Home />}
        {route.name === 'conversations' && <Conversations />}
        {route.name === 'tickets' && <ProjectTickets />}
        {route.name === 'notifications' && <Notifications />}
        {route.name === 'settings' && <Settings />}
        {deliveryProject !== undefined && (
          <ProjectCoordinator
            project={deliveryProject}
            sidebarHidden={!withLeft}
            onToggleSidebar={toggleSidebar}
            onStart={(backend, model, effort) =>
              window.loom.deliveryProjects.start({ projectId: deliveryProject.id, backend, model, effort })
            }
          />
        )}
        {route.name === 'workspace' && (
          <Workspace
            workspaceId={route.workspaceId}
            sidebarHidden={!withLeft}
            onToggleSidebar={toggleSidebar}
            setTerminalTargets={setTerminalTargets}
          />
        )}
      </div>
      <WorkspaceTerminals
        targets={
          route.name === 'workspace' && route.workspaceId === terminalTargets?.workspaceId
            ? terminalTargets
            : null
        }
      />
      <ModalHost />
      <CommandPalette />
      <div className="corner-stack">
        <UpdateNotice />
        <NotificationCards />
        <ToastViewport />
      </div>
    </>
  )
}
