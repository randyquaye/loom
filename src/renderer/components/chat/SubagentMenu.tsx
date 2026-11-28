import { useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { SessionRow } from '../../../shared/ipc-contract'
import { useSessions } from '../../state/sessions'
import { Popover } from '../ui/Popover'
import { clampInWindow } from '../ui/anchor'
import { SubagentStatus } from './SubagentIdentity'

export function SubagentMenu({
  parent,
  anchor,
  keyboard,
  onClose,
  onEnter,
  onLeave,
  onSelect
}: {
  parent: SessionRow
  anchor: HTMLElement
  keyboard: boolean
  onClose: () => void
  onEnter: () => void
  onLeave: () => void
  onSelect: () => void
}) {
  const children = useSessions((s) => s.childrenByParent[parent.id]) ?? []
  const selected = useSessions((s) => s.inspectedChildByParent[parent.id])
  const unread = useSessions((s) => s.unreadBySession)
  const anchorRef = useRef<HTMLElement | null>(anchor)
  const [position, setPosition] = useState({ left: 0, top: 0, maxHeight: 0 })
  useLayoutEffect(() => {
    const place = () => {
      const rect = anchor.getBoundingClientRect()
      const next = {
        left: clampInWindow(rect.left, 320, window.innerWidth),
        top: rect.bottom + 4,
        maxHeight: Math.max(100, window.innerHeight - rect.bottom - 20)
      }
      setPosition((before) =>
        before.left === next.left && before.top === next.top && before.maxHeight === next.maxHeight
          ? before
          : next
      )
    }
    place()
    window.addEventListener('resize', place)
    document.addEventListener('scroll', place, true)
    return () => {
      window.removeEventListener('resize', place)
      document.removeEventListener('scroll', place, true)
    }
  }, [anchor])

  return createPortal(
    <div
      className="popover-wrap subagent-menu-anchor"
      style={position}
      onMouseEnter={onEnter}
      onMouseLeave={onLeave}
    >
      <Popover
        open
        onClose={onClose}
        anchorRef={anchorRef}
        autoFocus={keyboard}
        ariaLabel={`Subagents of ${parent.title}`}
        className="subagent-menu"
      >
        {children.map((child) => (
          <button
            key={child.id}
            role="menuitem"
            type="button"
            className="list-option popover-item"
            data-selected={selected === child.id}
            data-unread={(unread[child.id]?.seq ?? 0) > 0}
            onClick={() => {
              useSessions.getState().setActive(parent.workspaceId, parent.id)
              useSessions.getState().inspectChild(parent.id, child.id)
              onClose()
              onSelect()
            }}
          >
            <span className="tab-backend-mark" data-backend={child.backend} aria-label={child.backend} />
            <span className="grow subagent-menu-title">{child.title}</span>
            <SubagentStatus sessionId={child.id} />
          </button>
        ))}
      </Popover>
    </div>,
    document.body
  )
}
