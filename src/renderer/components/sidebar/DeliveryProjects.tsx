import { useCallback, useId, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { Field } from '../ui/Field'
import { BranchIcon, MoreIcon, PlusIcon } from '../ui/icons'
import { Modal } from '../ui/Modal'
import { useToasts } from '../ui/Toast'
import { RowMenu } from './WorkspaceItem'
import './delivery-projects.css'

export type SidebarView = 'repositories' | 'projects'

const VIEW_LABELS = {
  repositories: 'Repositories',
  projects: 'Projects'
} satisfies Record<SidebarView, string>
const VIEWS: readonly SidebarView[] = ['repositories', 'projects']

export function SidebarViewSwitcher({
  view,
  onChange
}: {
  view: SidebarView
  onChange: (view: SidebarView) => void
}) {
  const [open, setOpen] = useState(false)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const close = useCallback(() => {
    setOpen(false)
    triggerRef.current?.focus()
  }, [])

  return (
    <div className="grow">
      <button
        ref={triggerRef}
        type="button"
        className="section-label project-view-trigger"
        aria-haspopup="menu"
        aria-expanded={open}
        title="Switch sidebar view"
        onClick={() => (open ? close() : setOpen(true))}
      >
        {VIEW_LABELS[view]}
        <span className="dropdown-caret" aria-hidden="true" />
      </button>
      {open && (
        <RowMenu anchorRef={triggerRef} onClose={close} className="ws-menu">
          {VIEWS.map((option) => (
            <button
              key={option}
              type="button"
              role="menuitem"
              aria-current={option === view ? 'true' : undefined}
              className="list-option popover-item"
              onClick={() => {
                close()
                onChange(option)
              }}
            >
              <span className="grow">{VIEW_LABELS[option]}</span>
              {option === view && (
                <span className="dropdown-check" aria-hidden="true">
                  ✓
                </span>
              )}
            </button>
          ))}
        </RowMenu>
      )}
    </div>
  )
}

interface ProjectGroup {
  id: string
  name: string
  workspaceIds: readonly string[]
  retiredAt: number | null
}

export interface DeliveryWorkspaceItem {
  id: string
  name: string
  repositoryName: string
  linkable?: boolean
}

interface DeliveryProjectsProps {
  projects: readonly ProjectGroup[]
  workspaces: readonly DeliveryWorkspaceItem[]
  activeWorkspaceId: string | null
  activeProjectId: string | null
  onSetRetired: (projectId: string, retired: boolean) => Promise<unknown>
  onLinkWorkspace: (projectId: string, workspaceId: string) => Promise<unknown>
  onUnlinkWorkspace?: (projectId: string, workspaceId: string) => Promise<unknown>
  onOpenWorkspace: (workspaceId: string) => void
  onOpenCoordinator: (projectId: string) => void
  error?: string | null
}

export function DeliveryProjects({
  projects,
  workspaces,
  activeWorkspaceId,
  activeProjectId,
  onSetRetired,
  onLinkWorkspace,
  onUnlinkWorkspace,
  onOpenWorkspace,
  onOpenCoordinator,
  error
}: DeliveryProjectsProps) {
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set())
  const [archiveOpen, setArchiveOpen] = useState(false)
  const [linking, setLinking] = useState<ProjectGroup | null>(null)
  const closeLink = useCallback(() => setLinking(null), [])
  const workspaceById = new Map(workspaces.map((workspace) => [workspace.id, workspace]))
  const linkTarget = projects.find((project) => project.id === linking?.id)

  function toggle(id: string) {
    setCollapsed((current) => {
      const next = new Set(current)
      if (!next.delete(id)) next.add(id)
      return next
    })
  }

  function renderProject(project: ProjectGroup) {
    const activeCoordinator = activeProjectId === project.id
    const retired = project.retiredAt !== null
    const expanded = !collapsed.has(project.id)
    return (
      <div className="project-block" key={project.id}>
        <div
          className="project-row"
          data-selected={activeCoordinator || project.workspaceIds.includes(activeWorkspaceId ?? '')}
        >
          <button
            type="button"
            className="project-toggle"
            aria-expanded={expanded}
            onClick={() => toggle(project.id)}
          >
            <span className="project-lead" aria-hidden="true">
              <span className="project-glyph">{project.name.slice(0, 1).toUpperCase()}</span>
              <span className="dropdown-caret" />
            </span>
            <span className="project-name">{project.name}</span>
          </button>
          {!retired && (
            <button
              type="button"
              className="icon-btn row-action"
              title="Link workspace"
              aria-label={`Link workspace to ${project.name}`}
              onClick={() => setLinking(project)}
            >
              <PlusIcon />
            </button>
          )}
          <ProjectLifecycleMenu project={project} onSetRetired={onSetRetired} />
        </div>
        <div className="project-workspaces" data-collapsed={!expanded} inert={!expanded}>
          <div className="project-workspaces-inner">
            <div className="ws-item project-workspace">
              <button
                type="button"
                className="ws-row"
                data-active={activeCoordinator}
                aria-current={activeCoordinator ? 'page' : undefined}
                aria-label={`Open Coordinator for ${project.name}`}
                onClick={() => onOpenCoordinator(project.id)}
              >
                <span className="ws-icon">
                  <CoordinatorIcon />
                </span>
                <span className="ws-name">Coordinator</span>
              </button>
            </div>
            {project.workspaceIds.map((id) => {
              const workspace = workspaceById.get(id)
              return workspace === undefined ? null : (
                <LinkedWorkspace
                  key={id}
                  workspace={workspace}
                  active={activeWorkspaceId === id}
                  onOpen={() => onOpenWorkspace(id)}
                  onUnlink={
                    !retired && onUnlinkWorkspace ? () => onUnlinkWorkspace(project.id, id) : undefined
                  }
                />
              )
            })}
          </div>
        </div>
      </div>
    )
  }

  const archived = projects.filter(({ retiredAt }) => retiredAt !== null)
  return (
    <>
      {projects.filter(({ retiredAt }) => retiredAt === null).map(renderProject)}
      {archived.length > 0 && (
        <>
          <button
            type="button"
            className="section-label ws-archived-toggle"
            aria-expanded={archiveOpen}
            onClick={() => setArchiveOpen((open) => !open)}
          >
            <span className="dropdown-caret" aria-hidden="true" />
            <span className="grow">Archived</span>
            <span className="ws-archived-count">{archived.length}</span>
          </button>
          {archiveOpen && archived.map(renderProject)}
        </>
      )}
      {projects.length === 0 && !error && <div className="side-empty">No projects yet.</div>}
      {error && (
        <div className="side-empty side-error" role="alert">
          {error}
        </div>
      )}
      {linkTarget && (
        <LinkWorkspaceDialog
          project={linkTarget}
          workspaces={workspaces}
          onLink={onLinkWorkspace}
          onClose={closeLink}
        />
      )}
    </>
  )
}

