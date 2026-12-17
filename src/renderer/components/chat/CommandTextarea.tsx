import { useEffect, useId, useState, type ComponentPropsWithRef } from 'react'
import type { SessionCreateInput } from '../../../shared/ipc-contract'
import { supportsSlashCommands, type SlashCommand } from '../../../shared/slash-commands'

type Props = Omit<ComponentPropsWithRef<'textarea'>, 'value'> & {
  value: string
  scope: Omit<SessionCreateInput, 'title'> | null
  setText(text: string): void
}

export function CommandTextarea({ scope, setText, onKeyDown, onBlur, value: draft, ...props }: Props) {
  const listId = useId()
  const [open, setOpen] = useState(false)
  const [active, setActive] = useState(0)
  const [catalog, setCatalog] = useState<{ key: string; commands: SlashCommand[] }>()
  const { workspaceId, backend, model, effort } = scope ?? {}
  const key =
    open && /^\/[\w:.-]*$/.test(draft) && supportsSlashCommands(backend) && model
      ? JSON.stringify([workspaceId, backend, model, effort])
      : null
  useEffect(() => {
    if (key === null || !workspaceId || !backend || !model || !effort) return
    let current = true
    void window.loom.sessions
      .commands({ workspaceId, backend, model, effort })
      .catch(() => [])
      .then((commands) => {
        if (current) setCatalog({ key, commands })
      })
    return () => {
      current = false
    }
  }, [key, workspaceId, backend, model, effort])

  const matches =
    catalog?.key === key
      ? catalog.commands.filter(({ name }) => name.toLowerCase().startsWith(draft.slice(1).toLowerCase()))
      : []
  const index = matches.length > 0 ? Math.min(active, matches.length - 1) : -1
  const selected = matches[index]
  const activeId = selected === undefined ? undefined : `${listId}-${index}`
  useEffect(() => {
    if (activeId !== undefined) document.getElementById(activeId)?.scrollIntoView({ block: 'nearest' })
  }, [activeId])

  function choose(command: SlashCommand) {
    setText(`/${command.name} `)
  }

  return (
    <>
      <textarea
        {...props}
        value={draft}
        aria-controls={activeId && listId}
        aria-activedescendant={activeId}
        onChange={(event) => {
          setText(event.target.value)
          setActive(0)
          setOpen(true)
        }}
        onFocus={() => setOpen(true)}
        onBlur={(event) => {
          setOpen(false)
          onBlur?.(event)
        }}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing) return
          if (selected === undefined || event.shiftKey) return onKeyDown?.(event)
          if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            const step = event.key === 'ArrowDown' ? 1 : -1
            setActive((index + step + matches.length) % matches.length)
          } else if (event.key === 'Enter' || event.key === 'Tab') choose(selected)
          else if (event.key === 'Escape') setOpen(false)
          else return onKeyDown?.(event)
          event.preventDefault()
          event.stopPropagation()
        }}
      />
      {selected && (
        <div className="composer-attach-picker elevated">
          <div className="composer-attach-list" id={listId} role="listbox" aria-label="Slash commands">
            {matches.map((command, i) => (
              <button
                key={command.name}
                id={`${listId}-${i}`}
                type="button"
                role="option"
                aria-selected={i === index}
                tabIndex={-1}
                className="list-option composer-attach-row"
                data-active={i === index}
                title={command.description}
                onPointerDown={(event) => event.preventDefault()}
                onClick={() => choose(command)}
              >
                <span>/{command.name}</span>
                <span className="composer-attach-path">{command.argumentHint ?? command.description}</span>
              </button>
            ))}
          </div>
        </div>
      )}
    </>
  )
}
