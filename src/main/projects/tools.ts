import { createHash, randomBytes, randomUUID } from 'node:crypto'
import type Database from 'better-sqlite3'
import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { HTTPException } from 'hono/http-exception'
import { z } from 'zod'
import type { DeliveryTicket } from '../../shared/delivery-projects'
import type { AgentEvent } from '../../shared/events'
import type { ProjectRow } from '../../shared/ipc-contract'
import { BACKEND_IDS, EFFORTS, type BackendId, type Effort } from '../../shared/models'
import { getBackend } from '../agents/registry'
import { getProjectOrThrow, repoPathTaken } from '../db/repos/projects'
import { getWorkspace, getWorkspaceOrThrow } from '../db/repos/workspaces'
import { assertSafeBaseRef } from '../git/baseref'
import { deleteOwnedRepo, initEmptyRepo } from '../git/projects'
import { git } from '../git/run'
import { closeSessionRow, createSession } from '../sessions/service'
import { announceWorkspace, createWorkspace } from '../workspace/bootstrap'
import { assertValidWorkspaceName } from '../workspace/name'
import { getDeliveryProjectByCoordinator, getDeliveryProjectOrThrow, linkDeliveryWorkspace } from './store'

const textField = (limit: number) => z.string().trim().min(1).max(limit)
const ticketFields = {
  id: z.uuid(),
  workspaceId: textField(128),
  text: textField(64_000),
  criteria: textField(8_000),
  after: z.uuid().optional()
}
const commandSchema = z.discriminatedUnion('operation', [
  z.strictObject({ operation: z.literal('list') }),
  z.strictObject({
    operation: z.literal('plan'),
    ...ticketFields,
    state: z.enum(['backlog', 'todo']).default('backlog')
  }),
  z.strictObject({ operation: z.literal('start'), ticketId: z.uuid() }),
  z.strictObject({
    operation: z.literal('dispatch'),
    ...ticketFields,
    backend: z.enum(BACKEND_IDS).optional(),
    model: textField(200).optional(),
    effort: z.enum(EFFORTS).optional()
  }),
  z.strictObject({ operation: z.literal('accept'), ticketId: z.uuid(), evidence: textField(8_000) }),
  z.strictObject({
    operation: z.literal('create-repository'),
    id: z.uuid(),
    name: textField(64),
    workspaceName: textField(41)
  }),
  z.strictObject({
    operation: z.literal('create-workspace'),
    id: z.uuid(),
    repositoryId: textField(128),
    name: textField(200),
    baseRef: textField(256)
  })
])

type Command = z.infer<typeof commandSchema>
type Dispatch = Extract<Command, { operation: 'dispatch' }>
type Plan = Extract<Command, { operation: 'plan' }>
type ProvisionWorkspace = Extract<Command, { operation: 'create-repository' | 'create-workspace' }>

interface Coordinator {
  id: string
  project_id: string
  backend: BackendId
  model: string
  effort: Effort
}

interface Ticket {
  id: string
  project_id: string
  workspace_id: string | null
  session_id: string | null
  after_id: string | null
  digest: string
  text: string
  criteria: string
  state: DeliveryTicket['state']
  prompt_id: string | null
  turn_id: string | null
  result: string | null
  evidence: string | null
  created_at: number
}

interface WorkspaceOperation {
  project_id: string
  repository_id: string
  workspace_id: string
  digest: string
  state: 'preparing' | 'created' | 'failed'
  error: string | null
}

type TicketWithTarget = Ticket & {
  project_name: string
  workspace_name: string | null
  repository_id: string | null
  repository_name: string | null
}

interface Options {
  db: Database.Database
  dataRoot: string
  url: string
  active(sessionId: string): boolean
  launch(sessionId: string, text: string, operationId: string): Promise<void>
  notify?(sessionId: string, text: string, messageId: string): Promise<void>
}

const RESULT_PREFIX = 'project-ticket-result:'
const DISPATCH_SUFFIX = ':project-dispatch'
const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error))
const fingerprint = (command: Command): string =>
  createHash('sha256').update(JSON.stringify(command)).digest('hex')

