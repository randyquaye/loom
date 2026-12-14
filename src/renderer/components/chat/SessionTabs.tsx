import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { SessionRow } from '../../../shared/ipc-contract'
import { MAX_SESSIONS_PER_WORKSPACE } from '../../../shared/limits'
import type { Effort } from '../../../shared/models'
import { useSessions } from '../../state/sessions'
import { SessionActivityIndicator } from '../ui/SessionActivityIndicator'
import { useUi } from '../../state/ui'
import { ContextMenu } from '../ui/ContextMenu'
import { useToasts } from '../ui/Toast'
import { RecentChats } from './RecentChats'
import { SessionInstructions } from './SessionInstructions'
import { SubagentMenu } from './SubagentMenu'
import './flow.css'

/**
 * Session tabs, same attached family as the pinned viewer tab. While the viewer
 * is showing, no session tab reads as selected; clicking any tab (including the
 * current one) returns to the chat via onSelect. An empty-string active id is
 * the compose sentinel and renders as a draft "New session" tab. Each session
 * tab carries a close button (hover or keyboard focus), which closes the session
 * without confirmation; the worktree is untouched. Right-click, Shift+F10 or the
 * menu key on a session tab opens its Instructions / Export / Fork / Close menu.
 */
export function SessionTabs({
  workspaceId,
  chatShown,
  onSelect,
  readOnly = false,
  botWorkspace = false
}: {
  workspaceId: string
  chatShown: boolean
  onSelect: () => void
  readOnly?: boolean
  botWorkspace?: boolean
}) {
  const sessions = useSessions((s) => s.sessionsByWorkspace[workspaceId]) ?? []
  const running = useSessions((s) => s.activity.bySession)
  const unread = useSessions((s) => s.unreadBySession)
  const childrenByParent = useSessions((s) => s.childrenByParent)
  const activeId = useSessions((s) => s.activeSessionByWorkspace[workspaceId] ?? null)
  const setActive = useSessions((s) => s.setActive)
  const closeSession = useSessions((s) => s.close)
  const push = useToasts((s) => s.push)
  const openNewSession = useUi((s) => s.openNewSession)
  const atCap = sessions.length >= MAX_SESSIONS_PER_WORKSPACE
  const drafting =
    !readOnly &&
    !botWorkspace &&
    (activeId === '' || (activeId === null && sessions.every((row) => !!row.parentSessionId)))
  const [menu, setMenu] = useState<{ session: SessionRow; x: number; y: number } | null>(null)
  const [instructionsSession, setInstructionsSession] = useState<SessionRow | null>(null)
  const [childMenu, setChildMenu] = useState<{
    parent: SessionRow
    anchor: HTMLElement
    keyboard: boolean
  } | null>(null)
  const hoverTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const cancelHover = useCallback(() => clearTimeout(hoverTimer.current), [])
  const closeChildren = useCallback(() => {
    clearTimeout(hoverTimer.current)
    setChildMenu(null)
  }, [])
  const leaveChildren = useCallback(() => {
    if (childMenu?.keyboard) return
    clearTimeout(hoverTimer.current)
    hoverTimer.current = setTimeout(closeChildren, 180)
  }, [childMenu?.keyboard, closeChildren])
  useEffect(() => () => clearTimeout(hoverTimer.current), [])
  const tabsRef = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    tabsRef.current?.querySelector('[role="tab"][aria-selected="true"]')?.scrollIntoView({
      block: 'nearest',
      inline: 'nearest'
    })
  }, [activeId, chatShown, sessions])
  const closeMenu = useCallback(() => setMenu(null), [])
  const closeInstructions = useCallback(() => setInstructionsSession(null), [])

  function closeTab(session: SessionRow) {
    if (readOnly || session.parentSessionId) return
    closeSession(workspaceId, session.id)
      .then(() => useUi.getState().saveComposeDraft(session.id, ''))
      .catch((err: unknown) => push(`Could not close session: ${String(err)}`, 'err'))
  }

  function exportTab(session: SessionRow) {
    window.loom.sessions
      .exportMarkdown(session.id)
      .then((path) => {
        if (path !== null) push(`Exported to ${path}`)
      })
      .catch((err: unknown) => push(`Export failed: ${String(err)}`, 'err'))
  }

  function forkTab(session: SessionRow) {
    if (readOnly || botWorkspace || session.parentSessionId) return
    window.loom.sessions
      .fork({
        workspaceId,
        backend: session.backend,
        model: session.model,
        effort: session.effort as Effort,
        sourceSessionId: session.id
      })
      .then(async (row) => {
        await useSessions.getState().load(workspaceId)
        useSessions.getState().setActive(workspaceId, row.id)
        onSelect()
        push('Forked session')
      })
      .catch((err: unknown) => push(`Fork failed: ${String(err)}`, 'err'))
  }

  return (
    <div ref={tabsRef} className="tabs session-tabs" role="tablist" aria-label="Sessions">
      {sessions
        .filter((session) => !session.parentSessionId)
        .map((session) => {
          const on = chatShown && session.id === activeId
          const isRunning = running[session.id] !== undefined
          const hasLogo =
            session.backend === 'claude' ||
            session.backend === 'codex' ||
            session.backend === 'gemini' ||
            session.backend === 'antigravity'
          const children = childrenByParent[session.id] ?? []
          const childUnread = children.some((child) => (unread[child.id]?.seq ?? 0) > 0)
          return (
            // The wrapper carries the tab chrome so the close button is a sibling, not a nested button.
            <div
              key={session.id}
              className={`tab session-tab${on ? ' tab-on' : ''}`}
              data-unread={(unread[session.id]?.seq ?? 0) > 0 || childUnread}
              data-has-subagents={children.length > 0}
              role="presentation"
              onMouseEnter={(event) => {
                cancelHover()
                if (childMenu?.keyboard) return
                const anchor = event.currentTarget
                hoverTimer.current = setTimeout(
                  () => setChildMenu({ parent: session, anchor, keyboard: false }),
                  220
                )
              }}
              onMouseLeave={leaveChildren}
              onContextMenu={(e) => {
                e.preventDefault()
                closeChildren()
                setMenu({ session, x: e.clientX, y: e.clientY })
              }}
            >
              <button
                role="tab"
                aria-selected={on}
                aria-busy={isRunning}
                aria-label={`${session.title}${unread[session.id]?.seq ? ' (unread messages)' : ''}`}
                aria-haspopup="menu"
                className="tab-main"
                title={`${session.backend} · ${session.model} · ${session.effort}`}
                onClick={() => {
                  setActive(workspaceId, session.id)
                  onSelect()
                }}
                onKeyDown={(e) => {
                  if (e.key !== 'ContextMenu' && !(e.key === 'F10' && e.shiftKey)) return
                  // Also suppresses the contextmenu event the key would fire, so the menu opens once.
                  e.preventDefault()
                  const rect = e.currentTarget.getBoundingClientRect()
                  setMenu({ session, x: rect.left, y: rect.bottom })
                }}
              >
                {isRunning && !hasLogo ? (
                  <SessionActivityIndicator />
                ) : (
                  <span
                    className="tab-backend-mark"
                    data-backend={session.backend}
                    data-running={isRunning}
                    role={isRunning ? 'img' : undefined}
                    aria-label={isRunning ? 'Session running' : undefined}
                    aria-hidden={isRunning ? undefined : true}
                    title={isRunning ? 'Session running' : undefined}
                  />
                )}
                <span className="tab-label">{session.title}</span>
              </button>
              {children.length > 0 && (
                <button
                  type="button"
                  className="tab-subagents"
                  aria-label={`Show subagents for ${session.title}`}
                  aria-haspopup="menu"
                  aria-expanded={childMenu?.parent.id === session.id}
                  data-unread={childUnread}
                  onClick={(event) => {
                    cancelHover()
                    if (childMenu?.parent.id === session.id && childMenu.keyboard) closeChildren()
                    else
                      setChildMenu({
                        parent: session,
                        anchor: event.currentTarget.parentElement!,
                        keyboard: true
                      })
                  }}
                  onKeyDown={(event) => {
                    if (event.key !== 'ArrowDown') return
                    event.preventDefault()
                    cancelHover()
                    setChildMenu({
                      parent: session,
                      anchor: event.currentTarget.parentElement!,
                      keyboard: true
                    })
                  }}
                >
                  {children.length}
                </button>
              )}
              {!readOnly && !session.parentSessionId && (
                <button
                  type="button"
                  className="tab-close"
                  aria-label={`Close ${session.title}`}
                  title="Close session"
                  onClick={() => closeTab(session)}
                >
                  ×
                </button>
              )}
            </div>
          )
        })}
      {drafting && (
        <button
          role="tab"
          aria-selected={chatShown}
          className={`tab tab-draft${chatShown ? ' tab-on' : ''}`}
          onClick={onSelect}
        >
          <span className="tab-label">New session</span>
        </button>
      )}
      {!readOnly && !botWorkspace && (
        <button
          className="tab tab-add"
          title={atCap ? 'Session limit reached' : 'New session'}
          aria-label="New session"
          disabled={atCap || drafting}
          onClick={() => {
            openNewSession(workspaceId)
            onSelect()
          }}
        >
          +
        </button>
      )}
      {!readOnly && (
        <RecentChats key={workspaceId} workspaceId={workspaceId} atCap={atCap} onSelect={onSelect} />
      )}
      {childMenu && childrenByParent[childMenu.parent.id]?.length ? (
        <SubagentMenu
          key={childMenu.parent.id}
          {...childMenu}
          onClose={closeChildren}
          onEnter={cancelHover}
          onLeave={leaveChildren}
          onSelect={onSelect}
        />
      ) : null}
      {menu !== null && (
        <ContextMenu key={`${menu.session.id}:${menu.x}:${menu.y}`} x={menu.x} y={menu.y} onClose={closeMenu}>
          {(
            [
              ['View instructions', setInstructionsSession],
              ['Export as Markdown', exportTab],
              ['Fork session', forkTab],
              ['Close session', closeTab]
            ] as const
          )
            .filter(
              ([label]) =>
                (!readOnly || label === 'View instructions') &&
                (!botWorkspace || label !== 'Fork session') &&
                (!menu.session.parentSessionId ||
                  label === 'View instructions' ||
                  label === 'Export as Markdown')
            )
            .map(([label, run]) => (
              <button
                key={label}
                type="button"
                role="menuitem"
                className="list-option popover-item"
                onClick={() => {
                  closeMenu()
                  run(menu.session)
                }}
              >
                {label}
              </button>
            ))}
        </ContextMenu>
      )}
      {instructionsSession !== null && (
        <SessionInstructions
          key={instructionsSession.id}
          sessionId={instructionsSession.id}
          onClose={closeInstructions}
        />
      )}
    </div>
  )
}
