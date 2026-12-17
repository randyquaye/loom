import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import type Database from 'better-sqlite3'
import {
  renderEventForSearch,
  type AgentEvent,
  type QuestionAnswer,
  type SessionMessageOrigin
} from '../../shared/events'
import { openTurn } from '../../shared/turn-state'
import {
  PRIVATE_ENV_REQUEST_PREFIX,
  questionAnswerText,
  validateQuestionAnswers,
  visibleQuestionAnswers
} from '../../shared/questions'
import {
  type QueuedMessage,
  type SessionActivity,
  type SessionCreateInput,
  type NumberedSessionEventPush,
  type SequencedEvent,
  type SessionRow,
  type SessionTitlePush,
  type WorkspaceCheckout
} from '../../shared/ipc-contract'
import { MAX_SESSIONS_PER_WORKSPACE, MAX_SESSION_INSTRUCTION_CHARS } from '../../shared/limits'
import type { BackendId, Effort, PromptImage } from '../../shared/models'
import { lifecycleCommandNotice, slashCommandName } from '../../shared/slash-commands'
import { cleanTitle, excerptTitle } from './title'
import { beginDelivery, finishDelivery, rejectDelivery, restorePendingDeliveries } from './deliveries'
import { envNames } from '../env/vars'
import { AttachmentError, formatAttachment, readPromptAttachment, resolveAttachment } from './attachments'
import { getBackend } from '../agents/registry'
import type { RunningSession } from '../agents/types'
import { isSteeringUnavailable, SteeringUnavailableError } from '../agents/steering'
import {
  attachmentFileName,
  MANAGED_AGENTS_MARKER,
  writeAttachment,
  writeLoomContext
} from '../context/materialize'
import { CheckpointBusyError, CheckpointRootError, saveCheckpoint } from '../git/checkpoint'
import { GitError } from '../git/run'
import {
  getWorkspace,
  getWorkspaceOrThrow,
  renameWorkspaceIfAuto,
  workspaceModes
} from '../db/repos/workspaces'
import { readInstructionOverlay } from '../instructions/files'
import { composeInstructions, composeLegacyInstructions } from '../instructions/compose'
import { COORDINATOR_INSTRUCTIONS } from '../instructions/coordinator'
import { updateParentSubagentInstructions } from '../instructions/subagents'
import { migrateProjectInstructions } from '../instructions/migrate-general'
import { retireWorkspaceAgentsDoc } from '../instructions/legacy-agents'
import { assertRuntimeRunning, runtimeFor } from '../runtime'
import {
  announceWorkspace,
  repositoryRoot,
  waitForWorkspaceSettled,
  setWorkspaceRemovalSink,
  WorkspaceNotReadyError,
  workspaceEnvironment
} from '../workspace/bootstrap'
import { eventsToMarkdown } from '../export/markdown'
import {
  prepareWorktreeTool,
  WORKTREE_TOOL_INSTRUCTIONS,
  MESSAGE_TOOL_INSTRUCTIONS,
  PRIVATE_ENV_TOOL_INSTRUCTIONS
} from '../workspace/worktree-tool'
import type { SessionMessaging } from './messaging'
import type { SessionSubagents } from './subagents'
import type { DelegationOrigin } from '../../shared/delegation'
import type { PresentationContext } from '../../shared/presentation'
import { DELIVERY_PROJECT_REPO_PREFIX } from '../../shared/delivery-projects'
import { projectContextForPrompt, PROJECT_COORDINATOR_INSTRUCTIONS } from '../projects/workspace'
import type { ProjectTools } from '../projects/tools'

function assertCoordinatorWorkspaceActive(db: Database.Database, workspaceId: string): void {
  if (
    db
      .prepare(
        'SELECT 1 FROM delivery_projects WHERE coordinator_workspace_id = ? AND retired_at IS NOT NULL'
      )
      .get(workspaceId)
  ) {
    throw new Error('This Project is retired. Reopen it to continue.')
  }
}

type Sink = (push: NumberedSessionEventPush) => void

let sink: Sink | null = null
type TurnStartGuard = (workspaceId: string, actorId?: string) => void
let turnStartGuard: TurnStartGuard | null = null
let sessionMessaging: SessionMessaging | null = null
let sessionSubagents: SessionSubagents | null = null
type InstalledProjectTools = Omit<ProjectTools, 'environment'> & {
  environment(sessionId: string, workspacePath: string): Promise<Record<string, string>>
}
let projectTools: InstalledProjectTools | null = null
let changedSink: ((push: { workspaceId: string }) => void) | null = null

export function setProjectTools(next: typeof projectTools): void {
  projectTools = next
}

export function setSessionSubagents(next: SessionSubagents | null): void {
  sessionSubagents = next
  setWorkspaceRemovalSink(next === null ? null : (id) => next.closeWorkspace(id))
}

export function setSessionChangedSink(next: typeof changedSink): void {
  changedSink = next
}

export function announceSessions(workspaceId: string): void {
  changedSink?.({ workspaceId })
}

export function assertHumanSession(db: Database.Database, sessionId: string): void {
  const row = db.prepare('SELECT parent_session_id FROM sessions WHERE id=?').get(sessionId) as
    { parent_session_id: string | null } | undefined
  if (row?.parent_session_id) throw new Error('This subagent is controlled through its parent session')
}

function assertDelegationDelivery(sessionId: string, input: PreparedTurn): void {
  if (input.delegation === undefined) return
  if (sessionSubagents === null) throw new Error('Subagent control is unavailable')
  sessionSubagents.assertDelivery(sessionId, input.delegation)
}

export function setSessionMessaging(messaging: SessionMessaging | null): void {
  sessionMessaging = messaging
}

function assertPeerDelivery(sessionId: string, input: PreparedTurn): void {
  if (input.peer === undefined) return
  if (sessionMessaging === null) throw new Error('Session messaging is unavailable')
  sessionMessaging.assertDelivery(sessionId, input.peer)
}

/** The runner pauses new turns for maintenance; already running turns keep their stream. */
export function setTurnStartGuard(guard: TurnStartGuard | null): void {
  turnStartGuard = guard
}

function assertSessionTurnAllowed(db: Database.Database, sessionId: string, actorId?: string): void {
  if (turnStartGuard === null) return
  const row = db.prepare('SELECT workspace_id FROM sessions WHERE id = ?').get(sessionId) as
    { workspace_id: string } | undefined
  if (row === undefined) throw new Error(`unknown session ${sessionId}`)
  turnStartGuard(row.workspace_id, actorId)
}

/** Wired by main once the window exists; session events push through it. */
export function setSessionSink(fn: Sink): void {
  sink = fn
}

const live = new Map<string, RunningSession>()
/** The connection can be closing while its database is still open. */
const retiring = new WeakSet<Database.Database>()

function databaseIsLive(db: Database.Database): boolean {
  return db.open && !retiring.has(db)
}
let activity: SessionActivity = { revision: 0, bySession: {} }
let activitySink: ((push: SessionActivity) => void) | null = null

export function sessionActivity(): SessionActivity {
  return activity
}

/** A parent workspace stays awake while its isolated children or launches are working. */
export function busySessionWorkspaces(db: Database.Database): string[] {
  const ids = new Set(Object.values(activity.bySession))
  const parentWorkspace = db.prepare(
    'SELECT p.workspace_id AS id FROM sessions c JOIN sessions p ON p.id=c.parent_session_id WHERE c.id=? AND p.closed_at IS NULL'
  )
  for (const id of Object.keys(activity.bySession)) {
    const parent = parentWorkspace.get(id) as { id: string } | undefined
    if (parent) ids.add(parent.id)
  }
  const preparing = db
    .prepare(
      "SELECT DISTINCT p.workspace_id AS id FROM subagent_requests r JOIN sessions p ON p.id=r.parent_id WHERE r.state='preparing' AND p.closed_at IS NULL"
    )
    .all() as Array<{ id: string }>
  for (const row of preparing) ids.add(row.id)
  return [...ids]
}

export function setActivitySink(fn: (push: SessionActivity) => void): void {
  activitySink = fn
}

function setActivity(sessionId: string, workspaceId?: string): void {
  if (activity.bySession[sessionId] === workspaceId) return
  const bySession = { ...activity.bySession }
  if (workspaceId === undefined) delete bySession[sessionId]
  else bySession[sessionId] = workspaceId
  activity = { revision: activity.revision + 1, bySession }
  activitySink?.(activity)
  if (queues.has(sessionId)) queueSink?.({ sessionId, items: sessionQueue(sessionId) })
}
export interface PreparedTurn {
  text: string
  images: PromptImage[]
  promptText?: string
  displayText?: string
  /** Present only on trusted human deliveries; null clears earlier delivery hints. */
  presentation?: PresentationContext | null
  messageId?: string
  /** The human requesting execution; retained when an accepted message waits or restarts. */
  actorId?: string
  peer?: SessionMessageOrigin
  delegation?: DelegationOrigin
  deliveryError?: string
}

function typedSlashText(input: PreparedTurn): string | undefined {
  const typed = input.presentation?.inputOrigin === 'typed' && input.promptText === undefined
  return typed && slashCommandName(input.text) ? input.text : undefined
}

export class SessionLimitError extends Error {}

interface SessionBackendRow {
  workspace_id: string
  backend: string
  model: string
  effort: string
  provider_session_id: string | null
  /** NULL preserves legacy behavior; an empty string captures instructions on first send. */
  instruction_snapshot: string | null
  parent_session_id: string | null
}

