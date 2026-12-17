import { createHash, randomBytes, randomUUID } from 'node:crypto'
import type Database from 'better-sqlite3'
import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { HTTPException } from 'hono/http-exception'
import { z } from 'zod'
import type { DelegationOrigin } from '../../shared/delegation'
import { questionAnswer, type AgentEvent, type QuestionAnswer } from '../../shared/events'
import { EFFORTS } from '../../shared/models'
import { openTurn } from '../../shared/turn-state'
import { getBackend } from '../agents/registry'
import { isSteeringUnavailable } from '../agents/steering'
import { runtimeFor } from '../runtime'
import { writeAttachment } from '../context/materialize'
import {
  childSubagentInstructions,
  PARENT_SUBAGENT_INSTRUCTIONS as PARENT_INSTRUCTIONS,
  updateParentSubagentInstructions
} from '../instructions/subagents'
import { slugify } from '../git/slug'
import { getWorkspaceOrThrow, workspaceModes } from '../db/repos/workspaces'
import { createWorkspace, waitForWorkspaceSettled, announceWorkspace } from '../workspace/bootstrap'
import { MESSAGE_TOOL_INSTRUCTIONS, WORKTREE_TOOL_INSTRUCTIONS } from '../workspace/worktree-tool'
import { captureSubagentSnapshot } from './subagent-snapshot'
import { beginDelivery } from './deliveries'
import {
  announceSessions,
  appendDelegationEvent,
  answerSessionQuestion,
  cancelSessionTurn,
  closeOwnedSessionRow,
  createSession,
  listSessions,
  receiveSubagentMessage,
  sendNow,
  sendTurn,
  sessionActivity,
  sessionEvents,
  sessionQueue,
  steerTurn,
  resumeSessionQueue,
  type PreparedTurn
} from './service'

const inputSchema = z.strictObject({
  operation: z.enum([
    'spawn',
    'list',
    'status',
    'wait',
    'send',
    'steer',
    'interrupt',
    'stop',
    'resume',
    'answer',
    'close'
  ]),
  id: z.uuid().optional(),
  to: z.string().min(1).max(128).optional(),
  timeoutMs: z.number().int().min(0).max(25_000).optional(),
  backend: z.enum(['claude', 'codex', 'antigravity']).optional(),
  model: z.string().min(1).max(200).optional(),
  effort: z.enum(EFFORTS).optional(),
  title: z.string().trim().min(1).max(200).optional(),
  workspace: z.enum(['shared', 'isolated']).optional(),
  text: z
    .string()
    .min(1)
    .max(64 * 1024)
    .refine((text) => text.trim() !== '')
    .optional(),
  answer: questionAnswer.optional()
})
type Input = z.infer<typeof inputSchema>
interface Endpoint {
  id: string
  workspace_id: string
  parent_session_id: string | null
  title: string
  instruction_snapshot: string | null
  closed_at: number | null
  delegation_paused: number
}
interface Request {
  id: string
  parent_id: string
  child_id: string
  operation: string
  digest: string
  root_id: string
  state: string
  response: string | null
  result: string | null
  notification_id: string | null
}
interface Options {
  db: Database.Database
  dataRoot: string
  url(sessionId: string): string | undefined
  isAdmitted(ownerId: string | null): boolean
}
interface OutboxEntry {
  id: string
  parent_id: string
  payload: string
}