const TICKETS_WITH_TARGET = `SELECT t.*, p.name AS project_name, w.name AS workspace_name,
  r.id AS repository_id, r.name AS repository_name
  FROM delivery_project_tickets t
  JOIN delivery_projects p ON p.id = t.project_id
  LEFT JOIN workspaces w ON w.id = t.workspace_id
  LEFT JOIN projects r ON r.id = w.project_id`

function ticketView(ticket: TicketWithTarget): DeliveryTicket {
  return {
    id: ticket.id,
    projectId: ticket.project_id,
    projectName: ticket.project_name,
    workspaceId: ticket.workspace_id,
    workspaceName: ticket.workspace_name,
    repositoryId: ticket.repository_id,
    repositoryName: ticket.repository_name,
    sessionId: ticket.session_id,
    after: ticket.after_id,
    text: ticket.text,
    criteria: ticket.criteria,
    createdAt: ticket.created_at,
    state: ticket.state,
    result: ticket.result,
    evidence: ticket.evidence
  }
}

export function listDeliveryTickets(db: Database.Database, projectId?: string): DeliveryTicket[] {
  const scope = projectId === undefined ? '' : 'WHERE t.project_id = ?'
  const tickets = db
    .prepare(`${TICKETS_WITH_TARGET} ${scope} ORDER BY t.created_at, t.id`)
    .all(...(projectId === undefined ? [] : [projectId])) as TicketWithTarget[]
  return tickets.map(ticketView)
}

/** Run before restoring the session queues. An uncertain Project dispatch cannot be replayed. */
export function recoverInterruptedProjectDispatches(db: Database.Database): void {
  db.transaction(() => {
    const dispatchIds = 'SELECT id || ? FROM delivery_project_tickets'
    db.prepare(`DELETE FROM queued_messages WHERE id IN (${dispatchIds})`).run(DISPATCH_SUFFIX)
    db.prepare(`DELETE FROM pending_deliveries WHERE id IN (${dispatchIds})`).run(DISPATCH_SUFFIX)
    db.prepare(
      `UPDATE delivery_project_tickets SET state = 'failed', result = ?
      WHERE state IN ('queued','running')`
    ).run('Loom restarted. Inspect the worker workspace before dispatching again.')
  })()
}

async function workerModel(coordinator: Coordinator, command: Dispatch) {
  const backend = command.backend ?? coordinator.backend
  if (backend === coordinator.backend && command.model === undefined && command.effort === undefined) {
    return { backend, model: coordinator.model, effort: coordinator.effort }
  }
  const provider = getBackend(backend)
  if (!provider) throw new Error(`The ${backend} backend is unavailable.`)
  const models = await provider.listModels()
  const requestedModel = command.model ?? (backend === coordinator.backend ? coordinator.model : undefined)
  const model = requestedModel === undefined ? models[0] : models.find((entry) => entry.id === requestedModel)
  if (!model) throw new Error('The requested worker model is unavailable.')
  const effort =
    command.effort ?? (model.efforts.includes(coordinator.effort) ? coordinator.effort : model.efforts[0])
  if (!effort || !model.efforts.includes(effort))
    throw new Error('The worker model does not support that effort.')
  return { backend, model: model.id, effort }
}