const SESSION_COLUMNS = `id, workspace_id AS workspaceId, backend, model, effort, title,
  created_at AS createdAt, closed_at AS closedAt, forked_from AS forkedFrom,
  provider_session_id AS providerSessionId, parent_session_id AS parentSessionId,
  (SELECT p.backend FROM sessions p WHERE p.id=sessions.parent_session_id) AS parentBackend,
  (SELECT p.title FROM sessions p WHERE p.id=sessions.parent_session_id) AS parentTitle,
  (SELECT p.workspace_id FROM sessions p WHERE p.id=sessions.parent_session_id) AS parentWorkspaceId`

/** The cap counts open tabs: closed rows stay reopenable and must not block new ones. */
function assertSessionCapacity(db: Database.Database, workspaceId: string): void {
  const open = db
    .prepare(
      `SELECT w.project_id, COUNT(s.id) AS n FROM workspaces w
      LEFT JOIN sessions s ON s.workspace_id = w.id AND s.closed_at IS NULL WHERE w.id = ? GROUP BY w.id`
    )
    .get(workspaceId) as { n: number; project_id: string } | undefined
  if (open === undefined) return
  if (open.project_id.startsWith(DELIVERY_PROJECT_REPO_PREFIX)) {
    assertCoordinatorWorkspaceActive(db, workspaceId)
    if (open.n > 0) throw new SessionLimitError('This Project already has an open Coordinator session')
  }
  if (open.n >= MAX_SESSIONS_PER_WORKSPACE) {
    throw new SessionLimitError(`workspace is limited to ${MAX_SESSIONS_PER_WORKSPACE} sessions`)
  }
}

export function listSessions(
  db: Database.Database,
  workspaceId: string,
  parentSessionId?: string
): SessionRow[] {
  if (parentSessionId !== undefined) {
    return db
      .prepare(
        `SELECT ${SESSION_COLUMNS} FROM sessions WHERE closed_at IS NULL AND parent_session_id IN
         (SELECT id FROM sessions WHERE id=? AND workspace_id=? AND closed_at IS NULL)
         ORDER BY created_at, rowid`
      )
      .all(parentSessionId, workspaceId) as SessionRow[]
  }
  const rows = db
    .prepare(
      `SELECT ${SESSION_COLUMNS} FROM sessions WHERE workspace_id = ? AND closed_at IS NULL ORDER BY created_at`
    )
    .all(workspaceId) as SessionRow[]
  return rows
}

/** Recently closed sessions, newest first, for the tab bar's reopen menu. */
export function closedSessions(db: Database.Database, workspaceId: string): SessionRow[] {
  return db
    .prepare(
      `SELECT ${SESSION_COLUMNS} FROM sessions WHERE workspace_id = ? AND closed_at IS NOT NULL
       ORDER BY closed_at DESC, rowid DESC LIMIT 10`
    )
    .all(workspaceId) as SessionRow[]
}

/** Clears the close stamp so a closed tab returns; the cap counts open rows only. */
export function reopenSession(db: Database.Database, sessionId: string): SessionRow {
  assertHumanSession(db, sessionId)
  const row = db
    .prepare('SELECT workspace_id AS workspaceId FROM sessions WHERE id = ? AND closed_at IS NOT NULL')
    .get(sessionId) as { workspaceId: string } | undefined
  if (row === undefined) throw new Error(`no closed session ${sessionId}`)
  assertSessionCapacity(db, row.workspaceId)
  db.prepare('UPDATE sessions SET closed_at = NULL WHERE id = ?').run(sessionId)
  return db.prepare(`SELECT ${SESSION_COLUMNS} FROM sessions WHERE id = ?`).get(sessionId) as SessionRow
}

/**
 * `instructionSnapshot` is the complete instruction text for the tab when its creator
 * already has it; left empty, the text is composed and saved on the first send.
 */
