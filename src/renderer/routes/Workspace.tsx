import { useCallback, useEffect, useLayoutEffect, useMemo, useState } from 'react'
import { Composer } from '../components/chat/Composer'
import { SubagentInspector } from '../components/chat/SubagentInspector'
import { MessageList } from '../components/chat/MessageList'
import { SessionTabs } from '../components/chat/SessionTabs'
import { FileTree } from '../components/explorer/FileTree'
import { PrStatus } from '../components/integrations/PrStatus'
import { XtermPane } from '../components/terminal/XtermPane'
import type { WorkspaceTerminalTargets } from '../components/terminal/WorkspaceTerminals'
import { Splitter } from '../components/ui/Splitter'
import { useToasts } from '../components/ui/Toast'
import { ViewerHost } from '../components/viewer/ViewerHost'
import { useFiles } from '../state/files'
import { RIGHT_DEFAULT, RIGHT_MIN, rightMax, usePanels } from '../state/panels'
import { useProjects } from '../state/projects'
import { useSessions } from '../state/sessions'
import { useUi } from '../state/ui'
import { useCloud } from '../state/cloud'
import { useWorkspacePower } from '../state/workspace-power'
import { useSubagentView } from '../state/subagent-view'
import { CloudWorkspaceBar } from '../components/cloud/CloudWorkspaceBar'
import { MAX_SESSIONS_PER_WORKSPACE } from '../../shared/limits'
import type { ChangeEntry, RepoScriptsInfo, WorkspaceState } from '../../shared/ipc-contract'

const RUN_GLYPHS = new Map([
  ['play', '▶'],
  ['terminal', '❯_'],
  ['code', '‹›'],
  ['hammer', '⚒'],
  ['flask-conical', '⚗'],
  ['test-tube', '⚗'],
  ['globe', '◎'],
  ['rocket', '↗'],
  ['zap', 'ϟ']
])

const RUN_DISABLED_TITLES: Record<Exclude<WorkspaceState, 'ready'>, string> = {
  initializing: 'Creating worktree — run actions are available when the workspace is ready',
  setting_up: 'Running setup script — run actions are available when the workspace is ready',
  error: 'Workspace setup failed — see the setup log before running actions'
}