function ProjectLifecycleMenu({
  project,
  onSetRetired
}: Pick<DeliveryProjectsProps, 'onSetRetired'> & {
  project: ProjectGroup
}) {
  const trigger = useRef<HTMLButtonElement>(null)
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const push = useToasts((state) => state.push)
  const close = useCallback(() => {
    setOpen(false)
    trigger.current?.focus()
  }, [])
  const retire = project.retiredAt === null
  const action = retire ? 'Retire' : 'Reopen'
  return (
    <>
      <button
        ref={trigger}
        className="icon-btn row-action"
        type="button"
        disabled={busy}
        aria-label={`Actions for ${project.name}`}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => (open ? close() : setOpen(true))}
      >
        <MoreIcon />
      </button>
      {open && (
        <RowMenu anchorRef={trigger} onClose={close} className="ws-menu">
          <button
            type="button"
            role="menuitem"
            className="list-option popover-item"
            onClick={() => {
              close()
              setBusy(true)
              void onSetRetired(project.id, retire)
                .catch((cause: unknown) =>
                  push(`Could not ${action.toLowerCase()} Project: ${String(cause)}`, 'err')
                )
                .finally(() => setBusy(false))
            }}
          >
            {action}
          </button>
        </RowMenu>
      )}
    </>
  )
}

function CoordinatorIcon() {
  return (
    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" aria-hidden="true">
      <circle cx="8" cy="8" r="6" />
      <path d="m6.6 6.6 4.1-1.3-1.3 4.1-4.1 1.3z" strokeLinejoin="round" />
    </svg>
  )
}