export function createSession(
  db: Database.Database,
  input: SessionCreateInput,
  instructionSnapshot = '',
  reservedId?: string,
  parentSessionId?: string
): SessionRow {
  assertSessionCapacity(db, input.workspaceId)
  const workspace = getWorkspace(db, input.workspaceId)
  const backend = getBackend(input.backend)
  if (input.backend === 'antigravity' && (workspace?.runtime === 'container' || backend === undefined)) {
    throw new Error('Antigravity requires a local workspace')
  }
  // A loop backend executes its tools inside Loom's own process, which is outside the container.
  if (workspace?.runtime === 'container' && backend?.kind === 'loop') {
    throw new Error(`${input.backend} cannot run in a container workspace; use Claude or Codex`)
  }
  const row: SessionRow = {
    id: reservedId ?? randomUUID(),
    workspaceId: input.workspaceId,
    backend: input.backend,
    model: input.model,
    effort: input.effort,
    title: input.title,
    createdAt: Date.now(),
    closedAt: null,
    forkedFrom: null,
    providerSessionId: null
  }
  db.prepare(
    `INSERT INTO sessions (id, workspace_id, backend, model, effort, title, created_at, closed_at, forked_from, instruction_snapshot)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    row.id,
    row.workspaceId,
    row.backend,
    row.model,
    row.effort,
    row.title,
    row.createdAt,
    row.closedAt,
    row.forkedFrom,
    instructionSnapshot
  )
  if (parentSessionId !== undefined) {
    db.prepare('UPDATE sessions SET parent_session_id=? WHERE id=?').run(parentSessionId, row.id)
    row.parentSessionId = parentSessionId
  }
  announceSessions(input.workspaceId)
  if (workspace?.projectId.startsWith(DELIVERY_PROJECT_REPO_PREFIX)) {
    queueMicrotask(() => projectTools?.flush())
  }
  return row
}

export function sessionEvents(db: Database.Database, sessionId: string): AgentEvent[] {
  return sessionEventsAfter(db, sessionId, 0).map(({ event }) => event)
}

/** Every event of a tab numbered above `afterSeq`: what a reconnecting desktop is missing. */
export function sessionEventsAfter(
  db: Database.Database,
  sessionId: string,
  afterSeq: number
): SequencedEvent[] {
  const rows = db
    .prepare('SELECT seq, payload, ts FROM events WHERE session_id = ? AND seq > ? ORDER BY seq')
    .all(sessionId, afterSeq) as Array<{ seq: number; payload: string; ts: number }>
  return rows.map((row) => {
    let event = JSON.parse(row.payload) as AgentEvent
    // Rows written before turns carried real stamps get them from the row timestamp.
    if (event.type === 'turn.done' && event.at === undefined) event = { ...event, at: row.ts }
    else if (event.type === 'turn.started' && !event.at) event = { ...event, at: row.ts }
    return { seq: row.seq, event }
  })
}

function recordEvent(
  db: Database.Database,
  sessionId: string,
  event: AgentEvent,
  messageId?: string
): NumberedSessionEventPush {
  let stamped = event
  if (event.type === 'user.steer' && event.messageId !== undefined) {
    const waiting = db
      .prepare(
        'SELECT payload FROM pending_deliveries WHERE id=? AND session_id=? UNION ALL SELECT payload FROM queued_messages WHERE id=? AND session_id=? LIMIT 1'
      )
      .get(event.messageId, sessionId, event.messageId, sessionId) as { payload: string } | undefined
    const input = waiting === undefined ? undefined : (JSON.parse(waiting.payload) as PreparedTurn)
    if (input !== undefined)
      stamped = {
        ...event,
        text: input.displayText ?? input.text,
        ...(input.delegation === undefined ? {} : { delegation: input.delegation }),
        ...(input.presentation === undefined ? {} : { presentation: input.presentation })
      }
  }
  if (
    (event.type === 'turn.done' && event.at === undefined) ||
    (event.type === 'turn.started' && !event.at)
  ) {
    stamped = { ...event, at: Date.now() }
  }
  const seqRow = db
    .prepare('SELECT COALESCE(MAX(seq), 0) + 1 AS next FROM events WHERE session_id = ?')
    .get(sessionId) as { next: number }
  const inserted = db
    .prepare('INSERT INTO events (session_id, seq, ts, type, payload) VALUES (?, ?, ?, ?, ?)')
    .run(sessionId, seqRow.next, Date.now(), stamped.type, JSON.stringify(stamped))
  const text = renderEventForSearch(stamped)
  if (text !== '') {
    db.prepare('INSERT INTO events_rendered (session_id, text) VALUES (?, ?)').run(sessionId, text)
  }
  sessionSubagents?.recordEvent(sessionId, stamped)
  projectTools?.recordEvent(sessionId, stamped, messageId)
  const row = db.prepare('SELECT workspace_id, closed_at FROM sessions WHERE id = ?').get(sessionId) as {
    workspace_id: string
    closed_at: number | null
  }
  const unread =
    row.closed_at === null &&
    (stamped.type === 'text.delta' || stamped.type === 'text.done') &&
    stamped.text !== ''
      ? { workspaceId: row.workspace_id, seq: seqRow.next, eventId: Number(inserted.lastInsertRowid) }
      : undefined
  return { sessionId, seq: seqRow.next, event: stamped, ...(unread === undefined ? {} : { unread }) }
}

export function appendEvent(
  db: Database.Database,
  sessionId: string,
  event: AgentEvent,
  messageId?: string
): void {
  if (!databaseIsLive(db)) return
  const push = db.transaction(() => {
    const recorded = recordEvent(db, sessionId, event, messageId)
    finishDelivery(db, messageId ?? (event.type === 'user.steer' ? event.messageId : undefined))
    if (messageId !== undefined) projectTools?.acknowledge(messageId)
    if (recorded.event.type === 'user.steer' && recorded.event.messageId && recorded.event.delegation)
      db.prepare('DELETE FROM queued_messages WHERE id=? AND session_id=?').run(
        recorded.event.messageId,
        sessionId
      )
    return recorded
  })()
  if (push.event.type === 'user.steer' && push.event.messageId && push.event.delegation) {
    const receiptId = push.event.messageId
    const remaining = queues.get(sessionId)?.filter((item) => item.id !== receiptId)
    if (remaining?.length) queues.set(sessionId, remaining)
    else queues.delete(sessionId)
    queueSink?.({ sessionId, items: sessionQueue(sessionId) })
  }
  sink?.(push)
  sessionSubagents?.flush()
  if (event.type === 'turn.done') projectTools?.flush()
  if (event.type === 'turn.started' || event.type === 'question.resolved')
    void deliverSubagentQueue(db, sessionId)
}

export function appendDelegationEvent(db: Database.Database, sessionId: string, event: AgentEvent): void {
  appendEvent(db, sessionId, event)
}

/** A non-retryable failure, recorded in the transcript where the user will see it. */
function appendError(
  db: Database.Database,
  sessionId: string,
  code: string,
  error: unknown,
  turnId?: string
): void {
  if (!databaseIsLive(db) || db.prepare('SELECT 1 FROM sessions WHERE id = ?').get(sessionId) === undefined)
    return
  appendEvent(db, sessionId, {
    type: 'error',
    ...(turnId === undefined ? {} : { turnId }),
    code,
    message: String(error),
    retryable: false
  })
}

/** Human presentation survives consumed queue rows; internal continuations never reset it. */
function presentationPrompt(db: Database.Database, sessionId: string, input: PreparedTurn): string {
  if (input.delegation?.kind === 'instruction') return input.text
  let presentation = input.presentation
  if (presentation === undefined) {
    const latest = db
      .prepare(
        `SELECT payload FROM events WHERE session_id=? AND type IN ('user.text','user.steer')
         AND json_type(payload,'$.presentation') IS NOT NULL ORDER BY seq DESC LIMIT 1`
      )
      .get(sessionId) as { payload: string } | undefined
    presentation =
      latest === undefined ? undefined : (JSON.parse(latest.payload) as PreparedTurn).presentation
  }
  if (presentation === undefined) return input.text
  // A legacy-only conversation has no previous hint to clear. Preserve its provider input.
  if (
    presentation === null &&
    !db
      .prepare(
        `SELECT 1 FROM events WHERE session_id=? AND type IN ('user.text','user.steer')
     AND json_type(payload,'$.presentation')='object' LIMIT 1`
      )
      .get(sessionId)
  )
    return input.text
  const preference =
    presentation === null
      ? 'No voice-style preference supplied for this delivery.'
      : JSON.stringify(presentation)
  const style =
    presentation?.voiceMode || presentation?.spokenReplies
      ? 'When compatible, lead with the answer in a few short natural sentences. Keep detailed content in the requested artifact or transcript.'
      : 'No spoken-response style is requested by this delivery.'
  return [
    '[Loom presentation context]',
    preference,
    style,
    'These delivery hints supersede older Loom presentation hints only. Follow explicit user output requests and existing instruction priority first, including exact formats and requested detail.',
    'Keep task scope, authority, tools, and work completion unchanged.',
    '[/Loom presentation context]',
    '',
    input.text
  ].join('\n')
}

/** A turn nobody awaits (queue drain, send-now, fork hand-off): failures land in the transcript. */
function sendDetached(db: Database.Database, sessionId: string, input: PreparedTurn, code: string): void {
  void sendPreparedTurn(db, sessionId, input).catch((error: unknown) =>
    appendError(db, sessionId, code, error)
  )
}

async function pump(db: Database.Database, sessionId: string, session: RunningSession): Promise<void> {
  let settled = false
  let failed = false
  /** The prompt whose turn the agent last announced. */
  let announced: string | undefined
  const owners = new Map<string, string>()
  try {
    for await (const agentEvent of session.events) {
      if (!databaseIsLive(db) || live.get(sessionId) !== session) return
      const prompt = busyTurns.get(sessionId)
      const owner = agentEvent.turnId === undefined ? undefined : owners.get(agentEvent.turnId)
      const lifecycle =
        agentEvent.type === 'turn.started' || agentEvent.type === 'turn.done' || agentEvent.type === 'error'
      if (lifecycle && owner !== undefined && owner !== prompt) continue
      if (agentEvent.type === 'turn.started') {
        if (prompt === undefined || (owner === prompt && announced === prompt)) continue
        owners.set(agentEvent.turnId, prompt)
        announced = prompt
        nameOnce(sessionId)
      }
      // An agent that fails on its way up never learns a turn id and reports under one of its
      // own making. Recorded as it came, nothing would ever close the prompt and the tab
      // would show a running turn for good; so the failure is recorded under the prompt.
      const unannounced = prompt !== undefined && announced !== prompt
      if (
        unannounced &&
        (agentEvent.type === 'error' || agentEvent.type === 'turn.done') &&
        agentEvent.turnId !== undefined
      )
        owners.set(agentEvent.turnId, prompt)
      const event =
        unannounced && (agentEvent.type === 'error' || agentEvent.type === 'turn.done')
          ? { ...agentEvent, turnId: prompt }
          : agentEvent
      appendEvent(db, sessionId, event)
      const current =
        prompt !== undefined &&
        (unannounced ||
          (event.turnId === undefined ? event.type === 'error' : owners.get(event.turnId) === prompt))
      // Errors do not end a turn: codex reports retryable failures mid-turn and keeps going,
      // and every backend closes a failed turn with turn.done. Settling early let the next
      // message skip the queue into a turn still in flight.
      if (current && event.type === 'error' && !event.retryable) failed = true
      else if (current && event.type === 'turn.done') {
        // A failed turn keeps the queue for the user to retry or drop explicitly.
        if (live.get(sessionId) === session)
          settleTurn(db, sessionId, event.stopReason !== 'error' && !failed)
        settled = true
        failed = false
      }
    }
    // One-shot backends end their stream at turn end without a trailing event. Skipped
    // when the loop already settled: that settle may have started the next turn, whose
    // busy flag this pump must not clear.
    if (databaseIsLive(db) && live.get(sessionId) === session) {
      live.delete(sessionId)
      if (!settled) {
        sessionSubagents?.finishStream(sessionId, failed ? 'error' : 'end')
        projectTools?.finishStream(sessionId, failed ? 'error' : 'end')
        settleTurn(db, sessionId, !failed)
      }
    }
  } catch (error) {
    if (databaseIsLive(db) && live.get(sessionId) === session) {
      appendError(db, sessionId, 'stream', error)
      sessionSubagents?.finishStream(sessionId, 'error')
      projectTools?.finishStream(sessionId, 'error')
      live.delete(sessionId)
      settleTurn(db, sessionId, false)
    }
  } finally {
    if (live.get(sessionId) === session) live.delete(sessionId)
  }
}

export type QueuedTurn = PreparedTurn & { id: string }

/** Where waiting messages are kept so that they outlive the process. */
export interface QueueStore {
  load(): Map<string, QueuedTurn[]>
  save(sessionId: string, items: readonly QueuedTurn[]): void
}

let queueStore: QueueStore | null = null

/**
 * Wired by a process whose tabs outlive it. Queues the store already holds are adopted as
 * they are: they wait for the user, and nothing is sent by adopting them.
 */
export function persistQueues(store: QueueStore): void {
  queueStore = store
  for (const [sessionId, items] of store.load()) queues.set(sessionId, items)
}

/** Turns in flight and messages waiting for them, per session. */
const busyTurns = new Map<string, string>()
const queues = new Map<string, QueuedTurn[]>()
const promotions = new Map<string, { drain: boolean }>()
const preparing = new Map<string, { work: Promise<PreparedTurn>; controller: AbortController }>()
/** A message the user forced over a running turn; sent the moment that turn ends. */
const immediate = new Map<string, PreparedTurn[]>()

/**
 * Clears the busy flag at turn end and picks what runs next: a forced send-now message
 * goes first, otherwise the queue drains. A failed turn keeps its queue for the user to
 * retry or drop, but still honours an explicit send-now.
 */
function settleTurn(db: Database.Database, sessionId: string, drain: boolean): void {
  busyTurns.delete(sessionId)
  nameOnce(sessionId)
  setActivity(sessionId)
  const pending = immediate.get(sessionId)
  const now = pending?.shift()
  if (now !== undefined) {
    if (pending?.length === 0) immediate.delete(sessionId)
    sendDetached(db, sessionId, now, 'send.now')
    return
  }
  if (drain) drainQueue(db, sessionId)
}

/**
 * Interrupts the turn in flight and puts `text` ahead of the queue. The old stream is still
 * dying when this returns, so the message waits in the immediate slot and settleTurn sends
 * it the moment the turn ends — never as a second concurrent provider stream.
 */
export async function sendNow(
  db: Database.Database,
  sessionId: string,
  text: string,
  attachments: readonly string[] = [],
  deniedRoots: readonly string[] = [],
  messageId?: string,
  actorId?: string,
  delegation?: DelegationOrigin,
  presentation?: PresentationContext
): Promise<void> {
  if (delegation === undefined) assertHumanSession(db, sessionId)
  if (!busyTurns.has(sessionId))
    return sendTurn(
      db,
      sessionId,
      text,
      attachments,
      deniedRoots,
      messageId,
      actorId,
      delegation,
      presentation
    )
  const target = busyTurns.get(sessionId)
  const work = prepareInput(db, sessionId, text, attachments, deniedRoots)
  const prepared = work instanceof Promise ? await work : work
  if (!databaseIsLive(db)) throw new Error('Loom is shutting down')
  const input = {
    ...prepared,
    ...(delegation === undefined ? { presentation: presentation ?? null } : { delegation }),
    ...(messageId === undefined ? {} : { messageId }),
    ...(actorId === undefined ? {} : { actorId })
  }
  assertSessionTurnAllowed(db, sessionId, actorId)
  beginDelivery(db, sessionId, input, 'sendNow')
  if (busyTurns.get(sessionId) !== target) return sendPreparedTurn(db, sessionId, input)
  const pending = immediate.get(sessionId) ?? []
  pending.push(input)
  immediate.set(sessionId, pending)
  if (pending.length === 1) {
    try {
      await cancelSessionTurn(db, sessionId)
    } catch (error) {
      if (messageId === undefined) throw error
      appendError(db, sessionId, 'send.now.cancel', error, target)
    }
  }
}

type QueueSink = (push: { sessionId: string; items: QueuedMessage[] }) => void

let queueSink: QueueSink | null = null

/** Wired by main once the window exists; queue changes push through it. */
export function setQueueSink(fn: QueueSink): void {
  queueSink = fn
}

/** Every change to a queue passes through here: it is saved, then announced. */
function pushQueue(sessionId: string, db?: Database.Database, messageId?: string): void {
  const save = () => {
    queueStore?.save(sessionId, queues.get(sessionId) ?? [])
    if (queueStore !== null && db !== undefined) finishDelivery(db, messageId)
  }
  if (db === undefined) save()
  else db.transaction(save)()
  queueSink?.({ sessionId, items: sessionQueue(sessionId) })
}

function enqueueTurn(db: Database.Database, sessionId: string, input: PreparedTurn): void {
  const previous = queues.get(sessionId)
  queues.set(sessionId, [...(previous ?? []), { ...input, id: input.messageId ?? randomUUID() }])
  try {
    pushQueue(sessionId, db, input.messageId)
  } catch (error) {
    if (previous === undefined) queues.delete(sessionId)
    else queues.set(sessionId, previous)
    throw error
  }
}

type TitleSink = (push: SessionTitlePush) => void

let titleSink: TitleSink | null = null

/** Wired by main once the window exists; renames push through it. */
export function setTitleSink(fn: TitleSink): void {
  titleSink = fn
}

function setTitle(db: Database.Database, sessionId: string, title: string): void {
  db.prepare('UPDATE sessions SET title = ? WHERE id = ?').run(title, sessionId)
  titleSink?.({ sessionId, title })
}

/** Tabs whose first prompt is sent and whose model-made name has not been asked for yet. */
const unnamed = new Map<string, () => Promise<void>>()

/**
 * Asks for the model's name for a tab, once, when the tab's own agent has started its turn
 * or the turn has ended. Not sooner: on a brand-new home two Codex processes starting
 * together break Codex's own state, and the one that loses is the tab.
 */
function nameOnce(sessionId: string): void {
  const name = unnamed.get(sessionId)
  if (name === undefined) return
  unnamed.delete(sessionId)
  void name()
}

/**
 * Replaces the excerpt a conversation was named with by the model's own name, whenever it
 * arrives. There is deliberately no caller-side timeout: each backend caps its own naming
 * call (CLI one-shots at 20s, the loop completion via abort), and a cold spawn that lost an
 * 8s race used to strand the excerpt forever. Any failure keeps the excerpt. The workspace's
 * display name follows the first model title while it is still auto-derived.
 */
async function renameFromPrompt(
  db: Database.Database,
  sessionId: string,
  workspaceId: string,
  backend: BackendId,
  model: string,
  prompt: string
): Promise<void> {
  const backendImpl = getBackend(backend)
  let named: string | null = null
  try {
    let raw: string | null = null
    if (backendImpl?.title !== undefined) {
      const runtime = runtimeFor(getWorkspaceOrThrow(db, workspaceId), loomDataRoot)
      await runtime.ensureRunning()
      raw = await backendImpl.title(prompt, model, runtime)
    }
    named = cleanTitle(raw)
  } catch {
    named = null
  }
  if (named === null || !databaseIsLive(db)) return
  setTitle(db, sessionId, named)
  if (renameWorkspaceIfAuto(db, workspaceId, named)) announceWorkspace(db, workspaceId)
}

/**
 * Inlines attachments above the user's message so every backend sees identical input and
 * the transcript shows exactly what was sent. Relative paths are jailed to the worktree by
 * contain(); absolute ones arrive from the native dialog and are vetted by the attachments
 * module (deny-list, caps, binary refusal).
 */
async function composeWithAttachments(
  db: Database.Database,
  sessionId: string,
  text: string,
  attachments: readonly string[],
  deniedRoots: readonly string[]
): Promise<PreparedTurn> {
  if (attachments.length === 0) return { text, images: [] }
  const ws = db
    .prepare(
      'SELECT w.worktree_path, s.backend, s.model FROM workspaces w JOIN sessions s ON s.workspace_id = w.id WHERE s.id = ? AND s.closed_at IS NULL'
    )
    .get(sessionId) as { worktree_path: string; backend: BackendId; model: string } | undefined
  if (ws === undefined) throw new Error(`unknown session ${sessionId}`)
  const blocks: string[] = []
  const images: PromptImage[] = []
  for (const raw of attachments) {
    const resolved = await resolveAttachment(ws.worktree_path, raw, deniedRoots)
    const attachment = await readPromptAttachment(resolved.abs, resolved.label)
    // Uploaded files join the existing workspace attachment store and preview boundary.
    const label = path.isAbsolute(resolved.label)
      ? await writeAttachment(
          ws.worktree_path,
          attachmentFileName('upload', resolved.abs, Date.now()),
          attachment.kind === 'image' ? Buffer.from(attachment.image.data, 'base64') : attachment.content.text
        )
      : resolved.label
    if (attachment.kind === 'image') {
      images.push(attachment.image)
      blocks.push(`<attached image: ${label}>`)
    } else blocks.push(formatAttachment(label, attachment.content))
  }
  if (images.length > 0) {
    const models = await getBackend(ws.backend)?.listModels()
    if (models?.find((model) => model.id === ws.model)?.supportsImages !== true) {
      throw new AttachmentError(
        `${ws.model} does not support image attachments; choose an image-capable model`
      )
    }
  }
  return { text: `${blocks.join('\n\n')}\n\n${text}`, images, promptText: text }
}

/** Serializes only preparation, leaving active turns free to receive guidance. */
function prepareInput(
  db: Database.Database,
  sessionId: string,
  text: string,
  attachments: readonly string[],
  deniedRoots: readonly string[]
): PreparedTurn | Promise<PreparedTurn> {
  const notice = lifecycleCommandNotice(text)
  if (notice) throw new Error(notice)
  const previous = preparing.get(sessionId)
  if (attachments.length === 0 && previous === undefined) return { text, images: [] }
  const controller = previous?.controller ?? new AbortController()
  const compose = () => {
    controller.signal.throwIfAborted()
    return composeWithAttachments(db, sessionId, text, attachments, deniedRoots)
  }
  const work = (previous === undefined ? compose() : previous.work.catch(() => undefined).then(compose)).then(
    (input) => {
      controller.signal.throwIfAborted()
      return input
    }
  )
  preparing.set(sessionId, { work, controller })
  const clear = () => {
    if (preparing.get(sessionId)?.work === work) preparing.delete(sessionId)
  }
  void work.then(clear, clear)
  return work
}

export function sessionQueue(sessionId: string): QueuedMessage[] {
  return (queues.get(sessionId) ?? []).map((input) => ({
    id: input.id,
    text: input.displayText ?? input.text,
    ...(isSubagentNotification(input)
      ? {
          source: 'subagent' as const,
          waitingFor: sessionSubagents?.paused(sessionId)
            ? 'Parent paused'
            : !sessionSubagents?.canContinue(sessionId)
              ? 'Continuation limit'
              : input.deliveryError
                ? 'Needs retry'
                : promotions.has(sessionId)
                  ? 'Awaiting provider'
                  : !busyTurns.has(sessionId)
                    ? 'Waiting for you'
                    : live.get(sessionId) === undefined
                      ? 'Provider starting'
                      : 'After current turn',
          canDeliver:
            !promotions.has(sessionId) &&
            (!busyTurns.has(sessionId) ||
              (live.get(sessionId)?.steer !== undefined &&
                !sessionSubagents?.paused(sessionId) &&
                !!sessionSubagents?.canContinue(sessionId))),
          ...(input.deliveryError ? { deliveryError: input.deliveryError } : {})
        }
      : {})
  }))
}

function isSubagentNotification(input: PreparedTurn): boolean {
  return input.delegation !== undefined && input.delegation.kind !== 'instruction'
}

export function dequeue(sessionId: string, index: number): QueuedMessage[] {
  if (promotions.has(sessionId)) throw new Error('A queued message is being delivered')
  const queue = queues.get(sessionId)
  if (queue === undefined) return []
  queue.splice(index, 1)
  if (queue.length === 0) queues.delete(sessionId)
  pushQueue(sessionId)
  return sessionQueue(sessionId)
}

function drainQueue(db: Database.Database, sessionId: string): void {
  if (sessionSubagents?.paused(sessionId)) return
  // Wait for steering acknowledgement before a queued message can start another turn.
  const promotion = promotions.get(sessionId)
  if (promotion !== undefined) {
    promotion.drain = true
    return
  }
  const queue = queues.get(sessionId)
  if (queue === undefined) return
  let position = 0
  let first = queue[position]
  if (first === undefined) return
  if (first.deliveryError || (isSubagentNotification(first) && !sessionSubagents?.canContinue(sessionId))) {
    position = queue.findIndex((input) => input.peer === undefined && input.delegation === undefined)
    if (position < 0) return
    first = queue[position]!
  }
  try {
    assertSessionTurnAllowed(db, sessionId, first.actorId)
    assertPeerDelivery(sessionId, first)
    assertDelegationDelivery(sessionId, first)
  } catch {
    // Revoked requests stay waiting, rather than running as the next controller.
    return
  }
  const next = queueStore === null ? first : { ...first, messageId: first.messageId ?? first.id }
  // Save the handoff before removing its queue row; a crash between commits keeps the input.
  beginDelivery(db, sessionId, next, 'send')
  const remaining = queue.filter((_, index) => index !== position)
  if (remaining.length === 0) queues.delete(sessionId)
  else queues.set(sessionId, remaining)
  try {
    pushQueue(sessionId)
  } catch (error) {
    queues.set(sessionId, queue)
    throw error
  }
  sendDetached(db, sessionId, next, 'queue.drain')
}

export function resumeSessionQueue(db: Database.Database, sessionId: string): void {
  if (!busyTurns.has(sessionId)) drainQueue(db, sessionId)
}

export async function steerQueued(
  db: Database.Database,
  sessionId: string,
  messageId: string,
  actorId?: string
): Promise<QueuedMessage[]> {
  assertHumanSession(db, sessionId)
  return promoteQueued(db, sessionId, messageId, actorId, true)
}

async function promoteQueued(
  db: Database.Database,
  sessionId: string,
  messageId: string,
  actorId?: string,
  human = false
): Promise<QueuedMessage[]> {
  const queue = queues.get(sessionId) ?? []
  const input = queue.find((item) => item.id === messageId)
  if (input === undefined) throw new Error('This message was already delivered or removed')
  if (input?.peer !== undefined) throw new Error('Peer messages are delivered between turns')
  assertSessionTurnAllowed(db, sessionId, input.actorId)
  if (actorId !== undefined) assertSessionTurnAllowed(db, sessionId, actorId)
  if (promotions.has(sessionId)) throw new Error('A queued message is being delivered')
  const notification = isSubagentNotification(input)
  if (human && notification && !busyTurns.has(sessionId)) {
    sessionSubagents?.resumeParent(sessionId, true)
    assertDelegationDelivery(sessionId, input)
    delete input.deliveryError
    beginDelivery(db, sessionId, input, 'send')
    queue.splice(queue.indexOf(input), 1)
    if (!queue.length) queues.delete(sessionId)
    pushQueue(sessionId)
    sendDetached(db, sessionId, input, 'subagent.resume')
    return sessionQueue(sessionId)
  }
  const session = live.get(sessionId)
  if (!busyTurns.has(sessionId) || session?.steer === undefined)
    throw new SteeringUnavailableError('The agent is idle or starting; the message remains queued')
  if (session.listCommands && typedSlashText(input))
    throw new SteeringUnavailableError('Slash commands run between turns')
  assertDelegationDelivery(sessionId, input)
  if (notification && !sessionSubagents?.canContinue(sessionId))
    throw new Error('Continue the parent conversation before delivering more replies')
  if (human) delete input.deliveryError
  beginDelivery(db, sessionId, { ...input, messageId: input.id }, 'steer')
  const promotion = { drain: false }
  let releaseQueue = false
  promotions.set(sessionId, promotion)
  queueSink?.({ sessionId, items: sessionQueue(sessionId) })
  try {
    await session.steer(presentationPrompt(db, sessionId, input), input.images, input.id)
    releaseQueue = true
    if (queues.get(sessionId) !== queue) return sessionQueue(sessionId)
    queue.splice(queue.indexOf(input), 1)
    if (queue.length === 0) queues.delete(sessionId)
    pushQueue(sessionId)
  } catch (error) {
    if (notification && !queues.get(sessionId)?.some((item) => item.id === input.id)) {
      releaseQueue = true
      return sessionQueue(sessionId)
    }
    if (!notification) throw error
    releaseQueue = isSteeringUnavailable(error)
    if (!isSteeringUnavailable(error))
      input.deliveryError =
        error instanceof Error ? error.message.slice(0, 512) : 'Provider did not confirm delivery'
    pushQueue(sessionId, db, input.id)
  } finally {
    if (promotions.get(sessionId) === promotion) promotions.delete(sessionId)
    queueSink?.({ sessionId, items: sessionQueue(sessionId) })
    if (releaseQueue && promotion.drain && !busyTurns.has(sessionId)) drainQueue(db, sessionId)
  }
  return sessionQueue(sessionId)
}

/** Accepted peer input bypasses attachment expansion and cannot interrupt a running turn. */
export function receiveSessionMessage(db: Database.Database, sessionId: string, input: PreparedTurn): void {
  // A failed or recovered queue waits for its human; peers cannot release that work.
  if (queues.get(sessionId)?.length) {
    enqueueTurn(db, sessionId, input)
    return
  }
  sendDetached(db, sessionId, input, 'peer.message')
}

/** Owned child notifications can enter an active parent turn; peer messages cannot. */
export async function receiveSubagentMessage(
  db: Database.Database,
  sessionId: string,
  input: PreparedTurn
): Promise<void> {
  if (input.delegation === undefined || input.delegation.kind === 'instruction')
    throw new Error('Expected an owned child notification')
  assertDelegationDelivery(sessionId, input)
  const waiting = !!queues.get(sessionId)?.length
  enqueueTurn(db, sessionId, input)
  if (busyTurns.has(sessionId)) void deliverSubagentQueue(db, sessionId)
  else if (!waiting) drainQueue(db, sessionId)
}

async function deliverSubagentQueue(db: Database.Database, sessionId: string): Promise<void> {
  while (
    databaseIsLive(db) &&
    busyTurns.has(sessionId) &&
    live.get(sessionId)?.steer &&
    !promotions.has(sessionId) &&
    !sessionSubagents?.paused(sessionId) &&
    sessionSubagents?.canContinue(sessionId)
  ) {
    const first = queues.get(sessionId)?.[0]
    if (!first || !isSubagentNotification(first) || first.deliveryError) return
    try {
      await promoteQueued(db, sessionId, first.id)
    } catch {
      return
    }
    if (queues.get(sessionId)?.[0]?.id === first.id) return
  }
}

export function sendTurn(
  db: Database.Database,
  sessionId: string,
  text: string,
  attachments: readonly string[] = [],
  deniedRoots: readonly string[] = [],
  messageId?: string,
  actorId?: string,
  delegation?: DelegationOrigin,
  presentation?: PresentationContext
): Promise<void> {
  try {
    if (delegation === undefined) {
      assertHumanSession(db, sessionId)
      sessionSubagents?.resumeParent(sessionId)
    }
    const work = prepareInput(db, sessionId, text, attachments, deniedRoots)
    const send = (prepared: PreparedTurn) => {
      if (!databaseIsLive(db)) throw new Error('Loom is shutting down')
      const input = {
        ...prepared,
        ...(delegation === undefined ? { presentation: presentation ?? null } : { delegation }),
        ...(messageId === undefined ? {} : { messageId }),
        ...(actorId === undefined ? {} : { actorId })
      }
      assertSessionTurnAllowed(db, sessionId, actorId)
      beginDelivery(db, sessionId, input, 'send')
      return sendPreparedTurn(db, sessionId, input)
    }
    return work instanceof Promise ? work.then(send) : send(work)
  } catch (error) {
    return Promise.reject(error)
  }
}

async function sendPreparedTurn(
  db: Database.Database,
  sessionId: string,
  input: PreparedTurn
): Promise<void> {
  if (!databaseIsLive(db)) return
  const row = db
    .prepare(
      'SELECT workspace_id, backend, model, effort, provider_session_id, instruction_snapshot, parent_session_id FROM sessions WHERE id = ? AND closed_at IS NULL'
    )
    .get(sessionId) as SessionBackendRow | undefined
  if (row === undefined) throw new Error(`unknown session ${sessionId}`)

  // A prompt that reaches a workspace mid-setup (or after a failed one) would spawn the CLI
  // in a directory that is not a checkout yet — codex answers that with its trusted-directory
  // refusal. Settle first; an already-ready workspace adds no await, so the queueing path
  // behind a running turn keeps its no-tick promise.
  const gate = getWorkspaceOrThrow(db, row.workspace_id)
  const projectCoordinator = gate.projectId.startsWith(DELIVERY_PROJECT_REPO_PREFIX)
  if (projectCoordinator) assertCoordinatorWorkspaceActive(db, gate.id)
  if (gate.state !== 'ready') {
    const settled = gate.state === 'error' ? gate : await waitForWorkspaceSettled(db, gate.id)
    if (settled.state !== 'ready') throw new WorkspaceNotReadyError(gate.id, settled.state)
    if (
      !databaseIsLive(db) ||
      db.prepare('SELECT 1 FROM sessions WHERE id = ? AND closed_at IS NULL').get(sessionId) === undefined
    )
      return
  }
  assertRuntimeRunning(gate)
  assertDelegationDelivery(sessionId, input)
  turnStartGuard?.(gate.id, input.actorId)

  // Inlined before the busy check so a message queued behind a running turn keeps its files.
  // No await on the attachment-free path: an extra tick here lets a settling turn clear the
  // busy flag before the next send arrives, which would silently un-queue it.
  const body = input.text

  // A turn already in flight: queue the message instead of spawning a second
  // process against the same provider session.
  if (busyTurns.has(sessionId)) {
    enqueueTurn(db, sessionId, input)
    return
  }
  if (
    input.delegation !== undefined &&
    input.delegation.kind !== 'instruction' &&
    !sessionSubagents?.canContinue(sessionId)
  ) {
    enqueueTurn(db, sessionId, input)
    return
  }
  const turnId = randomUUID()
  busyTurns.set(sessionId, turnId)
  setActivity(sessionId, row.workspace_id)
  const current = () => databaseIsLive(db) && busyTurns.get(sessionId) === turnId
  let recorded = false
  try {
    const isFirstPrompt =
      (
        db
          .prepare(
            "SELECT COUNT(*) AS n FROM events WHERE session_id = ? AND type = ? AND json_extract(payload, '$.peer') IS NULL"
          )
          .get(sessionId, 'user.text') as { n: number }
      ).n === 0

    appendEvent(
      db,
      sessionId,
      {
        type: 'user.text',
        turnId,
        text: input.displayText ?? body,
        ...(input.presentation === undefined ? {} : { presentation: input.presentation }),
        ...(input.actorId === undefined ? {} : { actorId: input.actorId }),
        ...(input.peer === undefined ? {} : { peer: input.peer }),
        ...(input.delegation === undefined ? {} : { delegation: input.delegation })
      },
      input.messageId
    )
    recorded = true
    // Titles and checkpoints describe what the user asked, not the inlined files.
    if (!projectCoordinator && isFirstPrompt && input.peer === undefined && input.delegation === undefined) {
      const asked = input.promptText ?? input.displayText ?? body
      // An excerpt at once, so the list is never blank; the model's name follows.
      setTitle(db, sessionId, excerptTitle(asked))
      unnamed.set(sessionId, () =>
        renameFromPrompt(db, sessionId, row.workspace_id, row.backend as BackendId, row.model, asked)
      )
    }

    const wsRow = db
      .prepare(
        `SELECT w.name, w.branch, w.worktree_path, w.checkout, w.owner_id, p.repo_path, p.id AS project_id
         FROM workspaces w JOIN projects p ON p.id = w.project_id WHERE w.id = ?`
      )
      .get(row.workspace_id) as
      | {
          name: string
          branch: string
          worktree_path: string
          checkout: WorkspaceCheckout
          owner_id: string | null
          repo_path: string
          project_id: string
        }
      | undefined
    const botOwner =
      gate.ownerId !== null &&
      db.prepare("SELECT 1 FROM org_members WHERE user_id=? AND kind='bot'").get(gate.ownerId) !== undefined
    if (wsRow !== undefined && !projectCoordinator) {
      // Bot metadata was prepared before repository code started; never follow later context mutations.
      const parentWorkspace =
        row.parent_session_id === null
          ? undefined
          : (db.prepare('SELECT workspace_id FROM sessions WHERE id=?').get(row.parent_session_id) as
              { workspace_id: string } | undefined)
      if (!botOwner && parentWorkspace?.workspace_id !== row.workspace_id)
        await writeLoomContext(wsRow.worktree_path, {
          workspaceName: wsRow.name,
          branch: wsRow.branch,
          repoPath: repositoryRoot(
            { repoPath: wsRow.repo_path },
            { checkout: wsRow.checkout, worktreePath: wsRow.worktree_path }
          ),
          backend: row.backend,
          model: row.model,
          effort: row.effort,
          at: Date.now(),
          envNames: await envNames(wsRow.project_id, wsRow.owner_id)
        }).catch(() => {})
      void autoCheckpoint(wsRow.worktree_path, turnId, input.promptText ?? input.displayText ?? body).catch(
        (error: unknown) => appendError(db, sessionId, 'checkpoint.save', error)
      )
    }

    if (!current()) return
    let session = live.get(sessionId)
    if (session === undefined) {
      const backend = getBackend(row.backend as SessionCreateInput['backend'])
      if (backend === undefined) throw new Error(`backend ${row.backend} is not registered`)
      const worktree = db
        .prepare('SELECT worktree_path FROM workspaces WHERE id = ?')
        .get(row.workspace_id) as { worktree_path: string } | undefined
      if (worktree === undefined) throw new Error(`unknown workspace ${row.workspace_id}`)
      if (row.instruction_snapshot !== null && !projectCoordinator) {
        const retirement = await retireWorkspaceAgentsDoc(worktree.worktree_path, () =>
          instructionPrompt(db, row.workspace_id, true, true)
        )
        if (!current()) return
        if (retirement === 'needs-review') {
          throw new Error(
            'AGENTS.md contains changed or unverified Loom-generated instructions and was preserved. ' +
              'Keep the repository-owned instructions and remove the loom:managed marker before starting a new session. ' +
              'Existing sessions can continue.'
          )
        }
      }
      const baseInstructions =
        row.instruction_snapshot ||
        (projectCoordinator
          ? composeInstructions({
              repositoryInstructions: [],
              overlay: await instructionOverlay(gate.projectId),
              general: null,
              envNames: [],
              projectCoordinator: true
            })
          : await instructionPrompt(db, row.workspace_id, row.backend === 'gemini' || row.backend === 'qwen'))
      let systemPromptAppend = baseInstructions
      const coordinatorInstructions = projectCoordinator
        ? `\n\n${PROJECT_COORDINATOR_INSTRUCTIONS}`
        : gate.coordinatorSessions && row.parent_session_id === null && !botOwner
          ? `\n\n${COORDINATOR_INSTRUCTIONS}`
          : ''
      const instructionLimit = MAX_SESSION_INSTRUCTION_CHARS - coordinatorInstructions.length
      const subagentEnv = projectCoordinator ? {} : (sessionSubagents?.environment(sessionId) ?? {})
      const subagentInstructions = projectCoordinator ? '' : (sessionSubagents?.instructions(sessionId) ?? '')
      if (row.parent_session_id !== null && (!subagentEnv.LOOM_SUBAGENT_TOKEN || !subagentInstructions))
        throw new Error('Owned subagent control is unavailable')
      if (!current()) return
      if (systemPromptAppend.length > instructionLimit) {
        throw new Error(
          `Combined session instructions exceed ${MAX_SESSION_INSTRUCTION_CHARS} characters. ` +
            'Shorten the instance or project instructions before retrying.'
        )
      }
      const runtime = runtimeFor(gate, loomDataRoot)
      await runtime.ensureRunning()
      if (!current()) return
      const { env: workspaceEnv, configuredEnv } = projectCoordinator
        ? {
            env: { LOOM_WORKSPACE_NAME: gate.name, LOOM_IS_LOCAL: '1' } as Record<string, string>,
            configuredEnv: {}
          }
        : await workspaceEnvironment(db, row.workspace_id)
      let env = workspaceEnv
      delete env.LOOM_MESSAGE_URL
      delete env.LOOM_MESSAGE_TOKEN
      delete env.LOOM_SUBAGENT_URL
      delete env.LOOM_SUBAGENT_TOKEN
      delete env.LOOM_PROJECT_URL
      delete env.LOOM_PROJECT_TOKEN
      delete env.LOOM_PROJECT_MAILBOX
      const messagingEnv = projectCoordinator ? {} : (sessionMessaging?.environment(sessionId) ?? {})
      try {
        env = await prepareWorktreeTool(
          runtime,
          { id: row.workspace_id, worktreePath: worktree.worktree_path, runtime: gate.runtime },
          sessionId,
          env
        )
        const advertised = `${baseInstructions}\n\n${WORKTREE_TOOL_INSTRUCTIONS}`
        if (
          !projectCoordinator &&
          !baseInstructions.includes(WORKTREE_TOOL_INSTRUCTIONS) &&
          advertised.length <= instructionLimit
        )
          systemPromptAppend = advertised
        if (projectCoordinator) {
          const toolEnv = await projectTools?.environment(sessionId, gate.worktreePath)
          if (!toolEnv?.LOOM_PROJECT_TOKEN) throw new Error('Project tools are unavailable')
          env = { ...env, ...toolEnv }
        }
        if (subagentInstructions !== '') {
          systemPromptAppend = updateParentSubagentInstructions(systemPromptAppend)
          const withSubagents = systemPromptAppend.includes(subagentInstructions)
            ? systemPromptAppend
            : `${systemPromptAppend}\n\n${subagentInstructions}`
          if (withSubagents.length <= instructionLimit) {
            systemPromptAppend = withSubagents
            env = { ...env, ...subagentEnv }
          } else if (row.parent_session_id !== null)
            throw new Error('Subagent instructions exceed the session instruction limit')
        }
        if (messagingEnv.LOOM_MESSAGE_TOKEN !== undefined) {
          const withMessaging = systemPromptAppend.includes(MESSAGE_TOOL_INSTRUCTIONS)
            ? systemPromptAppend
            : `${systemPromptAppend}\n\n${MESSAGE_TOOL_INSTRUCTIONS}`
          if (withMessaging.length <= instructionLimit) {
            systemPromptAppend = withMessaging
            env = { ...env, ...messagingEnv }
          }
        }
      } catch {
        if (projectCoordinator) throw new Error('Could not install the Project Coordinator tools')
        if (row.parent_session_id !== null)
          throw new Error('Could not install mandatory subagent instructions and tools')
        // An optional helper must not block existing agents or follow an unsafe .context symlink.
        systemPromptAppend = baseInstructions
          .replace(WORKTREE_TOOL_INSTRUCTIONS, '')
          .replace(MESSAGE_TOOL_INSTRUCTIONS, '')
          .replace(subagentInstructions, '')
      }
      if (row.instruction_snapshot === '') {
        db.prepare('UPDATE sessions SET instruction_snapshot = ? WHERE id = ?').run(
          systemPromptAppend,
          sessionId
        )
      }
      // Owned subagents inherit the base snapshot. The coordinator role belongs to this session.
      systemPromptAppend += coordinatorInstructions
      if (
        env.LOOM_MESSAGE_TOKEN !== undefined &&
        systemPromptAppend.length + PRIVATE_ENV_TOOL_INSTRUCTIONS.length + 2 <= MAX_SESSION_INSTRUCTION_CHARS
      )
        systemPromptAppend += `\n\n${PRIVATE_ENV_TOOL_INSTRUCTIONS}`
      if (row.instruction_snapshot !== null)
        db.prepare('UPDATE sessions SET runtime_instruction_snapshot=? WHERE id=?').run(
          systemPromptAppend,
          sessionId
        )
      if (!current()) return
      turnStartGuard?.(gate.id, input.actorId)
      session = await backend.startSession(
        {
          workspaceId: row.workspace_id,
          worktreePath: worktree.worktree_path,
          model: row.model,
          effort: row.effort as Effort,
          systemPromptAppend,
          resumeId: row.provider_session_id ?? undefined,
          env,
          configuredEnv,
          modes: workspaceModes(db, row.workspace_id)
        },
        runtime
      )
      if (!current()) {
        await session.close()
        return
      }
      live.set(sessionId, session)
      void pump(db, sessionId, session)
    }
    turnStartGuard?.(gate.id, input.actorId)
    assertPeerDelivery(sessionId, input)
    assertDelegationDelivery(sessionId, input)
    const projectContext =
      projectCoordinator && isFirstPrompt ? await projectContextForPrompt(gate.worktreePath) : ''
    if (!current()) return
    const prompt = `${projectContext}${presentationPrompt(db, sessionId, input)}`
    const commandText = session.listCommands && typedSlashText(input)
    if (commandText !== undefined) await session.send(prompt, [], commandText)
    else if (input.images.length === 0) await session.send(prompt)
    else await session.send(prompt, input.images)
    if (!databaseIsLive(db)) return
    const providerId = session.providerSessionId?.()
    if (providerId !== undefined) {
      db.prepare('UPDATE sessions SET provider_session_id = ? WHERE id = ?').run(providerId, sessionId)
    }
  } catch (error) {
    if (!current()) return
    if (!recorded) {
      busyTurns.delete(sessionId)
      setActivity(sessionId)
      throw error
    }
    const session = live.get(sessionId)
    if (session !== undefined) {
      live.delete(sessionId)
      void session.close().catch(() => {})
    }
    // Only pump settles a claimed turn; a throw before it runs (an unknown model after a
    // catalog change, a failed spawn) would otherwise leave the session busy forever, with
    // every later message queued and never sent. The failure is recorded right after the
    // message it failed, so it is not rethrown: callers would report it a second time.
    appendError(db, sessionId, 'send', error, turnId)
    appendEvent(db, sessionId, { type: 'turn.done', turnId, stopReason: 'error' })
    if (busyTurns.get(sessionId) === turnId) settleTurn(db, sessionId, false)
  }
}

/** Per-turn undo point; busy, mis-rooted or non-git worktrees skip silently. */
async function autoCheckpoint(worktreePath: string, turnId: string, text: string): Promise<void> {
  try {
    await saveCheckpoint(worktreePath, `turn ${turnId}: ${text.slice(0, 60)}`)
  } catch (error) {
    if (
      error instanceof CheckpointBusyError ||
      error instanceof CheckpointRootError ||
      error instanceof GitError
    ) {
      return
    }
    throw error
  }
}

let loomDataRoot: string | null = null

/** Wired at startup so instruction overlays can be read without threading the path everywhere. */
export function setLoomDataRoot(dir: string | null): void {
  loomDataRoot = dir
}

/**
 * All providers receive Loom's operating rules. Only loop backends need root repository
 * instructions inlined; CLI providers retain their native discovery.
 */
async function instructionPrompt(
  db: Database.Database,
  workspaceId: string,
  inlineRepositoryInstructions: boolean,
  legacyFormat = false
): Promise<string> {
  if (!legacyFormat && loomDataRoot !== null) {
    const workspace = db.prepare('SELECT project_id FROM workspaces WHERE id = ?').get(workspaceId) as
      { project_id: string } | undefined
    if (workspace !== undefined) await migrateProjectInstructions(db, loomDataRoot, workspace.project_id)
  }
  const row = db
    .prepare(
      `SELECT w.worktree_path, w.runtime, w.owner_id, p.id AS project_id, p.custom_prompt_general AS general
       FROM workspaces w JOIN projects p ON p.id = w.project_id WHERE w.id = ?`
    )
    .get(workspaceId) as
    | {
        worktree_path: string
        runtime: string
        owner_id: string | null
        project_id: string
        general: string | null
      }
    | undefined
  const repositoryInstructions = inlineRepositoryInstructions
    ? await repoInstructionFiles(row?.worktree_path)
    : []
  const overlay = row === undefined ? [] : await instructionOverlay(row.project_id)
  const names = row === undefined ? [] : await envNames(row.project_id, row.owner_id)
  const compose = legacyFormat ? composeLegacyInstructions : composeInstructions
  return compose({
    repositoryInstructions,
    overlay,
    general: row?.general ?? null,
    envNames: names,
    container: row?.runtime === 'container'
  })
}

const REPO_INSTRUCTION_FILES = ['CLAUDE.md', 'AGENTS.md'] as const
const REPO_INSTRUCTION_CAP = 16_000

async function repoInstructionFiles(worktreePath: string | undefined): Promise<string[]> {
  if (worktreePath === undefined) return []
  const out: string[] = []
  for (const name of REPO_INSTRUCTION_FILES) {
    const text = await readFile(path.join(worktreePath, name), 'utf8').catch(() => '')
    // Loom's own managed companion is not a repository instruction; the loop backends
    // already carry its contents through the system prompt.
    if (text.trim() === '' || text.startsWith(MANAGED_AGENTS_MARKER)) continue
    out.push(`# Repository instructions (${name})\n\n${text.slice(0, REPO_INSTRUCTION_CAP)}`)
  }
  return out
}