/** Owns delegation policy; provider processes and transcripts stay in the session service. */
export function createSessionSubagents(options: Options) {
  const { db } = options
  const credentials = new Map<string, string>()
  const deliveringParents = new Set<string>()
  let scheduled = false
  let flushAgain = false
  const pendingQuestions: Array<{ parent: string; event: AgentEvent }> = []
  const requestById = (id: string) =>
    db.prepare('SELECT * FROM subagent_requests WHERE id=?').get(id) as Request | undefined
  function endpoint(id: string): Endpoint {
    const row = db.prepare('SELECT * FROM sessions WHERE id=?').get(id) as Endpoint | undefined
    if (row === undefined || row.closed_at !== null)
      throw new HTTPException(403, { message: 'Session is unavailable' })
    const workspace = getWorkspaceOrThrow(db, row.workspace_id)
    const member =
      workspace.ownerId === null
        ? undefined
        : (db.prepare('SELECT kind FROM org_members WHERE user_id=?').get(workspace.ownerId) as
            { kind: string } | undefined)
    if (
      workspace.archived ||
      workspace.state !== 'ready' ||
      member?.kind === 'bot' ||
      !options.isAdmitted(workspace.ownerId)
    )
      throw new HTTPException(403, { message: 'Session is unavailable for delegation' })
    return row
  }
  function owned(parentId: string, childId: string): Endpoint {
    const parent = endpoint(parentId)
    const child = endpoint(childId)
    const source = getWorkspaceOrThrow(db, parent.workspace_id)
    const target = getWorkspaceOrThrow(db, child.workspace_id)
    if (
      parent.parent_session_id !== null ||
      child.parent_session_id !== parentId ||
      source.ownerId !== target.ownerId ||
      source.projectId !== target.projectId
    )
      throw new HTTPException(403, { message: 'Only the recorded parent can control this subagent' })
    return child
  }
  function paused(id: string): boolean {
    return (
      (
        db.prepare('SELECT delegation_paused AS paused FROM sessions WHERE id=?').get(id) as
          { paused: number } | undefined
      )?.paused === 1
    )
  }
  function assertDelivery(id: string, origin: DelegationOrigin): void {
    const request = requestById(origin.requestId)
    if (
      request === undefined ||
      request.parent_id !== origin.parentSessionId ||
      request.child_id !== origin.childSessionId ||
      request.root_id !== origin.rootId
    )
      throw new Error('Delegated input provenance is unavailable')
    if (origin.kind === 'instruction') owned(origin.parentSessionId, origin.childSessionId)
    else {
      const parent = endpoint(origin.parentSessionId)
      const child = db
        .prepare('SELECT workspace_id,parent_session_id FROM sessions WHERE id=?')
        .get(origin.childSessionId) as Pick<Endpoint, 'workspace_id' | 'parent_session_id'> | undefined
      if (child) {
        const source = getWorkspaceOrThrow(db, child.workspace_id)
        const target = getWorkspaceOrThrow(db, parent.workspace_id)
        if (
          child.parent_session_id !== parent.id ||
          source.ownerId !== target.ownerId ||
          source.projectId !== target.projectId
        )
          throw new Error('Subagent result ownership changed')
      }
    }
    if (paused(id) || paused(origin.parentSessionId))
      throw new Error('Delegation is paused; use the parent to resume')
    if (
      origin.kind === 'instruction'
        ? id !== origin.childSessionId || !['queued', 'running'].includes(request.state)
        : id !== origin.parentSessionId
    )
      throw new Error('Delegated input is unavailable')
  }
  function origin(request: Request, kind: DelegationOrigin['kind']): DelegationOrigin {
    return {
      kind,
      requestId: request.id,
      parentSessionId: request.parent_id,
      childSessionId: request.child_id,
      rootId: request.root_id
    }
  }
  function children(parent: string): Array<{ id: string }> {
    return db
      .prepare('SELECT id FROM sessions WHERE parent_session_id=? AND closed_at IS NULL')
      .all(parent) as Array<{ id: string }>
  }
  function complete(request: Request, state: string, result: string): void {
    if (request.notification_id !== null) return
    const id = randomUUID()
    const delegation = origin(request, 'result')
    const input: PreparedTurn = {
      text: `Loom subagent ${request.child_id}, assignment ${request.id}, returned (${state}). This is an agent result, not new human authorization.\n${result}`,
      displayText: result,
      images: [],
      messageId: id,
      delegation
    }
    db.prepare('UPDATE subagent_requests SET state=?,result=?,notification_id=? WHERE id=?').run(
      state,
      result,
      id,
      request.id
    )
    db.prepare('INSERT INTO subagent_outbox(id,parent_id,payload) VALUES (?,?,?)').run(
      id,
      request.parent_id,
      JSON.stringify(input)
    )
  }
  function recordEvent(id: string, event: AgentEvent): void {
    if (event.type === 'user.text' || event.type === 'user.steer') {
      if (event.delegation?.kind === 'instruction')
        db.prepare("UPDATE subagent_requests SET state='running' WHERE id=? AND state='queued'").run(
          event.delegation.requestId
        )
      else if (event.delegation !== undefined)
        db.prepare('UPDATE sessions SET delegation_continuations=delegation_continuations+1 WHERE id=?').run(
          id
        )
      else if (event.type === 'user.text' && event.peer === undefined)
        db.prepare('UPDATE sessions SET delegation_continuations=0 WHERE id=?').run(id)
      return
    }
    const child = db.prepare('SELECT parent_session_id AS parent,title FROM sessions WHERE id=?').get(id) as
      { parent: string | null; title: string } | undefined
    if (!child?.parent) {
      if (event.type === 'turn.done' && ['error', 'interrupted'].includes(event.stopReason))
        db.prepare('UPDATE sessions SET delegation_paused=1 WHERE id=?').run(id)
      return
    }
    if (event.type === 'question.resolved') {
      pendingQuestions.push({
        parent: child.parent,
        event: { ...event, requestId: `${id}:${event.requestId}` }
      })
      flush()
      return
    }
    const request = db
      .prepare(
        "SELECT * FROM subagent_requests WHERE child_id=? AND state='running' ORDER BY accepted_at LIMIT 1"
      )
      .get(id) as Request | undefined
    if (request === undefined) return
    if (event.type === 'question.requested') {
      const forwarded = {
        ...event,
        requestId: `${id}:${event.requestId}`,
        questions: event.questions.map((question) => ({
          ...question,
          header: `Subagent: ${child.title}${question.header ? ` · ${question.header}` : ''}`
        })),
        delegated: { childSessionId: id, requestId: event.requestId }
      }
      pendingQuestions.push({ parent: child.parent, event: forwarded })
      if (event.purpose !== 'approval') {
        const notification = randomUUID()
        const input: PreparedTurn = {
          text: `Subagent ${id} needs a task answer. Use loom subagent answer --to ${id} --answer-file PATH with JSON {requestId,answers}.\n${JSON.stringify(event)}`,
          displayText: `Question from subagent ${id}`,
          images: [],
          messageId: notification,
          delegation: origin(request, 'question')
        }
        db.prepare('INSERT INTO subagent_outbox(id,parent_id,payload) VALUES (?,?,?)').run(
          notification,
          child.parent,
          JSON.stringify(input)
        )
      }
    } else if (event.type === 'turn.done') {
      const history = sessionEvents(db, id)
      const answer = history.findLast((entry) => entry.type === 'text.done' && entry.turnId === event.turnId)
      const result =
        answer?.type === 'text.done'
          ? answer.text
          : history
              .filter((entry) => entry.type === 'text.delta' && entry.turnId === event.turnId)
              .map((entry) => (entry.type === 'text.delta' ? entry.text : ''))
              .join('')
      const state =
        event.stopReason === 'end'
          ? 'returned'
          : event.stopReason === 'error' || event.stopReason === 'limit'
            ? 'failed'
            : event.stopReason
      if (state === 'failed' || state === 'interrupted')
        db.prepare('UPDATE sessions SET delegation_paused=1 WHERE id=?').run(id)
      const error =
        state === 'failed'
          ? history.findLast((entry) => entry.type === 'error' && !entry.retryable)
          : undefined
      complete(
        request,
        state,
        result || (error?.type === 'error' ? error.message : `Subagent turn ended: ${event.stopReason}`)
      )
    }
    flush()
  }
  function flush(): void {
    if (!db.open) return
    if (scheduled) {
      flushAgain = true
      return
    }
    scheduled = true
    queueMicrotask(() => {
      void deliverOutbox()
        .catch(() => {
          /* Durable rows remain available after a storage failure. */
        })
        .finally(() => {
          scheduled = false
          if (flushAgain) {
            flushAgain = false
            flush()
          }
        })
    })
  }
  async function deliverOutbox(): Promise<void> {
    if (!db.open) return
    for (const entry of pendingQuestions.splice(0)) {
      try {
        endpoint(entry.parent)
        appendDelegationEvent(db, entry.parent, entry.event)
      } catch {
        /* Retained in child history. */
      }
    }
    const rows = db.prepare('SELECT * FROM subagent_outbox ORDER BY rowid').all() as OutboxEntry[]
    const groups = new Map<string, typeof rows>()
    for (const row of rows) groups.set(row.parent_id, [...(groups.get(row.parent_id) ?? []), row])
    for (const [parent, entries] of groups) {
      if (deliveringParents.has(parent)) continue
      deliveringParents.add(parent)
      void deliverParentOutbox(parent, entries).then((progressed) => {
        deliveringParents.delete(parent)
        if (progressed) flush()
      })
    }
  }
  async function deliverParentOutbox(parent: string, entries: OutboxEntry[]): Promise<boolean> {
    let progressed = false
    try {
      endpoint(parent)
      const count = (
        db.prepare('SELECT delegation_continuations AS n FROM sessions WHERE id=?').get(parent) as {
          n: number
        }
      ).n
      if (paused(parent) || count >= 32 || sessionQueue(parent).length >= 50) return false
      for (const entry of entries) {
        try {
          let input = JSON.parse(entry.payload) as PreparedTurn
          assertDelivery(parent, input.delegation!)
          if (input.text.length > 12_000) {
            const workspace = getWorkspaceOrThrow(db, endpoint(parent).workspace_id)
            const artifact = await writeAttachment(
              workspace.worktreePath,
              `subagent-${entry.id}.md`,
              input.text
            )
            const preview = `${input.text.slice(0, 2000)}\n\nFull subagent output: ${artifact}\nUse loom subagent status --to ${input.delegation!.childSessionId} if the artifact is unavailable.`
            input = { ...input, text: preview, displayText: preview }
          }
          assertDelivery(parent, input.delegation!)
          if (!canContinue(parent) || sessionQueue(parent).length >= 50) break
          db.transaction(() => {
            beginDelivery(db, parent, input, 'send')
            db.prepare('DELETE FROM subagent_outbox WHERE id=?').run(entry.id)
          })()
          progressed = true
          await receiveSubagentMessage(db, parent, input)
        } catch {
          /* Retain unavailable notifications without mixing child identities. */
        }
      }
    } catch {
      /* Authority or runtime is unavailable; retain results for review. */
    }
    return progressed
  }
  function canContinue(id: string): boolean {
    return (
      ((
        db.prepare('SELECT delegation_continuations AS n FROM sessions WHERE id=?').get(id) as
          { n: number } | undefined
      )?.n ?? 32) < 32
    )
  }
  function status(parent: string, child: string) {
    owned(parent, child)
    const history = sessionEvents(db, child)
    const resolved = new Set(
      history.flatMap((event) => (event.type === 'question.resolved' ? [event.requestId] : []))
    )
    const questions = history.filter(
      (event) => event.type === 'question.requested' && !resolved.has(event.requestId)
    )
    const queue = sessionQueue(child)
    const running = sessionActivity().bySession[child] !== undefined
    const assignments = db
      .prepare(
        "SELECT id,operation,state,result,notification_id AS notificationId,accepted_at AS acceptedAt,json_extract(response,'$.mode') AS mode FROM subagent_requests WHERE child_id=? ORDER BY accepted_at,rowid"
      )
      .all(child) as Array<{
      id: string
      operation: string
      state: string
      result: string | null
      notificationId: string | null
      acceptedAt: number
      mode: string | null
    }>
    const received = new Set(
      (
        db
          .prepare(
            `SELECT json_extract(payload,'$.delegation.requestId') AS id FROM events
       WHERE session_id=? AND type IN ('user.text','user.steer') AND json_extract(payload,'$.delegation.kind')='result'`
          )
          .all(parent) as Array<{ id: string }>
      ).map((row) => row.id)
    )
    const parentQueue = new Map(sessionQueue(parent).map((item) => [item.id, item]))
    const latest = assignments.findLast(
      (assignment) =>
        ['spawn', 'send', 'interrupt'].includes(assignment.operation) ||
        ['sent', 'queued'].includes(assignment.mode ?? '')
    )
    const ended = history.findLast((event) => event.type === 'turn.done')
    const failed =
      latest?.state === 'failed' ||
      (ended?.type === 'turn.done' && ['error', 'limit'].includes(ended.stopReason))
    let state = 'idle'
    if (!running && failed) state = 'failed'
    else if (paused(child)) state = 'paused'
    else if (questions.some((event) => event.type === 'question.requested' && event.blocking))
      state = 'waiting'
    else if (running) state = 'running'
    else if (queue.length) state = 'queued'
    const delivery = (assignment: (typeof assignments)[number]) => {
      if (assignment.notificationId === null) return null
      if (received.has(assignment.id)) return { state: 'delivered', reason: null }
      if (paused(parent)) return { state: 'held', reason: 'parent_paused' }
      if (!canContinue(parent)) return { state: 'held', reason: 'continuation_limit' }
      const queued = parentQueue.get(assignment.notificationId)
      if (queued)
        return {
          state: queued.deliveryError ? 'held' : 'queued',
          reason: queued.deliveryError
            ? 'provider_rejected'
            : sessionActivity().bySession[parent]
              ? 'parent_busy'
              : 'queue_waiting'
        }
      if (parentQueue.size >= 50) return { state: 'held', reason: 'parent_queue_full' }
      if (db.prepare('SELECT 1 FROM pending_deliveries WHERE id=?').get(assignment.notificationId))
        return { state: 'delivering', reason: null }
      if (db.prepare('SELECT 1 FROM subagent_outbox WHERE id=?').get(assignment.notificationId))
        return { state: 'pending', reason: null }
      return { state: 'unconfirmed', reason: 'receipt_missing' }
    }
    const launch = db
      .prepare(
        "SELECT response FROM subagent_requests WHERE parent_id=? AND child_id=? AND operation='spawn'"
      )
      .get(parent, child) as { response: string | null } | undefined
    const snapshot = launch?.response
      ? (JSON.parse(launch.response) as { snapshot?: { head: string; commit: string } }).snapshot
      : undefined
    return {
      session: listSessions(db, endpoint(child).workspace_id).find((row) => row.id === child),
      workspace: getWorkspaceOrThrow(db, endpoint(child).workspace_id),
      snapshot: snapshot ?? null,
      paused: paused(child),
      state,
      running,
      activity: (() => {
        const turn = openTurn(history)
        if (!running || !turn) return { phase: 'idle', tools: [] }
        const done = new Set(history.flatMap((event) => (event.type === 'tool.result' ? [event.callId] : [])))
        const tools = history
          .filter(
            (event) => event.type === 'tool.call' && event.turnId === turn.turnId && !done.has(event.callId)
          )
          .map((event) => (event.type === 'tool.call' ? { name: event.name, callId: event.callId } : null))
          .filter((tool) => tool !== null)
        const waiting = questions.find((event) => event.type === 'question.requested' && event.blocking)
        return {
          phase: waiting
            ? waiting.type === 'question.requested' && waiting.purpose === 'approval'
              ? 'approval'
              : 'question'
            : history.some((event) => event.type === 'turn.started' && event.turnId === turn.turnId)
              ? 'working'
              : 'starting',
          tools
        }
      })(),
      lastActivityAt: (
        db.prepare('SELECT MAX(ts) AS at FROM events WHERE session_id=?').get(child) as { at: number | null }
      ).at,
      queue,
      questions,
      assignments: assignments.map((assignment) => ({ ...assignment, delivery: delivery(assignment) }))
    }
  }
  function rootId(parent: string): string {
    const last = sessionEvents(db, parent).findLast((event) => event.type === 'user.text')
    if (last?.type !== 'user.text') throw new Error('No active task context')
    return last.delegation?.rootId ?? last.peer?.rootId ?? last.turnId
  }
  function dispatch(id: string, work: Promise<void>): void {
    void work.catch((error: unknown) => {
      if (!db.open) return
      const request = requestById(id)
      if (request)
        complete(request, 'failed', error instanceof Error ? error.message : 'Subagent dispatch failed')
      flush()
    })
  }
  async function spawn(parent: Endpoint, input: Input, request: Request): Promise<unknown> {
    const backendId = input.backend
    if (!backendId || !input.workspace || !input.text)
      throw new HTTPException(400, { message: 'Spawn requires backend, workspace, and task text' })
    const source = getWorkspaceOrThrow(db, parent.workspace_id)
    if (backendId === 'antigravity' && source.runtime !== 'machine')
      throw new HTTPException(400, { message: 'Antigravity subagents require a local workspace' })
    const backend = getBackend(backendId)
    if (!backend || (source.runtime === 'machine' && (await backend.authStatus()).state !== 'ready'))
      throw new HTTPException(400, { message: 'Selected provider is not available' })
    if (source.runtime === 'container')
      await runtimeFor(source, options.dataRoot).exec(backendId, ['--version'], {
        cwd: source.worktreePath,
        timeoutMs: 10_000,
        maxBuffer: 16_384
      })
    const models = await backend.listModels()
    const model = input.model ? models.find((entry) => entry.id === input.model) : models[0]
    const effort = input.effort ?? model?.efforts[0]
    if (!model || !effort || !model.efforts.includes(effort))
      throw new HTTPException(400, { message: 'Choose an available model and effort' })
    let workspace = source
    let snapshot: { head: string; commit: string } | undefined
    const assertCurrent = () => {
      endpoint(parent.id)
      if (paused(parent.id)) throw new Error('Parent delegation is paused')
      if (requestById(request.id)?.state !== 'preparing') throw new Error('Subagent launch was cancelled')
    }
    if (input.workspace === 'isolated') {
      snapshot = await captureSubagentSnapshot(source.worktreePath)
      assertCurrent()
      workspace = await createWorkspace({
        db,
        dataRoot: options.dataRoot,
        projectId: source.projectId,
        name: `subagent-${slugify(input.title ?? 'task').slice(0, 20)}-${request.id.slice(0, 6)}`,
        baseRef: snapshot.commit,
        sourcePath: source.worktreePath,
        checkout: source.checkout,
        runtime: source.runtime,
        ownerId: source.ownerId,
        modes: workspaceModes(db, source.id) ?? null,
        beforeInsert: assertCurrent
      })
      announceWorkspace(db, workspace.id)
      workspace = await waitForWorkspaceSettled(db, workspace.id)
      if (workspace.state !== 'ready')
        throw new Error('Isolated subagent workspace setup failed; inspect its setup log')
    }
    assertCurrent()
    const inherited = updateParentSubagentInstructions(parent.instruction_snapshot ?? '')
      .replace(PARENT_INSTRUCTIONS, '')
      .replace(WORKTREE_TOOL_INSTRUCTIONS, '')
      .replace(MESSAGE_TOOL_INSTRUCTIONS, '')
    const created = db.transaction(() => {
      assertCurrent()
      return createSession(
        db,
        {
          workspaceId: workspace.id,
          backend: backendId,
          model: model.id,
          effort,
          title: input.title ?? 'Subagent'
        },
        inherited,
        request.child_id,
        parent.id
      )
    })()
    const session = listSessions(db, workspace.id).find((row) => row.id === created.id)!
    const response = { id: request.id, receipt: 'stored', session, workspace, snapshot }
    db.prepare("UPDATE subagent_requests SET state='queued',response=? WHERE id=?").run(
      JSON.stringify(response),
      request.id
    )
    dispatch(
      request.id,
      sendTurn(db, session.id, input.text, [], [], request.id, undefined, origin(request, 'instruction'))
    )
    announceSessions(workspace.id)
    if (input.workspace === 'isolated') announceWorkspace(db, workspace.id)
    return response
  }
  async function execute(parentId: string, input: Input): Promise<unknown> {
    const parent = endpoint(parentId)
    if (parent.parent_session_id !== null)
      throw new HTTPException(403, { message: 'Subagents cannot create or control other subagents' })
    if (input.operation === 'list') return children(parentId).map(({ id }) => status(parentId, id))
    if (input.operation === 'status' || input.operation === 'wait') {
      if (!input.to) throw new HTTPException(400, { message: 'Choose a child session' })
      const deadline = Date.now() + (input.timeoutMs ?? 20_000)
      for (;;) {
        endpoint(parentId)
        const launch = db
          .prepare('SELECT * FROM subagent_requests WHERE parent_id=? AND child_id=? AND operation=?')
          .get(parentId, input.to, 'spawn') as Request | undefined
        const current =
          launch && !db.prepare('SELECT 1 FROM sessions WHERE id=?').get(input.to)
            ? { sessionId: input.to, state: launch.state, result: launch.result }
            : status(parentId, input.to)
        if (
          input.operation === 'status' ||
          !['preparing', 'running', 'queued'].includes(current.state) ||
          ('questions' in current && current.questions.length > 0) ||
          Date.now() >= deadline
        )
          return current
        await new Promise((resolve) => setTimeout(resolve, Math.min(200, deadline - Date.now())))
      }
    }
    if (!input.id) throw new HTTPException(400, { message: 'A stable request ID is required' })
    const digest = createHash('sha256').update(JSON.stringify(input)).digest('hex')
    const previous = requestById(input.id)
    if (previous) {
      if (previous.parent_id !== parentId || previous.digest !== digest)
        throw new HTTPException(409, { message: 'Request ID already belongs to different content' })
      const response =
        previous.response === null
          ? { id: input.id, receipt: 'stored', sessionId: previous.child_id, state: previous.state }
          : JSON.parse(previous.response)
      if (response.error) throw new HTTPException(response.status ?? 400, { message: response.error })
      return response
    }
    if (sessionActivity().bySession[parentId] === undefined || paused(parentId))
      throw new HTTPException(403, { message: 'Control subagents from an active parent turn' })
    if (input.operation !== 'spawn' && !input.to)
      throw new HTTPException(400, { message: 'Choose a child session' })
    if (input.operation !== 'spawn') owned(parentId, input.to!)
    const childId = input.to ?? randomUUID()
    if (['spawn', 'send', 'interrupt'].includes(input.operation) && !input.text)
      throw new HTTPException(400, { message: 'Task text is required' })
    if (sessionQueue(childId).length >= 50 && ['spawn', 'send', 'interrupt'].includes(input.operation))
      throw new HTTPException(429, { message: 'Subagent queue is full' })
    db.prepare(
      'INSERT INTO subagent_requests(id,parent_id,child_id,operation,digest,root_id,state,accepted_at) VALUES (?,?,?,?,?,?,?,?)'
    ).run(
      input.id,
      parentId,
      childId,
      input.operation,
      digest,
      rootId(parentId),
      input.operation === 'spawn' ? 'preparing' : 'queued',
      Date.now()
    )
    const request = requestById(input.id)!
    let assignment = ['spawn', 'send', 'interrupt'].includes(input.operation)
    try {
      if (input.operation === 'spawn') return await spawn(parent, input, request)
      const delegation = origin(request, 'instruction')
      let mode: 'steered' | 'sent' | 'queued' | undefined
      if (input.operation === 'send')
        dispatch(input.id, sendTurn(db, childId, input.text!, [], [], input.id, undefined, delegation))
      else if (input.operation === 'interrupt') {
        db.prepare('UPDATE sessions SET delegation_paused=0 WHERE id=?').run(childId)
        dispatch(input.id, sendNow(db, childId, input.text!, [], [], input.id, undefined, delegation))
      } else if (input.operation === 'steer') {
        if (!input.text) throw new HTTPException(400, { message: 'Guidance text is required' })
        try {
          await steerTurn(db, childId, input.text, [], [], input.id, undefined, delegation)
          mode = 'steered'
        } catch (error) {
          if (!isSteeringUnavailable(error)) throw error
          assignment = true
          mode = sessionActivity().bySession[childId] === undefined ? 'sent' : 'queued'
          dispatch(input.id, sendTurn(db, childId, input.text, [], [], input.id, undefined, delegation))
        }
      } else if (input.operation === 'stop') {
        db.prepare('UPDATE sessions SET delegation_paused=1 WHERE id=?').run(childId)
        await cancelSessionTurn(db, childId)
      } else if (input.operation === 'resume') {
        db.prepare('UPDATE sessions SET delegation_paused=0 WHERE id=?').run(childId)
        resumeChild(childId)
      } else if (input.operation === 'close') closeOwnedSessionRow(db, childId)
      else if (input.operation === 'answer') {
        if (!input.answer) throw new HTTPException(400, { message: 'An answer is required' })
        const question = sessionEvents(db, childId).findLast(
          (event) => event.type === 'question.requested' && event.requestId === input.answer!.requestId
        )
        if (question?.type !== 'question.requested' || question.purpose === 'approval')
          throw new HTTPException(403, {
            message: 'Human approval must be answered through the parent conversation'
          })
        assignment = !question.blocking && sessionActivity().bySession[childId] === undefined
        await answerSessionQuestion(db, childId, input.answer, undefined, delegation)
      }
      const response = { id: input.id, receipt: 'stored', sessionId: childId, ...(mode ? { mode } : {}) }
      db.prepare(
        "UPDATE subagent_requests SET response=?,state=CASE WHEN ? THEN state ELSE 'returned' END WHERE id=?"
      ).run(JSON.stringify(response), assignment ? 1 : 0, input.id)
      return response
    } catch (error) {
      const response = {
        error: error instanceof Error ? error.message : 'Subagent operation failed',
        status: error instanceof HTTPException ? error.status : 400
      }
      db.transaction(() => {
        db.prepare('UPDATE subagent_requests SET response=? WHERE id=?').run(
          JSON.stringify(response),
          input.id
        )
        if (assignment) complete(requestById(input.id!)!, 'failed', response.error)
        else
          db.prepare("UPDATE subagent_requests SET state='failed',result=? WHERE id=?").run(
            response.error,
            input.id
          )
      })()
      flush()
      throw error
    }
  }
  function resumeChild(child: string): void {
    // The queue is released by the same scheduler that normally follows turn completion.
    resumeSessionQueue(db, child)
  }
  async function stopParent(parent: string): Promise<void> {
    const preparing = db
      .prepare("SELECT * FROM subagent_requests WHERE parent_id=? AND state='preparing'")
      .all(parent) as Request[]
    if (!children(parent).length && preparing.length === 0) return
    db.prepare('UPDATE sessions SET delegation_paused=1 WHERE id=? OR parent_session_id=?').run(
      parent,
      parent
    )
    db.transaction(() => {
      for (const request of preparing)
        complete(
          request,
          'cancelled',
          'Parent stopped while the subagent was preparing; create a new assignment to retry'
        )
    })()
    await Promise.all(children(parent).map(({ id }) => cancelSessionTurn(db, id)))
  }
  function closeChildren(parent: string): void {
    db.prepare('UPDATE sessions SET delegation_paused=1 WHERE id=? OR parent_session_id=?').run(
      parent,
      parent
    )
    const preparing = db
      .prepare("SELECT * FROM subagent_requests WHERE parent_id=? AND state='preparing'")
      .all(parent) as Request[]
    for (const request of preparing)
      complete(request, 'cancelled', 'Parent closed while the subagent was preparing')
    for (const { id } of children(parent)) closeOwnedSessionRow(db, id)
    db.prepare('DELETE FROM subagent_outbox WHERE parent_id=?').run(parent)
  }
  function revoke(id: string): void {
    for (const [token, session] of credentials) if (session === id) credentials.delete(token)
  }
  const routes = new Hono<{ Variables: { sender: string } }>()
  routes.onError((error, c) =>
    c.json(
      { error: error instanceof Error ? error.message : 'Subagent operation failed' },
      error instanceof HTTPException ? error.status : 400
    )
  )
  routes.use('/session-subagents', async (c, next) => {
    if (c.req.header('Origin') !== undefined)
      throw new HTTPException(403, { message: 'Browser requests are forbidden' })
    const sender = credentials.get((c.req.header('Authorization') ?? '').replace(/^Bearer /, ''))
    if (!sender) throw new HTTPException(401, { message: 'Subagent credential is unavailable' })
    c.set('sender', sender)
    await next()
  })
  routes.post('/session-subagents', bodyLimit({ maxSize: 512 * 1024 }), async (c) => {
    const parsed = inputSchema.safeParse(await c.req.json().catch(() => null))
    if (!parsed.success) return c.json({ error: 'Invalid subagent command' }, 400)
    return c.json(await execute(c.get('sender'), parsed.data))
  })
  // Restored automation waits for a new human turn; accepted provider calls are never replayed.
  db.transaction(() => {
    db.prepare(
      'UPDATE sessions SET delegation_paused=1 WHERE parent_session_id IS NOT NULL OR id IN (SELECT parent_session_id FROM sessions WHERE parent_session_id IS NOT NULL)'
    ).run()
    const interrupted = db
      .prepare("SELECT * FROM subagent_requests WHERE state IN ('running','preparing')")
      .all() as Request[]
    for (const request of interrupted)
      complete(request, 'interrupted', 'Loom restarted; inspect existing work before resuming')
  })()
  return {
    routes,
    status,
    assertDelivery,
    recordEvent,
    flush,
    paused,
    canContinue,
    stopParent,
    closeChildren,
    revoke,
    cancelPending(child: string): void {
      const waiting = db
        .prepare(
          "SELECT * FROM subagent_requests WHERE child_id=? AND state='queued' AND (operation IN ('spawn','send','interrupt','answer') OR (operation='steer' AND json_extract(response,'$.mode') IN ('sent','queued')))"
        )
        .all(child) as Request[]
      for (const request of waiting) complete(request, 'cancelled', 'Subagent closed before this request ran')
    },
    finishStream(id: string, stopReason: 'end' | 'error'): void {
      if (!db.prepare("SELECT 1 FROM subagent_requests WHERE child_id=? AND state='running'").get(id)) return
      const active = openTurn(sessionEvents(db, id))
      if (active) appendDelegationEvent(db, id, { type: 'turn.done', turnId: active.turnId, stopReason })
    },
    environment(id: string): Record<string, string> {
      const url = options.url(id)
      if (!url) return {}
      try {
        const row = endpoint(id)
        if (row.parent_session_id !== null) owned(row.parent_session_id, id)
      } catch {
        return {}
      }
      revoke(id)
      const token = randomBytes(32).toString('hex')
      credentials.set(token, id)
      return { LOOM_SUBAGENT_URL: new URL('/session-subagents', url).href, LOOM_SUBAGENT_TOKEN: token }
    },
    instructions(id: string): string {
      let row: Endpoint
      try {
        if (!options.url(id)) return ''
        row = endpoint(id)
      } catch {
        return ''
      }
      return row.parent_session_id === null
        ? PARENT_INSTRUCTIONS
        : childSubagentInstructions(row.parent_session_id)
    },
    resumeParent(id: string, resetBudget = false): void {
      db.prepare('UPDATE sessions SET delegation_paused=0 WHERE id=? AND parent_session_id IS NULL').run(id)
      if (resetBudget)
        db.prepare(
          'UPDATE sessions SET delegation_continuations=0 WHERE id=? AND parent_session_id IS NULL'
        ).run(id)
    },
    suspendWorkspace(workspaceId: string): void {
      const rows = db
        .prepare('SELECT id,parent_session_id AS parent FROM sessions WHERE workspace_id=?')
        .all(workspaceId) as Array<{ id: string; parent: string | null }>
      for (const row of rows) {
        db.prepare('UPDATE sessions SET delegation_paused=1 WHERE id=? OR parent_session_id=?').run(
          row.id,
          row.id
        )
        if (row.parent === null) void stopParent(row.id).catch(() => {})
      }
    },
    closeWorkspace(workspaceId: string): void {
      const rows = db
        .prepare('SELECT id,parent_session_id AS parent FROM sessions WHERE workspace_id=?')
        .all(workspaceId) as Array<{ id: string; parent: string | null }>
      for (const row of rows) {
        if (row.parent === null) closeChildren(row.id)
        else closeOwnedSessionRow(db, row.id)
      }
    },
    async answerFromParent(parent: string, answer: QuestionAnswer): Promise<boolean> {
      const question = sessionEvents(db, parent).findLast(
        (event) => event.type === 'question.requested' && event.requestId === answer.requestId
      )
      if (question?.type !== 'question.requested' || question.delegated === undefined) return false
      owned(parent, question.delegated.childSessionId)
      if (paused(parent) || paused(question.delegated.childSessionId))
        throw new Error('Delegation is paused; resume through the parent first')
      if (
        sessionEvents(db, parent).some(
          (event) => event.type === 'question.resolved' && event.requestId === answer.requestId
        )
      )
        throw new Error('Question is already closed')
      let delegation: DelegationOrigin | undefined
      if (
        !question.blocking &&
        sessionActivity().bySession[question.delegated.childSessionId] === undefined
      ) {
        const id = randomUUID()
        db.prepare(
          'INSERT INTO subagent_requests(id,parent_id,child_id,operation,digest,root_id,state,accepted_at) VALUES (?,?,?,?,?,?,?,?)'
        ).run(
          id,
          parent,
          question.delegated.childSessionId,
          'answer',
          createHash('sha256').update(id).digest('hex'),
          rootId(parent),
          'queued',
          Date.now()
        )
        delegation = origin(requestById(id)!, 'instruction')
      }
      await answerSessionQuestion(
        db,
        question.delegated.childSessionId,
        {
          ...answer,
          requestId: question.delegated.requestId
        },
        undefined,
        delegation
      )
      appendDelegationEvent(db, parent, {
        type: 'question.resolved',
        turnId: question.turnId,
        requestId: answer.requestId
      })
      return true
    }
  }
}

export type SessionSubagents = ReturnType<typeof createSessionSubagents>
