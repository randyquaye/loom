import { useCloud } from '../../state/cloud'
import { useCallback, useEffect, useRef, useState } from 'react'
import type { BranchPrState, ProjectRow, WorkspaceRow } from '../../../shared/ipc-contract'
import { useDeliveryProjects } from '../../state/delivery-projects'
import { unreadCount, useNotifications } from '../../state/notifications'
import { useProjects } from '../../state/projects'
import { useUi } from '../../state/ui'
import { RemoveProjectModal } from '../modals/RemoveProjectModal'
import { BellIcon, HomeIcon, MoreIcon, PlusIcon, SearchIcon, SettingsIcon, TicketIcon } from '../ui/icons'
import { DeleteWorkspaceModal } from './DeleteWorkspaceModal'
import { DeliveryProjectCreateButton, DeliveryProjects, SidebarViewSwitcher } from './DeliveryProjects'
import { SettingsNav } from './SettingsNav'
import { RowMenu, WorkspaceItem } from './WorkspaceItem'
import './sidebar.css'

/** A project row's "⋯" trigger and its portalled actions menu. */
function ProjectActions({ project, onRemove }: { project: ProjectRow; onRemove: () => void }) {
  const [open, setOpen] = useState(false)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const close = useCallback(() => {
    setOpen(false)
    triggerRef.current?.focus()
  }, [])

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className="icon-btn row-action"
        title="Repository actions"
        aria-label={`Actions for ${project.name}`}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => {
          if (open) close()
          else setOpen(true)
        }}
      >
        <MoreIcon />
      </button>
      {open && (
        <RowMenu anchorRef={triggerRef} onClose={close} className="ws-menu">
          <button
            type="button"
            role="menuitem"
            className="list-option popover-item popover-item-danger"
            onClick={() => {
              close()
              onRemove()
            }}
          >
            Remove repository…
          </button>
        </RowMenu>
      )}
    </>
  )
}

/** gh is a subprocess per call, so badges refresh on a slow poll and when the window regains focus. */
const PR_POLL_MS = 120_000
type ProjectPrs = {
  byBranch: Record<string, BranchPrState>
  byWorkspace?: Record<string, BranchPrState | null> | undefined
}

/**
 * Open/merged PR per head branch, per project: one `gh pr list` per project rather than one per
 * workspace. Projects without a GitHub remote, or without gh, simply show plain branch icons.
 */
function useBranchPrs(targets: Array<{ projectId: string; cloud: boolean }>): Record<string, ProjectPrs> {
  const [byProject, setByProject] = useState<Record<string, ProjectPrs>>({})
  const key = JSON.stringify(targets)
  const cloudState = useCloud((state) => state.status.state)
  useEffect(() => {
    let active = true
    const ids = JSON.parse(key) as Array<{ projectId: string; cloud: boolean }>
    const refresh = () => {
      if (document.visibilityState !== 'visible') return
      void Promise.all(
        ids.map(async ({ projectId, cloud }) => {
          const result =
            cloud && cloudState !== 'connected'
              ? null
              : await window.loom.github.branchPrs(projectId, cloud).catch(() => null)
          return [
            `${projectId}:${cloud ? 'cloud' : 'mac'}`,
            result?.kind === 'ok'
              ? { byBranch: result.byBranch, byWorkspace: result.byWorkspace }
              : { byBranch: {} }
          ] as const
        })
      ).then((entries) => {
        if (active) setByProject(Object.fromEntries(entries))
      })
    }
    refresh()
    const timer = setInterval(refresh, PR_POLL_MS)
    window.addEventListener('focus', refresh)
    let settled: ReturnType<typeof setTimeout> | undefined
    const unsubscribe = window.loom.onSessionEvent(({ event }) => {
      if (event.type !== 'turn.done') return
      clearTimeout(settled)
      settled = setTimeout(refresh, 500)
    })
    return () => {
      active = false
      clearInterval(timer)
      window.removeEventListener('focus', refresh)
      unsubscribe()
      clearTimeout(settled)
    }
  }, [key, cloudState])
  return byProject
}