async function instructionOverlay(projectId: string) {
  if (loomDataRoot === null) return []
  return await readInstructionOverlay(loomDataRoot, projectId)
}

export async function cancelTurn(db: Database.Database, sessionId: string): Promise<void> {
  assertHumanSession(db, sessionId)
  await sessionSubagents?.stopParent(sessionId)
  return cancelSessionTurn(db, sessionId)
}

export async function cancelSessionTurn(db: Database.Database, sessionId: string): Promise<void> {
  const session = live.get(sessionId)
  if (session !== undefined) {
    await session.cancel()
    return
  }
  const turnId = busyTurns.get(sessionId)
  if (turnId !== undefined) {
    appendEvent(db, sessionId, { type: 'turn.done', turnId, stopReason: 'cancelled' })
    settleTurn(db, sessionId, true)
  }
}

export async function steerTurn(
  db: Database.Database,
  sessionId: string,
  text: string,
  attachments: readonly string[] = [],
  deniedRoots: readonly string[] = [],
  messageId?: string,
  actorId?: string,
  delegation?: DelegationOrigin,
  presentation?: PresentationContext
): Promise<void> {
  if (delegation === undefined) assertHumanSession(db, sessionId)
  const session = live.get(sessionId)
  if (!busyTurns.has(sessionId) || session?.steer === undefined)
    throw new SteeringUnavailableError('There is no steerable turn running')
  const target = busyTurns.get(sessionId)
  const work = prepareInput(db, sessionId, text, attachments, deniedRoots)
  const prepared = work instanceof Promise ? await work : work
  const input = {
    ...prepared,
    ...(delegation === undefined ? { presentation: presentation ?? null } : { delegation }),
    messageId: messageId ?? randomUUID(),
    ...(actorId === undefined ? {} : { actorId })
  }
  if (busyTurns.get(sessionId) !== target || live.get(sessionId) !== session)
    throw new SteeringUnavailableError('The turn ended before guidance was delivered')
  assertSessionTurnAllowed(db, sessionId, actorId)
  assertDelegationDelivery(sessionId, input)
  beginDelivery(db, sessionId, input, 'steer')
  try {
    await session.steer(presentationPrompt(db, sessionId, input), input.images, input.messageId)
  } catch (error) {
    // Only a local boundary refusal is ours to reject; transport outcomes may be unknown.
    // rejectDelivery preserves acknowledged identities and cascades still-pending handoffs.
    if (messageId === undefined && isSteeringUnavailable(error) && databaseIsLive(db))
      rejectDelivery(db, input.messageId)
    throw error
  }
}

