import { useEffect, useRef, useState, type ReactNode } from 'react'
import type { DeliveryTicket } from '../../shared/delivery-projects'
import { BranchIcon, SearchIcon } from '../components/ui/icons'
import { ProjectTranscript } from './ProjectTranscript'
import './project-tickets.css'

const GROUPS = {
  review: 'In Review',
  progress: 'In Progress',
  failed: 'Failed',
  todo: 'Todo',
  backlog: 'Backlog',
  done: 'Done'
} as const
type Group = keyof typeof GROUPS
const GROUP_ORDER = Object.keys(GROUPS) as Group[]
const GROUP_BY_STATE = {
  backlog: 'backlog',
  todo: 'todo',
  queued: 'todo',
  running: 'progress',
  returned: 'review',
  failed: 'failed',
  accepted: 'done'
} as const satisfies Record<DeliveryTicket['state'], Group>
const shortDate = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' })
const fullDate = new Intl.DateTimeFormat(undefined, { dateStyle: 'long' })
const ticketTitle = (text: string) =>
  text
    .trim()
    .split('\n', 1)[0]!
    .replace(/^#{1,6}\s+/, '')

function StatusCircle({ group }: { group: Group }) {
  return (
    <svg className="ticket-status-circle" data-group={group} viewBox="0 0 16 16" aria-hidden="true">
      {group === 'done' ? (
        <circle cx="8" cy="8" r="6.5" fill="currentColor" />
      ) : (
        <circle
          cx="8"
          cy="8"
          r="5.75"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.5"
          pathLength={8}
          strokeDasharray={group === 'backlog' ? '0.06 0.94' : undefined}
          strokeLinecap="round"
        />
      )}
      {group === 'progress' && <path d="M8 4a4 4 0 0 1 0 8Z" fill="currentColor" />}
      {group === 'review' && <path d="M8 4a4 4 0 1 1-4 4h4Z" fill="currentColor" />}
      {group === 'failed' && <circle cx="8" cy="8" r="2.5" fill="currentColor" />}
    </svg>
  )
}

function RepoPill({ name }: { name: string }) {
  return (
    <span className="ticket-repo" title={name}>
      <BranchIcon />
      <span>{name}</span>
    </span>
  )
}

function useTickets() {
  const [tickets, setTickets] = useState<DeliveryTicket[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [reload, setReload] = useState(0)
  useEffect(() => {
    let active = true
    let request = 0
    let timer: ReturnType<typeof setTimeout> | undefined
    function refresh() {
      const current = ++request
      void window.loom.deliveryProjects.tickets().then(
        (rows) => {
          if (!active || request !== current) return
          setTickets(rows)
          setError(null)
        },
        (cause: unknown) => {
          if (active && request === current) setError(`Could not load tickets: ${String(cause)}`)
        }
      )
    }
    refresh()
    const unsubscribe = window.loom.onSessionEvent(({ event }) => {
      if (event.type !== 'turn.started' && event.type !== 'turn.done' && event.type !== 'tool.result') return
      timer ??= setTimeout(() => {
        timer = undefined
        refresh()
      }, 100)
    })
    return () => {
      active = false
      clearTimeout(timer)
      unsubscribe()
    }
  }, [reload])
  return { tickets, error, retry: () => setReload((count) => count + 1) }
}

export function ProjectTickets() {
  const { tickets, error, retry } = useTickets()
  const [query, setQuery] = useState('')
  const [projectId, setProjectId] = useState('')
  const [repositoryId, setRepositoryId] = useState('')
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const trigger = useRef<HTMLButtonElement | null>(null)
  const projects = new Map((tickets ?? []).map((ticket) => [ticket.projectId, ticket.projectName]))
  const projectTickets = (tickets ?? []).filter((ticket) => !projectId || ticket.projectId === projectId)
  const repositories = new Map(
    projectTickets.flatMap(({ repositoryId, repositoryName }) =>
      repositoryId && repositoryName ? [[repositoryId, repositoryName] as const] : []
    )
  )
  const filter = repositories.has(repositoryId) ? repositoryId : ''
  const search = query.trim().toLocaleLowerCase()
  const rows = projectTickets
    .filter(
      (ticket) =>
        (!filter || ticket.repositoryId === filter) && ticket.text.toLocaleLowerCase().includes(search)
    )
    .sort((left, right) => right.createdAt - left.createdAt)
  const selected = tickets?.find((ticket) => ticket.id === selectedId)
  const predecessor = selected && tickets?.find((ticket) => ticket.id === selected.after)
  function closeTicket() {
    setSelectedId(null)
    trigger.current?.focus()
  }

  return (
    <main className="main glass">
      <div className="topbar workspace-topbar">
        <span className="grow">Tickets</span>
      </div>
      <div
        className="project-ticket-view"
        data-detail={selected !== undefined}
        onKeyDown={(event) => {
          if (event.key === 'Escape' && selected) {
            event.preventDefault()
            closeTicket()
          }
        }}
      >
        <section className="project-ticket-list" aria-label="Tickets across Projects">
          <div className="ticket-filters">
            <label className="ticket-search">
              <SearchIcon />
              <input
                className="input"
                type="search"
                aria-label="Search tickets"
                placeholder="Search tickets"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
              />
            </label>
            <select
              className="input"
              aria-label="Filter by Project"
              value={projectId}
              onChange={(event) => setProjectId(event.target.value)}
            >
              <option value="">All Projects</option>
              {[...projects]
                .sort(([, left], [, right]) => left.localeCompare(right))
                .map(([id, name]) => (
                  <option key={id} value={id}>
                    {name}
                  </option>
                ))}
            </select>
            <select
              className="input"
              aria-label="Filter by repository"
              value={filter}
              onChange={(event) => setRepositoryId(event.target.value)}
            >
              <option value="">All repositories</option>
              {[...repositories]
                .sort(([, left], [, right]) => left.localeCompare(right))
                .map(([id, name]) => (
                  <option key={id} value={id}>
                    {name}
                  </option>
                ))}
            </select>
          </div>
          <div className="ticket-groups">
            {error && (
              <p role="alert">
                {error}{' '}
                <button className="btn btn-ghost" type="button" onClick={retry}>
                  Retry
                </button>
              </p>
            )}
            {tickets === null && !error && <p role="status">Loading tickets…</p>}
            {tickets && rows.length === 0 && (
              <p>{tickets.length ? 'No tickets match these filters.' : 'No tickets yet.'}</p>
            )}
            {GROUP_ORDER.map((group) => {
              const grouped = rows.filter((row) => GROUP_BY_STATE[row.state] === group)
              if (!grouped.length) return null
              return (
                <section key={group} className="ticket-group" aria-label={GROUPS[group]}>
                  <h2>
                    {GROUPS[group]}
                    <span>{grouped.length}</span>
                  </h2>
                  <ul>
                    {grouped.map((ticket) => {
                      const title = ticketTitle(ticket.text)
                      const repository = ticket.repositoryName
                      return (
                        <li key={ticket.id}>
                          <button
                            className="ticket-row"
                            type="button"
                            aria-pressed={ticket.id === selectedId}
                            aria-label={title}
                            aria-describedby={`ticket-meta-${ticket.id}`}
                            onClick={(event) => {
                              trigger.current = event.currentTarget
                              setSelectedId(ticket.id)
                            }}
                          >
                            <StatusCircle group={group} />
                            <span className="ticket-title" title={title}>
                              {title}
                            </span>
                            <span className="ticket-project" title={ticket.projectName}>
                              {ticket.projectName}
                            </span>
                            {repository ? <RepoPill name={repository} /> : <span />}
                            <time
                              id={`ticket-meta-${ticket.id}`}
                              dateTime={new Date(ticket.createdAt).toISOString()}
                              title={`Created ${fullDate.format(ticket.createdAt)}`}
                            >
                              {shortDate.format(ticket.createdAt)}
                            </time>
                          </button>
                        </li>
                      )
                    })}
                  </ul>
                </section>
              )
            })}
          </div>
        </section>
        {selected && (
          <TicketDetail
            key={selected.id}
            ticket={selected}
            predecessor={predecessor}
            onSelect={setSelectedId}
            onClose={closeTicket}
          />
        )}
      </div>
    </main>
  )
}

function TicketDetail({
  ticket,
  predecessor,
  onSelect,
  onClose
}: {
  ticket: DeliveryTicket
  predecessor: DeliveryTicket | undefined
  onSelect: (id: string) => void
  onClose: () => void
}) {
  const [transcript, setTranscript] = useState(false)
  const group = GROUP_BY_STATE[ticket.state]
  const brief = ticket.text.trim().split('\n').slice(1).join('\n').trim()
  return (
    <aside className="ticket-detail" aria-label="Ticket details">
      <div className="ticket-detail-heading">
        <h2>{ticketTitle(ticket.text)}</h2>
        <button type="button" className="icon-btn" aria-label="Close ticket details" onClick={onClose}>
          ×
        </button>
      </div>
      {transcript && ticket.sessionId !== null ? (
        <>
          <button className="ticket-link" type="button" onClick={() => setTranscript(false)}>
            Back to ticket
          </button>
          <ProjectTranscript
            sessionId={ticket.sessionId}
            {...(ticket.workspaceId === null ? {} : { workspaceId: ticket.workspaceId })}
          />
        </>
      ) : (
        <div className="ticket-detail-body">
          <div className="ticket-detail-status">{GROUPS[group]}</div>
          <dl className="ticket-properties">
            <Property label="Project">{ticket.projectName}</Property>
            <Property label="Repository">
              {ticket.repositoryName ? <RepoPill name={ticket.repositoryName} /> : 'Unavailable'}
            </Property>
            <Property label="Workspace">{ticket.workspaceName ?? 'Unavailable'}</Property>
            {predecessor && (
              <Property label="Depends on">
                <button className="ticket-link" type="button" onClick={() => onSelect(predecessor.id)}>
                  {ticketTitle(predecessor.text)}
                </button>
              </Property>
            )}
            <Property label="Created">{fullDate.format(ticket.createdAt)}</Property>
          </dl>
          <TicketText title="Brief" text={brief} />
          <TicketText title="Acceptance criteria" text={ticket.criteria} />
          <TicketText title="Worker result" text={ticket.result} />
          <TicketText title="Acceptance evidence" text={ticket.evidence} />
          {ticket.sessionId !== null && (
            <button type="button" className="ticket-link" onClick={() => setTranscript(true)}>
              Open worker session <span aria-hidden="true">↗</span>
            </button>
          )}
        </div>
      )}
    </aside>
  )
}

function Property({ label, children }: { label: string; children: ReactNode }) {
  return (
    <>
      <dt>{label}</dt>
      <dd>{children}</dd>
    </>
  )
}

function TicketText({ title, text }: { title: string; text: string | null }) {
  if (!text) return null
  return (
    <section className="ticket-copy">
      <h3>{title}</h3>
      <p>{text}</p>
    </section>
  )
}