export function Sidebar() {
  const { projects, workspacesByProject, error, load } = useProjects()
  const {
    projects: deliveryProjects,
    loading: deliveryLoading,
    error: deliveryError,
    load: loadDelivery,
    create: createDelivery,
    link: linkDelivery,
    unlink: unlinkDelivery,
    setRetired: setDeliveryRetired
  } = useDeliveryProjects()
  // Provider detail lives in Settings; the sidebar only signals that something needs attention.
  const needsSetup = useProjects((s) => Object.values(s.statusByProvider).filter((v) => v !== 'ready').length)
  const settingsHint =
    needsSetup > 0 ? `${needsSetup} provider(s) need setup` : 'Providers, keys and default models'
  const unread = useNotifications(unreadCount)
  const route = useUi((s) => s.route)
  const view = useUi((s) => s.sidebarView)
  const setView = useUi((s) => s.setSidebarView)
  const navigate = useUi((s) => s.navigate)
  const leaveSettings = useUi((s) => s.leaveSettings)
  const openAddProject = useUi((s) => s.openAddProject)
  const openAddWorkspace = useUi((s) => s.openAddWorkspace)
  const openPalette = useUi((s) => s.openPalette)
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set())
  const [showArchived, setShowArchived] = useState<ReadonlySet<string>>(new Set())
  const [deleting, setDeleting] = useState<WorkspaceRow | null>(null)
  // Stable identity: Modal re-runs its autofocus whenever onClose changes.
  const closeDelete = useCallback(() => setDeleting(null), [])
  const deleteTarget = deleting?.bot
    ? Object.values(workspacesByProject)
        .flat()
        .find((workspace) => workspace.id === deleting.id && workspace.bot?.access === 'control')
    : deleting
  useEffect(() => {
    if (deleting !== null && !deleteTarget) closeDelete()
  }, [deleting, deleteTarget, closeDelete])
  const [removing, setRemoving] = useState<ProjectRow | null>(null)
  const closeRemove = useCallback(() => setRemoving(null), [])
  const prsByProject = useBranchPrs(
    projects.flatMap((project) => {
      const workspaces = workspacesByProject[project.id] ?? []
      return [false, true]
        .filter((cloud) => workspaces.some((workspace) => Boolean(workspace.cloud) === cloud))
        .map((cloud) => ({ projectId: project.id, cloud }))
    })
  )
  const workspacePrState = (workspace: WorkspaceRow) => {
    const prs = prsByProject[`${workspace.projectId}:${workspace.cloud ? 'cloud' : 'mac'}`]
    return prs?.byWorkspace && workspace.id in prs.byWorkspace
      ? (prs.byWorkspace[workspace.id] ?? undefined)
      : prs?.byBranch[workspace.branch]
  }

  // Stored as the collapsed set so every project, including newly added ones, starts expanded.
  const toggleCollapsed = (projectId: string) =>
    setCollapsed((prev) => {
      const next = new Set(prev)
      if (!next.delete(projectId)) next.add(projectId)
      return next
    })

  const toggleArchived = (projectId: string) =>
    setShowArchived((prev) => {
      const next = new Set(prev)
      if (!next.delete(projectId)) next.add(projectId)
      return next
    })

  useEffect(() => {
    void load()
  }, [load])
  useEffect(() => {
    if (view !== 'projects') return
    void loadDelivery()
    return window.loom.onWorkspaceState(() => {
      void loadDelivery()
    })
  }, [view, loadDelivery])

  const deliveryWorkspaces =
    view === 'projects'
      ? projects.flatMap((repository) =>
          (workspacesByProject[repository.id] ?? []).map((workspace) => ({
            id: workspace.id,
            name: workspace.name,
            repositoryName: repository.name,
            linkable:
              workspace.state === 'ready' &&
              workspace.runtime === 'machine' &&
              !workspace.archived &&
              !workspace.cloud &&
              !workspace.bot &&
              workspace.ownerId === null
          }))
        )
      : []
  const visibleRepositories = view === 'repositories' ? projects : []

  const activeWorkspaceId = route.name === 'workspace' ? route.workspaceId : null
  const selectedProjectId =
    activeWorkspaceId === null
      ? null
      : (Object.values(workspacesByProject)
          .flat()
          .find((w) => w.id === activeWorkspaceId)?.projectId ?? null)

  return (
    <>
      <aside className="sidebar glass">
        <nav className="side-nav" aria-label="Primary">
          <button
            type="button"
            className="side-foot-btn"
            title="New workspace"
            onClick={() =>
              openAddWorkspace(selectedProjectId?.startsWith('loom-bot-project:') ? null : selectedProjectId)
            }
          >
            <span className="side-foot-glyph">
              <PlusIcon />
            </span>
            <span className="grow">New</span>
          </button>
          <button
            type="button"
            className="side-foot-btn"
            data-active={route.name === 'home' || route.name === 'conversations'}
            aria-current={route.name === 'home' || route.name === 'conversations' ? 'page' : undefined}
            onClick={() => navigate({ name: 'home' })}
          >
            <span className="side-foot-glyph">
              <HomeIcon />
            </span>
            <span className="grow">Home</span>
          </button>
          <button
            type="button"
            className="side-foot-btn"
            data-active={route.name === 'tickets'}
            aria-current={route.name === 'tickets' ? 'page' : undefined}
            onClick={() => navigate({ name: 'tickets' })}
          >
            <span className="side-foot-glyph">
              <TicketIcon />
            </span>
            <span className="grow">Tickets</span>
          </button>
          <button type="button" className="side-foot-btn" title="Search" onClick={openPalette}>
            <span className="side-foot-glyph">
              <SearchIcon />
            </span>
            <span className="grow">Search</span>
          </button>
        </nav>

        <div className="side-scroll">
          {route.name === 'settings' ? (
            <SettingsNav />
          ) : (
            <>
              <div className="section-head">
                <SidebarViewSwitcher view={view} onChange={setView} />
                {view === 'projects' ? (
                  <DeliveryProjectCreateButton
                    onCreateProject={async (name) => {
                      const project = await createDelivery(name)
                      navigate({ name: 'project-coordinator', projectId: project.id })
                    }}
                  />
                ) : (
                  <button
                    className="icon-btn"
                    title="Add repository"
                    aria-label="Add repository"
                    onClick={openAddProject}
                  >
                    <PlusIcon />
                  </button>
                )}
              </div>
              {view === 'projects' &&
                (deliveryLoading && deliveryProjects.length === 0 ? (
                  <div className="side-empty" role="status">
                    Loading projects…
                  </div>
                ) : (
                  <DeliveryProjects
                    projects={deliveryProjects}
                    workspaces={deliveryWorkspaces}
                    activeWorkspaceId={activeWorkspaceId}
                    activeProjectId={route.name === 'project-coordinator' ? route.projectId : null}
                    onSetRetired={async (projectId, retired) => {
                      await setDeliveryRetired(projectId, retired)
                      const current = useUi.getState().route
                      if (
                        retired &&
                        current.name === 'project-coordinator' &&
                        current.projectId === projectId
                      ) {
                        navigate({ name: 'home' })
                      }
                    }}
                    onLinkWorkspace={linkDelivery}
                    onUnlinkWorkspace={unlinkDelivery}
                    onOpenWorkspace={(workspaceId) => navigate({ name: 'workspace', workspaceId })}
                    onOpenCoordinator={(projectId) => navigate({ name: 'project-coordinator', projectId })}
                    error={deliveryError}
                  />
                ))}
              {visibleRepositories.map((project) => {
                const workspaces = workspacesByProject[project.id] ?? []
                const live = workspaces.filter((w) => !w.archived)
                const archived = workspaces.filter((w) => w.archived)
                const archivedOpen = showArchived.has(project.id)
                const expanded = !collapsed.has(project.id)
                return (
                  <div key={project.id} className="project-block">
                    <div className="project-row" data-selected={project.id === selectedProjectId}>
                      <button
                        type="button"
                        className="project-toggle"
                        aria-expanded={expanded}
                        title={expanded ? `Collapse ${project.name}` : `Expand ${project.name}`}
                        onClick={() => toggleCollapsed(project.id)}
                      >
                        <span className="project-lead" aria-hidden="true">
                          <span className="project-glyph">{project.name.slice(0, 1).toUpperCase()}</span>
                          <span className="dropdown-caret" />
                        </span>
                        <span className="project-name">{project.name}</span>
                      </button>
                      {!project.id.startsWith('loom-bot-project:') && (
                        <button
                          className="icon-btn row-action"
                          title="New workspace"
                          aria-label={`New workspace in ${project.name}`}
                          onClick={() => openAddWorkspace(project.id)}
                        >
                          <PlusIcon />
                        </button>
                      )}
                      {!project.id.startsWith('loom-bot-project:') && (
                        <ProjectActions project={project} onRemove={() => setRemoving(project)} />
                      )}
                    </div>
                    <div className="project-workspaces" data-collapsed={!expanded}>
                      <div className="project-workspaces-inner">
                        {live.map((ws) => (
                          <WorkspaceItem
                            key={ws.id}
                            workspace={ws}
                            active={ws.id === activeWorkspaceId}
                            pr={workspacePrState(ws)}
                            onDelete={() => setDeleting(ws)}
                          />
                        ))}
                      </div>
                    </div>
                    {archived.length > 0 && (
                      <button
                        type="button"
                        className="section-label ws-archived-toggle"
                        aria-expanded={archivedOpen}
                        onClick={() => toggleArchived(project.id)}
                      >
                        <span className="dropdown-caret" aria-hidden="true" />
                        <span className="grow">Archived</span>
                        <span className="ws-archived-count">{archived.length}</span>
                      </button>
                    )}
                    {archivedOpen &&
                      archived.map((ws) => (
                        <WorkspaceItem
                          key={ws.id}
                          workspace={ws}
                          active={ws.id === activeWorkspaceId}
                          pr={workspacePrState(ws)}
                          onDelete={() => setDeleting(ws)}
                        />
                      ))}
                  </div>
                )
              })}
              {view === 'repositories' && projects.length === 0 && (
                <div className="side-empty">Add a Git repository to begin.</div>
              )}
              {view === 'repositories' && error && <div className="side-empty side-error">{error}</div>}
            </>
          )}
        </div>

        <div className="side-foot">
          <button
            className="side-foot-btn"
            data-active={route.name === 'notifications'}
            aria-current={route.name === 'notifications' ? 'page' : undefined}
            onClick={() => navigate({ name: 'notifications' })}
          >
            <span className="side-foot-glyph">
              <BellIcon />
            </span>
            <span className="grow">Notifications</span>
            {unread > 0 && (
              <span className="side-foot-count" aria-label={`${unread} unread`}>
                {unread}
              </span>
            )}
          </button>
          <button
            className="side-foot-btn"
            data-active={route.name === 'settings'}
            aria-current={route.name === 'settings' ? 'page' : undefined}
            title={settingsHint}
            onClick={() => (route.name === 'settings' ? leaveSettings() : navigate({ name: 'settings' }))}
          >
            <span className="side-foot-glyph">
              <SettingsIcon />
            </span>
            <span className="grow">Settings</span>
            {needsSetup > 0 && <span className="side-foot-dot" aria-hidden="true" />}
          </button>
        </div>
      </aside>
      {/* Outside the aside: its backdrop-filter would contain the modal's fixed overlay. */}
      {deleteTarget && <DeleteWorkspaceModal workspace={deleteTarget} onClose={closeDelete} />}
      {removing !== null && <RemoveProjectModal project={removing} onClose={closeRemove} />}
    </>
  )
}