export function Workspace({
  workspaceId,
  sidebarHidden,
  onToggleSidebar,
  setTerminalTargets
}: {
  workspaceId: string
  sidebarHidden: boolean
  onToggleSidebar(): void
  setTerminalTargets(targets: WorkspaceTerminalTargets | null): void
}) {
  const workspace = useProjects((s) =>
    Object.values(s.workspacesByProject)
      .flat()
      .find((w) => w.id === workspaceId)
  )
  const loadWorkspaces = useProjects((s) => s.loadWorkspaces)
  const readOnly = workspace?.bot?.access === 'view'
  const botWorkspace = workspace?.bot !== undefined
  const activeId = useSessions((s) => s.activeSessionByWorkspace[workspaceId] ?? null)
  const activeSession = useSessions((s) =>
    s.sessionsByWorkspace[workspaceId]?.find((row) => row.id === activeId)
  )
  const sessionReadOnly = readOnly || !!activeSession?.parentSessionId
  const { child, autoHideRight } = useSubagentView(!sidebarHidden)
  const unreadSeq = useSessions((s) => (activeId ? (s.unreadBySession[activeId]?.seq ?? 0) : 0))
  const transcriptLoaded = useSessions((s) => !!activeId && s.eventsBySession[activeId] !== undefined)
  const markRead = useSessions((s) => s.markRead)
  const events = useSessions((s) => (activeId ? s.eventsBySession[activeId] : undefined)) ?? []
  const load = useSessions((s) => s.load)
  const loadTree = useFiles((s) => s.loadTree)
  const openAt = useFiles((s) => s.openAt)
  const onFileOpen = useCallback(
    (path: string, line?: number) => void openAt(workspaceId, path, line),
    [workspaceId, openAt]
  )
  const closeViewer = useFiles((s) => s.closeViewer)
  const openPath = useFiles((s) => s.openPathByWorkspace[workspaceId] ?? null)
  const savedRightW = usePanels((s) => s.rightW)
  const maxRight = usePanels(rightMax)
  const setRightW = usePanels((s) => s.setRightW)
  const rightHidden = usePanels((s) => s.rightHidden)
  const setRightHidden = usePanels((s) => s.setRightHidden)
  const push = useToasts((s) => s.push)
  const commitPanels = usePanels((s) => s.commit)
  const pane = useUi((s) => s.workspacePane)
  const reviewing = useFiles((s) => pane === 'viewer' && s.viewerModeByWorkspace[workspaceId] === 'review')
  const viewingPr = useFiles(
    (s) => pane === 'viewer' && s.viewerModeByWorkspace[workspaceId] === 'pull-request'
  )
  const rightW = viewingPr ? Math.min(savedRightW, maxRight) : savedRightW
  const pullRequest = useFiles((s) => s.pullRequestByWorkspace[workspaceId])
  const openPullRequest = useFiles((s) => s.openPullRequest)
  const closePullRequest = useFiles((s) => s.closePullRequest)
  const loadPullRequest = useFiles((s) => s.loadPullRequest)
  const selectPullRequestFile = useFiles((s) => s.selectPullRequestFile)
  const prChanges = useMemo(
    (): ChangeEntry[] =>
      pullRequest?.result?.kind === 'ok'
        ? pullRequest.result.review.files.map((file) => ({
            path: file.path,
            status: file.status,
            staged: false,
            unstaged: false,
            additions: file.additions,
            deletions: file.deletions
          }))
        : [],
    [pullRequest?.result]
  )
  const setPane = (workspacePane: 'chat' | 'viewer' | 'terminal') => useUi.setState({ workspacePane })
  const [terminalTabs, setTerminalTabs] = useState<HTMLDivElement | null>(null)
  const [terminalBody, setTerminalBody] = useState<HTMLDivElement | null>(null)
  const [terminalDock, setTerminalDock] = useState<HTMLElement | null>(null)
  const [scripts, setScripts] = useState<{
    workspaceId: string
    actions: RepoScriptsInfo['actions']
  } | null>(null)

  const workspaceState = workspace?.state ?? 'initializing'
  const cloudState = useCloud((state) => state.status.state)
  const power = useWorkspacePower((state) => state.byWorkspace[workspaceId])
  const cloudContainer = workspace?.cloud && workspace.runtime === 'container'
  const ready =
    workspaceState === 'ready' &&
    (!workspace?.cloud || (cloudState === 'connected' && (!cloudContainer || power?.state === 'running')))
  const actions = scripts?.workspaceId === workspaceId ? scripts.actions : []
  const filesReady = workspaceState === 'ready' && (!workspace?.cloud || cloudState === 'connected')
  const projectId = workspace?.projectId
  const botId = workspace?.bot?.id
  const botSetupState = botWorkspace ? workspaceState : undefined
  const cloud = workspace?.cloud === true

  useLayoutEffect(() => {
    if (!ready || readOnly || cloud || terminalDock === null) return
    setTerminalTargets({
      workspaceId,
      dock: terminalDock,
      centerTabs: terminalTabs,
      centerBody: terminalBody
    })
    return () => setTerminalTargets(null)
  }, [workspaceId, ready, readOnly, cloud, terminalDock, terminalTabs, terminalBody, setTerminalTargets])

  useEffect(() => {
    let active = true
    const refresh = () =>
      void load(workspaceId).catch((cause: unknown) => {
        if (active) push(`Could not load conversations: ${String(cause)}`, 'err')
      })
    refresh()
    const unsubscribe = window.loom.onBotsChanged((change) => {
      if (botId === change.botId) refresh()
    })
    return () => {
      active = false
      unsubscribe()
    }
  }, [workspaceId, load, botId, botSetupState, push])

  useEffect(() => {
    const read = () => {
      if (
        activeId &&
        transcriptLoaded &&
        pane === 'chat' &&
        document.hasFocus() &&
        document.visibilityState === 'visible'
      ) {
        void markRead(activeId).catch((err: unknown) =>
          push(`Could not mark session read: ${String(err)}`, 'err')
        )
      }
    }
    read()
    window.addEventListener('focus', read)
    document.addEventListener('visibilitychange', read)
    return () => {
      window.removeEventListener('focus', read)
      document.removeEventListener('visibilitychange', read)
    }
  }, [activeId, transcriptLoaded, pane, unreadSeq, markRead, push])

  useEffect(() => {
    if (filesReady) void loadTree(workspaceId)
  }, [workspaceId, filesReady, loadTree])

  // Pushes carry only state. Re-read persisted runtime metadata once per transition so a new
  // workspace's setup log becomes available without waiting for a project reload.
  useEffect(() => {
    if (projectId === undefined || workspaceState === 'initializing') return
    void loadWorkspaces(projectId).catch((err: unknown) =>
      push(`Could not refresh workspace details: ${String(err)}`, 'err')
    )
  }, [projectId, workspaceState, loadWorkspaces, push])

  // The store receives pushed bootstrap transitions. Refresh on navigation and readiness changes;
  // ignore a response from a previous workspace or bootstrap phase.
  useEffect(() => {
    let disposed = false
    window.loom.workspaces
      .scripts(workspaceId)
      .then((info) => {
        if (!disposed) setScripts({ workspaceId, actions: info.actions })
      })
      .catch((err: unknown) => {
        if (!disposed) push(`Could not load run actions: ${String(err)}`, 'err')
      })
    return () => {
      disposed = true
    }
  }, [workspaceId, ready, push])

  // ⌘T mirrors the tab strip's +: a fresh compose tab, chat pane in front of the viewer.
  // Same guards as the button: never past the per-workspace cap, never while already drafting.
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (readOnly || botWorkspace) return
      if (e.key !== 't' || !e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return
      const store = useSessions.getState()
      const rows = store.sessionsByWorkspace[workspaceId] ?? []
      const active = store.activeSessionByWorkspace[workspaceId] ?? null
      const drafting = active === '' || (active === null && rows.every((row) => !!row.parentSessionId))
      if (drafting || rows.length >= MAX_SESSIONS_PER_WORKSPACE) return
      e.preventDefault()
      useUi.getState().openNewSession(workspaceId)
      setPane('chat')
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [workspaceId, readOnly, botWorkspace])
  return (
    <>
      <main className="main glass">
        <div className="topbar workspace-topbar">
          {viewingPr ? (
            <button
              type="button"
              className="btn btn-ghost"
              aria-label="Back"
              onClick={() => {
                const number = pullRequest?.number
                void closePullRequest(workspaceId).then(() => {
                  document
                    .querySelector<HTMLButtonElement>(`[aria-label="Open pull request #${number}"]`)
                    ?.focus()
                })
              }}
            >
              ← Back
            </button>
          ) : (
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
          <span className="grow">{workspace?.name ?? workspaceId}</span>
          {workspace?.bot && (
            <span className="settings-state">Bot · {readOnly ? 'View only' : 'Control'}</span>
          )}
          <div className="row workspace-topbar-actions">
            {!viewingPr && actions.length > 0 && (
              <div className="workspace-run-actions" role="group" aria-label="Run actions">
                {actions.map((action) => (
                  <button
                    key={action.id}
                    type="button"
                    className="btn btn-ghost workspace-run-action"
                    data-default={action.isDefault}
                    disabled={!ready || readOnly}
                    title={
                      ready
                        ? `Run ${action.id} in the terminal`
                        : workspaceState === 'ready'
                          ? 'Start the cloud workspace to run actions'
                          : RUN_DISABLED_TITLES[workspaceState]
                    }
                    onClick={() => {
                      window.loom.workspaces
                        .runAction(workspaceId, action.id)
                        .then(() => push(`Running ${action.id} in the terminal`))
                        .catch((err: unknown) => push(String(err), 'err'))
                    }}
                  >
                    <span className="workspace-run-glyph" aria-hidden="true">
                      {RUN_GLYPHS.get(action.icon?.toLowerCase() ?? '') ?? '▶'}
                    </span>
                    {action.id}
                  </button>
                ))}
              </div>
            )}
            <PrStatus
              workspaceId={workspaceId}
              ready={ready}
              selectedNumber={viewingPr ? pullRequest?.number : undefined}
              onOpen={(number) => void openPullRequest(workspaceId, number)}
            />
            {cloudContainer && (
              <CloudWorkspaceBar
                key={workspaceId}
                workspaceId={workspaceId}
                setupReady={workspaceState === 'ready'}
                setupFailed={workspaceState === 'error'}
                setupLogPath={workspace?.setupLogPath}
                readOnly={readOnly}
              />
            )}
          </div>
          <button
            type="button"
            className="icon-btn workspace-pane-toggle"
            hidden={reviewing || viewingPr}
            aria-pressed={rightHidden || autoHideRight}
            title={rightHidden || autoHideRight ? 'Show side panel' : 'Hide side panel'}
            aria-label={rightHidden || autoHideRight ? 'Show side panel' : 'Hide side panel'}
            onClick={() => {
              const hidden = rightHidden || autoHideRight
              setRightHidden(!hidden)
              if (hidden && child) usePanels.getState().setInspectorRightFor(activeId)
            }}
          >
            ◨
          </button>
        </div>
        {workspaceState !== 'ready' && !cloudContainer && (
          <div
            className="workspace-bootstrap-status"
            data-state={workspaceState}
            role="status"
            title={workspaceState === 'error' ? 'Workspace setup failed — see the setup log' : undefined}
          >
            {workspaceState === 'initializing' ? (
              'Creating workspace…'
            ) : (
              <>
                <span className="workspace-bootstrap-label">
                  {workspaceState === 'error'
                    ? 'Workspace setup failed. Setup log:'
                    : 'Setting up workspace… setup log:'}
                </span>
                {workspace?.setupLogPath ? (
                  <span className="workspace-setup-log" title={workspace.setupLogPath}>
                    {workspace.setupLogPath}
                  </span>
                ) : (
                  'unavailable'
                )}
              </>
            )}
          </div>
        )}
        <div className="tabs-row workspace-review-tabs" hidden={viewingPr}>
          <div
            ref={setTerminalTabs}
            className="tabs session-tabs term-center-tabs"
            role="tablist"
            aria-label="Expanded terminals"
          />
          {openPath !== null && (
            // The wrapper carries the tab chrome so the close button is a sibling, as on session tabs.
            <div className={`tab tab-pin${pane === 'viewer' ? ' tab-on' : ''}`} role="presentation">
              <button
                type="button"
                aria-pressed={pane === 'viewer'}
                className="tab-main"
                title={openPath}
                onClick={() => setPane('viewer')}
              >
                <span className="tab-label">
                  {openPath === '@review'
                    ? 'Session review'
                    : openPath.startsWith('@pr/')
                      ? `PR #${openPath.slice(4)}`
                      : (openPath.split('/').pop() ?? openPath)}
                </span>
              </button>
              <button
                type="button"
                className="tab-close"
                aria-label="Close file viewer"
                title="Close file"
                onClick={() => {
                  closeViewer(workspaceId)
                  setPane('chat')
                }}
              >
                ×
              </button>
            </div>
          )}
          <SessionTabs
            workspaceId={workspaceId}
            chatShown={pane === 'chat'}
            onSelect={() => setPane('chat')}
            readOnly={readOnly}
            botWorkspace={botWorkspace}
          />
        </div>
        <div
          ref={setTerminalBody}
          className="term-panel term-body term-center"
          hidden={pane !== 'terminal'}
        />
        {pane === 'terminal' ? null : pane === 'viewer' && openPath !== null ? (
          <ViewerHost workspaceId={workspaceId} />
        ) : (
          <div className="conversation-layout" data-split={!!child}>
            <div className="parent-conversation">
              <MessageList
                sessionId={activeId || undefined}
                workspaceId={workspaceId}
                events={events}
                onFileOpen={onFileOpen}
                onPrompt={(text) => useUi.getState().setDraft(text)}
                readOnly={sessionReadOnly}
              />
              {!sessionReadOnly && (!botWorkspace || !!activeId) && (
                <Composer
                  workspaceId={workspaceId}
                  sessionId={activeId === '' ? null : activeId}
                  disabled={!ready}
                />
              )}
            </div>
            {child && <SubagentInspector key={child.id} session={child} />}
          </div>
        )}
      </main>
      {/* Always mounted: the shell collapses this column to a 0px track when hidden,
          which is what lets the grid transition animate instead of snapping. */}
      <Splitter
        label="Resize side panel"
        panel="after"
        value={rightW}
        min={RIGHT_MIN}
        max={maxRight}
        defaultValue={RIGHT_DEFAULT}
        onChange={setRightW}
        onCommit={commitPanels}
      />
      <section ref={setTerminalDock} className="rightpane glass" data-pr-review={viewingPr}>
        {filesReady && (
          <>
            <FileTree
              workspaceId={workspaceId}
              entries={viewingPr ? prChanges : undefined}
              loading={viewingPr && pullRequest?.loading === true}
              error={
                viewingPr && pullRequest?.result && pullRequest.result.kind !== 'ok'
                  ? 'Pull request changes unavailable.'
                  : undefined
              }
              selectedPath={viewingPr ? pullRequest?.selectedPath : undefined}
              onSelect={viewingPr ? (path) => selectPullRequestFile(workspaceId, path) : undefined}
              onRefresh={viewingPr ? () => loadPullRequest(workspaceId, true) : undefined}
              forceChanges={viewingPr}
            />
            {cloud && ready && !readOnly && (
              <XtermPane
                cloud
                workspaceId={workspaceId}
                dock={terminalDock}
                centerTabs={terminalTabs}
                centerBody={terminalBody}
              />
            )}
          </>
        )}
      </section>
    </>
  )
}