export function createProjectTools({ db, dataRoot, url, active, launch, notify }: Options) {
  const tokens = new Map<string, string>()
  const handedOff = new Map<string, string>()
  let flushing = false
  let flushAgain = false

  const ticketById = db.prepare<[string], TicketWithTarget>(`${TICKETS_WITH_TARGET} WHERE t.id = ?`)
  const workspaceOperationById = db.prepare(
    'SELECT * FROM delivery_project_workspace_operations WHERE id = ?'
  )
  const coordinatorByProject = db.prepare(`
    SELECT s.id, p.id AS project_id, s.backend, s.model, s.effort
    FROM delivery_projects p JOIN sessions s ON s.workspace_id = p.coordinator_workspace_id
    JOIN workspaces w ON w.id = s.workspace_id
    WHERE p.id = ? AND p.retired_at IS NULL AND s.closed_at IS NULL AND s.parent_session_id IS NULL
      AND w.archived = 0 AND w.state = 'ready'
    ORDER BY s.created_at DESC, s.id DESC LIMIT 1`)

  function coordinator(sessionId: string): Coordinator | undefined {
    const row = db.prepare('SELECT workspace_id FROM sessions WHERE id = ?').get(sessionId) as
      { workspace_id: string } | undefined
    if (!row) return undefined
    const project = getDeliveryProjectByCoordinator(db, row.workspace_id)
    if (!project) return undefined
    const current = coordinatorByProject.get(project.id) as Coordinator | undefined
    return current?.id === sessionId ? current : undefined
  }

  function requireCoordinator(sessionId: string): Coordinator {
    const current = coordinator(sessionId)
    if (!current || !active(sessionId)) {
      throw new HTTPException(403, { message: 'An active Project Coordinator session is required.' })
    }
    return current
  }

  function unchanged(previous: { project_id: string; digest: string }, projectId: string, digest: string) {
    if (previous.project_id !== projectId || previous.digest !== digest) {
      throw new HTTPException(409, { message: 'The operation ID has already been used.' })
    }
  }

  function linkedRepository(projectId: string, repositoryId: string): void {
    const linked = db
      .prepare(
        `
      SELECT 1 FROM delivery_project_workspaces link JOIN workspaces w ON w.id = link.workspace_id
      WHERE link.project_id = ? AND w.project_id = ? AND w.owner_id IS NULL AND w.runtime = 'machine'
        AND w.archived = 0`
      )
      .get(projectId, repositoryId)
    if (!linked) throw new HTTPException(403, { message: 'Link a workspace in this repository first.' })
  }

  function list(projectId: string) {
    const project = getDeliveryProjectOrThrow(db, projectId)
    const workspaces = db
      .prepare(
        `
      SELECT w.id, w.name, w.branch, w.state, w.archived,
        r.id AS repositoryId, r.name AS repositoryName
      FROM delivery_project_workspaces link JOIN workspaces w ON w.id = link.workspace_id
      JOIN projects r ON r.id = w.project_id
      WHERE link.project_id = ? ORDER BY link.linked_at, w.id`
      )
      .all(projectId)
    return { project, workspaces, tickets: listDeliveryTickets(db, projectId) }
  }

  function ticketReceipt(ticket: Ticket) {
    return { ticketId: ticket.id, sessionId: ticket.session_id, receipt: 'stored' }
  }

  function canStartPlan(ticket: Ticket) {
    return ticket.state === 'backlog' || ticket.state === 'todo'
  }

  function plan(projectId: string, command: Plan) {
    const digest = fingerprint(command)
    const previous = ticketById.get(command.id)
    if (previous) {
      unchanged(previous, projectId, digest)
      return ticketView(previous)
    }
    if (!getDeliveryProjectOrThrow(db, projectId).workspaceIds.includes(command.workspaceId)) {
      throw new HTTPException(403, { message: 'This workspace is outside the Project.' })
    }
    if (command.after && (ticketById.get(command.after) as Ticket | undefined)?.project_id !== projectId) {
      throw new HTTPException(404, { message: 'Predecessor ticket not found in this Project.' })
    }
    db.prepare(
      `INSERT INTO delivery_project_tickets
      (id, project_id, workspace_id, after_id, digest, text, criteria, state, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      command.id,
      projectId,
      command.workspaceId,
      command.after ?? null,
      digest,
      command.text,
      command.criteria,
      command.state,
      Date.now()
    )
    return ticketView(ticketById.get(command.id)!)
  }

  async function start(source: Coordinator, ticketId: string) {
    const ticket = ticketById.get(ticketId)
    if (ticket?.project_id !== source.project_id) {
      throw new HTTPException(404, { message: 'Project ticket not found.' })
    }
    if (!canStartPlan(ticket)) return ticketReceipt(ticket)
    if (ticket.workspace_id === null)
      throw new HTTPException(409, { message: 'Ticket workspace is unavailable.' })
    return dispatch(
      source,
      {
        operation: 'dispatch',
        id: ticket.id,
        workspaceId: ticket.workspace_id,
        text: ticket.text,
        criteria: ticket.criteria,
        ...(ticket.after_id === null ? {} : { after: ticket.after_id })
      },
      true
    )
  }

  async function dispatch(source: Coordinator, command: Dispatch, fromPlan = false) {
    const projectId = source.project_id
    const digest = fingerprint(command)
    function replay(ticket: Ticket | undefined) {
      if (!ticket) return false
      if (!fromPlan) unchanged(ticket, projectId, digest)
      return !fromPlan || !canStartPlan(ticket)
    }
    const previous = ticketById.get(command.id) as Ticket | undefined
    if (previous && replay(previous)) return ticketReceipt(previous)
    const model = await workerModel(source, command)
    requireCoordinator(source.id)
    const reserved = db.transaction(() => {
      const latest = ticketById.get(command.id) as Ticket | undefined
      if (latest && replay(latest)) return { ticket: latest, worker: null }
      const project = getDeliveryProjectOrThrow(db, projectId)
      if (!project.workspaceIds.includes(command.workspaceId)) {
        throw new HTTPException(403, { message: 'This workspace is outside the Project.' })
      }
      const workspace = getWorkspaceOrThrow(db, command.workspaceId)
      if (
        workspace.archived ||
        workspace.ownerId !== null ||
        workspace.runtime !== 'machine' ||
        workspace.state !== 'ready'
      ) {
        throw new HTTPException(409, { message: 'This workspace is unavailable for a Project ticket.' })
      }
      if (command.after) {
        const predecessor = ticketById.get(command.after) as Ticket | undefined
        if (predecessor?.project_id !== projectId || predecessor.state !== 'accepted') {
          throw new HTTPException(409, {
            message: 'Accept the predecessor ticket before dispatching this one.'
          })
        }
      }
      if (
        db
          .prepare(
            `SELECT 1 FROM delivery_project_tickets WHERE workspace_id = ? AND state IN ('queued','running')`
          )
          .get(workspace.id)
      ) {
        throw new HTTPException(409, { message: 'A write ticket already holds this workspace.' })
      }
      const openSessions = db
        .prepare('SELECT id FROM sessions WHERE workspace_id = ? AND closed_at IS NULL')
        .all(workspace.id) as Array<{ id: string }>
      if (openSessions.some(({ id }) => active(id))) {
        throw new HTTPException(409, { message: 'A session is already active in this workspace.' })
      }
      const title = command.text.split('\n')[0]!.slice(0, 100)
      const worker = createSession(db, { ...model, title, workspaceId: workspace.id })
      if (latest) {
        db.prepare("UPDATE delivery_project_tickets SET session_id = ?, state = 'queued' WHERE id = ?").run(
          worker.id,
          command.id
        )
      } else
        db.prepare(
          `
        INSERT INTO delivery_project_tickets
          (id, project_id, workspace_id, session_id, after_id, digest, text, criteria, state, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?)`
        ).run(
          command.id,
          projectId,
          workspace.id,
          worker.id,
          command.after ?? null,
          digest,
          command.text,
          command.criteria,
          Date.now()
        )
      return { ticket: ticketById.get(command.id) as Ticket, worker }
    })()
    if (reserved.worker) {
      const brief = `Project ticket ${command.id}\n\n${command.text}\n\nAcceptance criteria\n${command.criteria}\n\nReport the outcome and evidence in this session.`
      const messageId = `${command.id}${DISPATCH_SUFFIX}`
      void launch(reserved.worker.id, brief, messageId).catch((error: unknown) => {
        if (!db.open) return
        db.transaction(() => {
          db.prepare(
            `UPDATE delivery_project_tickets SET state = 'failed', result = ?
             WHERE id = ? AND state IN ('queued','running')`
          ).run(messageOf(error).slice(0, 12_000), command.id)
          db.prepare('DELETE FROM pending_deliveries WHERE id = ?').run(messageId)
        })()
        flush()
      })
    }
    return ticketReceipt(reserved.ticket)
  }

  function accept(projectId: string, ticketId: string, evidence: string) {
    const ticket = ticketById.get(ticketId)
    if (ticket?.project_id !== projectId)
      throw new HTTPException(404, { message: 'Project ticket not found.' })
    if (ticket.state === 'accepted' && ticket.evidence === evidence) return ticketView(ticket)
    if (ticket.state !== 'returned') {
      throw new HTTPException(409, { message: 'Only a returned ticket can be accepted.' })
    }
    db.prepare("UPDATE delivery_project_tickets SET state = 'accepted', evidence = ? WHERE id = ?").run(
      evidence,
      ticketId
    )
    // Keep accepted transcripts in session history so sequential tickets can reuse the workspace.
    if (ticket.session_id !== null && !active(ticket.session_id)) closeSessionRow(db, ticket.session_id)
    return ticketView({ ...ticket, state: 'accepted', evidence })
  }

  function workspaceReceipt(operation: WorkspaceOperation, includeRepository: boolean) {
    if (operation.state === 'failed')
      throw new HTTPException(409, { message: operation.error ?? 'Workspace creation failed.' })
    return {
      workspaceId: operation.workspace_id,
      ...(includeRepository ? { repositoryId: operation.repository_id } : {}),
      receipt: 'stored'
    }
  }

  async function provisionWorkspace(source: Coordinator, command: ProvisionWorkspace) {
    const projectId = source.project_id
    const creatingRepository = command.operation === 'create-repository'
    const digest = fingerprint(command)
    const previous = workspaceOperationById.get(command.id) as WorkspaceOperation | undefined
    if (previous) {
      unchanged(previous, projectId, digest)
      return workspaceReceipt(previous, creatingRepository)
    }
    const repositoryId = creatingRepository ? randomUUID() : command.repositoryId
    const name = creatingRepository ? command.workspaceName : command.name
    const requestedBase = creatingRepository ? 'main' : command.baseRef
    assertValidWorkspaceName(name)
    assertSafeBaseRef(requestedBase)
    if (!creatingRepository) linkedRepository(projectId, repositoryId)
    const workspaceId = randomUUID()
    db.prepare(
      `INSERT INTO delivery_project_workspace_operations
      (id, project_id, repository_id, workspace_id, digest, state) VALUES (?, ?, ?, ?, ?, 'preparing')`
    ).run(command.id, projectId, repositoryId, workspaceId, digest)
    const isTaken = (candidate: string) => db.open && repoPathTaken(db, candidate)
    let newRepository: ProjectRow | undefined
    try {
      if (creatingRepository) {
        const initialized = await initEmptyRepo(dataRoot, command.name, isTaken)
        newRepository = { ...initialized, id: repositoryId }
      }
      const repository = newRepository ?? getProjectOrThrow(db, repositoryId)
      const baseRef = await git(repository.repoPath, [
        'rev-parse',
        '--verify',
        '--end-of-options',
        `${requestedBase}^{commit}`
      ])
      let authorized = false
      await createWorkspace({
        db,
        dataRoot,
        id: workspaceId,
        projectId: repositoryId,
        ...(newRepository === undefined ? {} : { newRepository }),
        name,
        baseRef,
        sourcePath: repository.repoPath,
        beforeInsert: () => {
          if (!authorized) requireCoordinator(source.id)
          if (!creatingRepository || authorized) linkedRepository(projectId, repositoryId)
        },
        afterInsert: (workspace) => {
          linkDeliveryWorkspace(db, projectId, workspace.id)
          db.prepare("UPDATE delivery_project_workspace_operations SET state = 'created' WHERE id = ?").run(
            command.id
          )
          authorized = true
        }
      })
    } catch (error) {
      if (newRepository !== undefined) {
        await deleteOwnedRepo(dataRoot, newRepository.repoPath, isTaken).catch((cleanupError: unknown) =>
          console.warn('[loom] Could not remove an incomplete Project repository:', cleanupError)
        )
      }
      if (db.open)
        db.prepare(
          "UPDATE delivery_project_workspace_operations SET state = 'failed', error = ? WHERE id = ?"
        ).run(messageOf(error).slice(0, 4_000), command.id)
      throw error
    }
    announceWorkspace(db, workspaceId)
    return workspaceReceipt(workspaceOperationById.get(command.id) as WorkspaceOperation, creatingRepository)
  }

  function activeTicket(sessionId: string): Ticket | undefined {
    return db
      .prepare(
        `SELECT * FROM delivery_project_tickets WHERE session_id = ? AND state IN ('queued','running')`
      )
      .get(sessionId) as Ticket | undefined
  }

  function recordEvent(sessionId: string, event: AgentEvent, messageId?: string): void {
    if (event.type !== 'user.text' && event.type !== 'turn.started' && event.type !== 'turn.done') return
    const ticket = activeTicket(sessionId)
    if (!ticket) return
    if (event.type === 'user.text') {
      if (ticket.state === 'queued' && messageId === `${ticket.id}${DISPATCH_SUFFIX}`) {
        db.prepare(
          "UPDATE delivery_project_tickets SET state = 'running', prompt_id = ?, turn_id = ? WHERE id = ?"
        ).run(event.turnId, event.turnId, ticket.id)
      }
      return
    }
    if (ticket.state !== 'running') return
    if (event.type === 'turn.started') {
      // The provider can assign a different ID from the queued application turn.
      db.prepare('UPDATE delivery_project_tickets SET turn_id = ? WHERE id = ?').run(event.turnId, ticket.id)
    } else if (ticket.turn_id === event.turnId || ticket.prompt_id === event.turnId) {
      finishTicket(sessionId, ticket, event.stopReason)
    }
  }

  function finishTicket(sessionId: string, ticket: Ticket, reason: string): void {
    const text = db
      .prepare(
        `SELECT type, json_extract(payload, '$.text') AS text FROM events
      WHERE session_id = ? AND json_extract(payload, '$.turnId') = ? AND type IN ('text.done','text.delta') ORDER BY seq`
      )
      .all(sessionId, ticket.turn_id) as Array<{ type: string; text: string }>
    const result =
      text.findLast((entry) => entry.type === 'text.done')?.text ?? text.map((entry) => entry.text).join('')
    const state = reason === 'end' && result.trim() !== '' ? 'returned' : 'failed'
    db.prepare('UPDATE delivery_project_tickets SET state = ?, result = ? WHERE id = ?').run(
      state,
      result.slice(0, 12_000) || `Worker stream ended without a report (${reason}).`,
      ticket.id
    )
  }

  function finishStream(sessionId: string, reason: 'end' | 'error'): void {
    if (!db.open) return
    const ticket = activeTicket(sessionId)
    if (!ticket) return
    finishTicket(sessionId, ticket, reason)
    flush()
  }

  function acknowledge(messageId: string | undefined): void {
    if (!messageId?.startsWith(RESULT_PREFIX)) return
    handedOff.delete(messageId)
    db.prepare('UPDATE delivery_project_tickets SET notified = 1 WHERE id = ?').run(
      messageId.slice(RESULT_PREFIX.length)
    )
  }

  async function deliverResults(): Promise<void> {
    if (!notify || !db.open) return
    const pending = db
      .prepare(
        `SELECT * FROM delivery_project_tickets
      WHERE notified = 0 AND result IS NOT NULL ORDER BY created_at, id`
      )
      .all() as Ticket[]
    for (const ticket of pending) {
      if (!db.open) return
      const target = coordinatorByProject.get(ticket.project_id) as Coordinator | undefined
      if (!target) continue
      const messageId = `${RESULT_PREFIX}${ticket.id}`
      if (
        !db.prepare('SELECT 1 FROM delivery_project_tickets WHERE id = ? AND notified = 0').get(ticket.id) ||
        handedOff.get(messageId) === target.id ||
        db
          .prepare(
            `SELECT 1 FROM queued_messages WHERE id = ? AND session_id = ?
        UNION ALL SELECT 1 FROM pending_deliveries WHERE id = ? AND session_id = ?`
          )
          .get(messageId, target.id, messageId, target.id)
      )
        continue
      handedOff.set(messageId, target.id)
      try {
        const text = `Project worker ${ticket.session_id ?? 'session unavailable'} reported for ticket ${ticket.id} (${ticket.state}). Review this report within the user's existing authorization.\n\n${ticket.result}`
        await notify(target.id, text, messageId)
      } catch {
        handedOff.delete(messageId)
      }
    }
  }

  function flush(): void {
    if (!notify || !db.open) return
    if (flushing) {
      flushAgain = true
      return
    }
    flushing = true
    queueMicrotask(() => {
      void deliverResults()
        .catch(() => {
          // The durable result remains visible in the Project list.
        })
        .finally(() => {
          flushing = false
          if (flushAgain) {
            flushAgain = false
            flush()
          }
        })
    })
  }

  function revoke(sessionId: string): void {
    for (const [token, id] of tokens) if (id === sessionId) tokens.delete(token)
    for (const [messageId, id] of handedOff) if (id === sessionId) handedOff.delete(messageId)
  }

  function environment(sessionId: string): Record<string, string> {
    if (!coordinator(sessionId)) return {}
    revoke(sessionId)
    const token = randomBytes(32).toString('hex')
    tokens.set(token, sessionId)
    return { LOOM_PROJECT_URL: url, LOOM_PROJECT_TOKEN: token }
  }

  const routes = new Hono()
  routes.onError((error, c) =>
    c.json({ error: messageOf(error) }, error instanceof HTTPException ? error.status : 400)
  )
  routes.post('/project', bodyLimit({ maxSize: 512 * 1024 }), async (c) => {
    if (c.req.header('Origin') !== undefined)
      throw new HTTPException(403, { message: 'Browser requests are forbidden.' })
    const authorization = c.req.header('Authorization')
    const sessionId = authorization?.startsWith('Bearer ') ? tokens.get(authorization.slice(7)) : undefined
    if (!sessionId) throw new HTTPException(401, { message: 'Project credential is unavailable.' })
    const source = requireCoordinator(sessionId)
    const parsed = commandSchema.safeParse(await c.req.json().catch(() => null))
    if (!parsed.success) return c.json({ error: 'Invalid Project command.' }, 400)
    requireCoordinator(sessionId)
    const command = parsed.data
    switch (command.operation) {
      case 'list':
        return c.json(list(source.project_id))
      case 'dispatch':
        return c.json(await dispatch(source, command))
      case 'plan':
        return c.json(plan(source.project_id, command))
      case 'start':
        return c.json(await start(source, command.ticketId))
      case 'accept':
        return c.json(accept(source.project_id, command.ticketId, command.evidence))
      case 'create-repository':
      case 'create-workspace':
        return c.json(await provisionWorkspace(source, command))
    }
  })

  recoverInterruptedProjectDispatches(db)
  db.transaction(() => {
    const interrupted = db
      .prepare(
        `SELECT id, project_id, workspace_id, repository_id
      FROM delivery_project_workspace_operations WHERE state = 'preparing'`
      )
      .all() as Array<
      Pick<WorkspaceOperation, 'project_id' | 'workspace_id' | 'repository_id'> & { id: string }
    >
    for (const operation of interrupted) {
      const workspace = getWorkspace(db, operation.workspace_id)
      if (workspace?.projectId === operation.repository_id) {
        try {
          linkedRepository(operation.project_id, operation.repository_id)
          linkDeliveryWorkspace(db, operation.project_id, workspace.id)
          db.prepare("UPDATE delivery_project_workspace_operations SET state = 'created' WHERE id = ?").run(
            operation.id
          )
          continue
        } catch {
          // The workspace may no longer be eligible for this Project.
        }
      }
      db.prepare(
        "UPDATE delivery_project_workspace_operations SET state = 'failed', error = ? WHERE id = ?"
      ).run('Loom restarted before workspace creation completed.', operation.id)
    }
  })()

  return { routes, environment, revoke, recordEvent, finishStream, flush, acknowledge }
}

export type ProjectTools = ReturnType<typeof createProjectTools>