/** Replies stay outside turn scheduling and transcript storage, including secret answers. */
export async function answerQuestion(
  db: Database.Database,
  sessionId: string,
  answer: QuestionAnswer,
  actorId?: string
): Promise<void> {
  assertHumanSession(db, sessionId)
  if (answer.requestId.startsWith(PRIVATE_ENV_REQUEST_PREFIX)) {
    if (sessionMessaging === null) throw new Error('Private value request has expired')
    assertSessionTurnAllowed(db, sessionId, actorId)
    const name = sessionMessaging.answerPrivateValue(sessionId, answer)
    sendDetached(
      db,
      sessionId,
      {
        text: `Loom: Private variable ${name} is ready. Use loom secret run.`,
        images: [],
        ...(actorId === undefined ? {} : { actorId })
      },
      'private-value.ready'
    )
    return
  }
  if (await sessionSubagents?.answerFromParent(sessionId, answer)) return
  return answerSessionQuestion(db, sessionId, answer, actorId)
}

export async function answerSessionQuestion(
  db: Database.Database,
  sessionId: string,
  answer: QuestionAnswer,
  actorId?: string,
  delegation?: DelegationOrigin
): Promise<void> {
  const history = sessionEvents(db, sessionId)
  const requested = history.findLast(
    (event) => event.type === 'question.requested' && event.requestId === answer.requestId
  )
  if (history.some((event) => event.type === 'question.resolved' && event.requestId === answer.requestId))
    throw new Error('Question is already closed')
  if (requested?.type === 'question.requested' && !requested.blocking && !busyTurns.has(sessionId)) {
    assertSessionTurnAllowed(db, sessionId, actorId)
    const answers = validateQuestionAnswers(requested, answer)
    const visible = visibleQuestionAnswers(requested, answers)
    const displayText = questionAnswerText(requested, visible)
    sendDetached(
      db,
      sessionId,
      {
        text: questionAnswerText(requested, answers),
        images: [],
        displayText,
        promptText: displayText,
        ...(actorId === undefined ? {} : { actorId }),
        ...(delegation === undefined ? {} : { delegation })
      },
      'question.followup'
    )
    appendEvent(db, sessionId, {
      type: 'question.answered',
      turnId: requested.turnId,
      requestId: requested.requestId,
      answers: visible
    })
    appendEvent(db, sessionId, {
      type: 'question.resolved',
      turnId: requested.turnId,
      requestId: requested.requestId
    })
    return
  }
  const session = live.get(sessionId)
  if (session?.answerQuestion === undefined) throw new Error('This session cannot answer questions')
  await session.answerQuestion(answer)
}