function LinkedWorkspace({
  workspace,
  active,
  onOpen,
  onUnlink
}: {
  workspace: DeliveryWorkspaceItem
  active: boolean
  onOpen: () => void
  onUnlink: (() => Promise<unknown>) | undefined
}) {
  const [menu, setMenu] = useState(false)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const push = useToasts((state) => state.push)
  const close = useCallback(() => {
    setMenu(false)
    triggerRef.current?.focus()
  }, [])

  return (
    <div className="ws-item project-workspace" data-menu={menu} data-actions={onUnlink !== undefined}>
      <button
        type="button"
        className="ws-row"
        data-active={active}
        aria-current={active ? 'page' : undefined}
        title={workspace.name}
        onClick={onOpen}
      >
        <span className="ws-icon">
          <BranchIcon />
        </span>
        <span className="ws-name">{workspace.name}</span>
        <span className="project-workspace-repository" title={workspace.repositoryName}>
          {workspace.repositoryName}
        </span>
      </button>
      {onUnlink && (
        <div className="popover-wrap ws-more-wrap">
          <button
            ref={triggerRef}
            type="button"
            className="icon-btn ws-more"
            aria-label={`Actions for ${workspace.name}`}
            aria-haspopup="menu"
            aria-expanded={menu}
            onClick={() => (menu ? close() : setMenu(true))}
          >
            <MoreIcon />
          </button>
          {menu && (
            <RowMenu anchorRef={triggerRef} onClose={close} className="ws-menu">
              <button
                type="button"
                role="menuitem"
                className="list-option popover-item"
                onClick={() => {
                  close()
                  void onUnlink().catch((cause: unknown) =>
                    push(`Could not unlink workspace: ${String(cause)}`, 'err')
                  )
                }}
              >
                Unlink workspace
              </button>
            </RowMenu>
          )}
        </div>
      )}
    </div>
  )
}

export function DeliveryProjectCreateButton({
  onCreateProject
}: {
  onCreateProject: (name: string) => Promise<unknown>
}) {
  const [open, setOpen] = useState(false)
  const close = useCallback(() => setOpen(false), [])

  return (
    <>
      <button
        type="button"
        className="icon-btn"
        title="New project"
        aria-label="New project"
        onClick={() => setOpen(true)}
      >
        <PlusIcon />
      </button>
      {open && <DeliveryProjectCreateDialog onCreateProject={onCreateProject} onClose={close} />}
    </>
  )
}

export function DeliveryProjectCreateDialog({
  onCreateProject,
  onClose
}: {
  onCreateProject: (name: string) => Promise<unknown>
  onClose: () => void
}) {
  const [name, setName] = useState('')

  return (
    <ProjectDialog
      title="New project"
      action="Create project"
      ready={name.trim() !== ''}
      onSubmit={() => onCreateProject(name.trim())}
      onClose={onClose}
    >
      <Field label="Name">
        <input className="input" value={name} maxLength={80} onChange={(e) => setName(e.target.value)} />
      </Field>
    </ProjectDialog>
  )
}

function LinkWorkspaceDialog({
  project,
  workspaces,
  onLink,
  onClose
}: {
  project: ProjectGroup
  workspaces: readonly DeliveryWorkspaceItem[]
  onLink: (projectId: string, workspaceId: string) => Promise<unknown>
  onClose: () => void
}) {
  const [selectedId, setSelectedId] = useState('')
  const choices = workspaces.filter(
    (workspace) => workspace.linkable !== false && !project.workspaceIds.includes(workspace.id)
  )
  const workspaceId = choices.find((workspace) => workspace.id === selectedId)?.id ?? choices[0]?.id ?? ''
  return (
    <ProjectDialog
      title={`Link workspace to ${project.name}`}
      action="Link workspace"
      ready={workspaceId !== ''}
      onSubmit={() => onLink(project.id, workspaceId)}
      onClose={onClose}
    >
      {choices.length === 0 ? (
        <p>No available workspaces to link.</p>
      ) : (
        <Field label="Workspace">
          <select
            className="input"
            value={workspaceId}
            onChange={(event) => setSelectedId(event.target.value)}
          >
            {choices.map((workspace) => (
              <option key={workspace.id} value={workspace.id}>
                {workspace.repositoryName} / {workspace.name}
              </option>
            ))}
          </select>
        </Field>
      )}
    </ProjectDialog>
  )
}

function ProjectDialog({
  title,
  action,
  ready,
  onSubmit,
  onClose,
  children
}: {
  title: string
  action: string
  ready: boolean
  onSubmit: () => Promise<unknown>
  onClose: () => void
  children: ReactNode
}) {
  const formId = useId()
  const pending = useRef(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const close = useCallback(() => {
    if (!pending.current) onClose()
  }, [onClose])

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!ready || pending.current) return
    pending.current = true
    setBusy(true)
    setError(null)
    try {
      await onSubmit()
      onClose()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      pending.current = false
      setBusy(false)
    }
  }

  return createPortal(
    <Modal
      open
      title={title}
      onClose={close}
      footer={
        <>
          <button type="button" className="btn btn-ghost" disabled={busy} onClick={close}>
            Cancel
          </button>
          <button type="submit" form={formId} className="btn btn-primary" disabled={!ready || busy}>
            {action}
          </button>
        </>
      }
    >
      <form id={formId} onSubmit={(event) => void submit(event)} aria-busy={busy}>
        {children}
        {error && (
          <p className="side-error" role="alert">
            {error}
          </p>
        )}
      </form>
    </Modal>,
    document.body
  )
}