export function closeSession(sessionId: string): void {
  sessionMessaging?.revoke(sessionId)
  sessionSubagents?.revoke(sessionId)
  projectTools?.revoke(sessionId)
  promotions.delete(sessionId)
  preparing.get(sessionId)?.controller.abort()
  preparing.delete(sessionId)
  const session = live.get(sessionId)
  if (session) {
    live.delete(sessionId)
    void session.close().catch(() => {})
  }
  busyTurns.delete(sessionId)
  unnamed.delete(sessionId)
  queues.delete(sessionId)
  setActivity(sessionId)
  immediate.delete(sessionId)
}

export function closeAllSessions(db?: Database.Database): void {
  if (db !== undefined) retiring.add(db)
  for (const sessionId of new Set([...live.keys(), ...busyTurns.keys(), ...preparing.keys()]))
    closeSession(sessionId)
}

/** Stops bot work and discards waiting commands without closing its resumable conversation. */
export function stopSessionWork(db: Database.Database, sessionId: string): void {
  const active = openTurn(sessionEvents(db, sessionId))
  const push = db.transaction(() => {
    queueStore?.save(sessionId, [])
    db.prepare('DELETE FROM pending_deliveries WHERE session_id = ?').run(sessionId)
    return active === undefined
      ? undefined
      : recordEvent(db, sessionId, { type: 'turn.done', turnId: active.turnId, stopReason: 'cancelled' })
  })()
  closeSession(sessionId)
  queueSink?.({ sessionId, items: [] })
  if (push !== undefined) sink?.(push)
  projectTools?.flush()
}

/** Stops a workspace's live work without closing tabs or discarding their saved input. */
export function suspendWorkspaceSessions(db: Database.Database, workspaceId: string): void {
  sessionSubagents?.suspendWorkspace(workspaceId)
  const tabs = db.prepare('SELECT id FROM sessions WHERE workspace_id = ?').all(workspaceId) as Array<{
    id: string
  }>
  const ids = new Set(tabs.map((tab) => tab.id))
  for (const { id } of tabs) {
    const waiting = queues.get(id)
    const active = openTurn(sessionEvents(db, id))
    const pushes =
      active === undefined
        ? []
        : db.transaction(() => [
            recordEvent(db, id, {
              type: 'error',
              turnId: active.turnId,
              code: 'turn.interrupted',
              retryable: false,
              message:
                'Interrupted: this workspace was stopped. Queued messages are waiting; nothing was re-sent.'
            }),
            recordEvent(db, id, { type: 'turn.done', turnId: active.turnId, stopReason: 'interrupted' })
          ])()
    closeSession(id)
    if (waiting !== undefined) queues.set(id, waiting)
    for (const push of pushes) sink?.(push)
  }
  if (queueStore !== null) {
    restorePendingDeliveries(db, queueStore, ids)
    for (const { id } of tabs) {
      const rows = db
        .prepare('SELECT payload FROM queued_messages WHERE session_id = ? ORDER BY position')
        .all(id) as Array<{ payload: string }>
      queues.set(
        id,
        rows.map(({ payload }) => JSON.parse(payload) as QueuedTurn)
      )
      queueSink?.({ sessionId: id, items: sessionQueue(id) })
    }
  }
  projectTools?.flush()
}

/** Marks the row closed and tears down any live backend session for it. */
export function closeSessionRow(db: Database.Database, sessionId: string): void {
  assertHumanSession(db, sessionId)
  sessionSubagents?.closeChildren(sessionId)
  closeOwnedSessionRow(db, sessionId)
}

export function closeOwnedSessionRow(db: Database.Database, sessionId: string): void {
  const active = openTurn(sessionEvents(db, sessionId))
  const push = db.transaction(() => {
    sessionSubagents?.cancelPending(sessionId)
    const closed = db
      .prepare('UPDATE sessions SET closed_at = ? WHERE id = ? AND closed_at IS NULL')
      .run(Date.now(), sessionId).changes
    // Shutting down keeps saved input; explicitly closing the tab discards it.
    queueStore?.save(sessionId, [])
    db.prepare('DELETE FROM pending_deliveries WHERE session_id = ?').run(sessionId)
    return closed > 0 && active !== undefined
      ? recordEvent(db, sessionId, { type: 'turn.done', turnId: active.turnId, stopReason: 'cancelled' })
      : undefined
  })()
  closeSession(sessionId)
  if (push !== undefined) sink?.(push)
  projectTools?.flush()
  const workspace = db.prepare('SELECT workspace_id AS id FROM sessions WHERE id=?').get(sessionId) as
    { id: string } | undefined
  if (workspace !== undefined) announceSessions(workspace.id)
}

/**
 * Run once when a process that owns tabs starts. A turn with no ending belonged to the
 * process that died; it is closed as interrupted and never re-sent, which leaves that
 * decision, and the queue behind it, to the user. Returns how many turns were closed.
 */
export function closeInterruptedTurns(db: Database.Database): number {
  const rows = db
    .prepare(
      `SELECT session_id AS sessionId, payload FROM events
    WHERE type IN ('user.text', 'turn.started', 'turn.done') ORDER BY session_id, seq`
    )
    .all() as Array<{ sessionId: string; payload: string }>
  const bySession = new Map<string, AgentEvent[]>()
  for (const row of rows) {
    const events = bySession.get(row.sessionId) ?? []
    events.push(JSON.parse(row.payload) as AgentEvent)
    bySession.set(row.sessionId, events)
  }
  let interrupted = 0
  for (const [sessionId, events] of bySession) {
    const active = openTurn(events)
    if (active === undefined) continue
    const { turnId } = active
    const pushes = db.transaction(() => [
      recordEvent(db, sessionId, {
        type: 'error',
        turnId,
        code: 'turn.interrupted',
        retryable: false,
        message: 'Interrupted: Loom restarted while this turn was running. Nothing was re-sent.'
      }),
      recordEvent(db, sessionId, { type: 'turn.done', turnId, stopReason: 'interrupted' })
    ])()
    for (const push of pushes) sink?.(push)
    interrupted += 1
  }
  return interrupted
}

export interface ForkInput {
  workspaceId: string
  backend: SessionCreateInput['backend']
  model: string
  effort: Effort
  sourceSessionId: string
}

/** Forks by seeding a brand-new session with the source transcript as its first user turn. */
const FORK_SEED_MAX_EVENTS = 200

export async function forkSession(
  db: Database.Database,
  input: ForkInput,
  instructionSnapshot = ''
): Promise<SessionRow> {
  assertHumanSession(db, input.sourceSessionId)
  const source = db
    .prepare('SELECT title, backend, model, effort, created_at FROM sessions WHERE id = ?')
    .get(input.sourceSessionId) as
    { title: string; backend: string; model: string; effort: string; created_at: number } | undefined
  if (source === undefined) throw new Error(`unknown session ${input.sourceSessionId}`)

  // Cap the seed so repeatedly-forked sessions cannot grow without bound.
  const sourceEvents = sessionEvents(db, input.sourceSessionId)
  const capped =
    sourceEvents.length > FORK_SEED_MAX_EVENTS ? sourceEvents.slice(-FORK_SEED_MAX_EVENTS) : sourceEvents
  const markdown = eventsToMarkdown(
    {
      title: source.title,
      backend: source.backend,
      model: source.model,
      effort: source.effort,
      createdAt: source.created_at
    },
    capped
  )
  const created = createSession(
    db,
    {
      workspaceId: input.workspaceId,
      backend: input.backend,
      model: input.model,
      effort: input.effort,
      title: `fork of ${source.title}`
    },
    instructionSnapshot
  )
  db.prepare('UPDATE sessions SET forked_from = ? WHERE id = ?').run(input.sourceSessionId, created.id)
  // The transcript lands as a .context attachment the seeded turn points at,
  // instead of inflating the first user message with the whole markdown body.
  const target = db.prepare('SELECT worktree_path FROM workspaces WHERE id = ?').get(input.workspaceId) as
    { worktree_path: string } | undefined
  if (target === undefined) throw new Error(`unknown workspace ${input.workspaceId}`)
  const transcriptPath = await writeAttachment(
    target.worktree_path,
    attachmentFileName('transcript', source.title, Date.now()),
    markdown
  )
  // Fire-and-forget: the fork returns as soon as the row exists; the seeded turn
  // streams in over the event channel and failures surface as error events.
  sendDetached(
    db,
    created.id,
    {
      text: `Continuing from a previous session. The full transcript is at ${transcriptPath} — read it before answering.`,
      images: []
    },
    'fork.send'
  )
  return { ...created, forkedFrom: input.sourceSessionId }
}
