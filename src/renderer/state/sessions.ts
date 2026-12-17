import { create } from 'zustand'
import type {
  NumberedSessionEventPush,
  SessionActivity,
  SessionForkInput,
  SessionRow,
  SessionUnread,
  SequencedEvent
} from '../../shared/ipc-contract'
import type { AgentEvent } from '../../shared/events'
import { openTurn } from '../../shared/turn-state'
import type { BackendId, Effort, ModelDescriptor } from '../../shared/models'
import { createCompletionChime } from '../audio/completion'

interface SessionsState {
  activity: SessionActivity
  unreadBySession: Record<string, SessionUnread>
  loadUnread(): Promise<void>
  markRead(sessionId: string): Promise<void>
  sessionsByWorkspace: Record<string, SessionRow[]>
  eventsBySession: Record<string, AgentEvent[]>
  activeSessionByWorkspace: Record<string, string | null>
  childrenByParent: Record<string, SessionRow[]>
  inspectedChildByParent: Record<string, string | null>
  loadChildren(parent: SessionRow): Promise<void>
  loadTranscript(sessionId: string): Promise<void>
  inspectChild(parentId: string, childId: string | null): void
  modelsByBackend: Record<string, ModelDescriptor[]>
  /** Last catalog failure per backend; cleared when a retry starts. */
  modelErrorByBackend: Record<string, string>
  /** Drop revoked workspace data and invalidate responses already in flight. */
  forgetWorkspaces(workspaceIds: readonly string[]): void
  load(workspaceId: string): Promise<void>
  /** After the runner connection returns: refresh open workspaces' tabs and fetch what they missed. */
  catchUp(): Promise<void>
  loadModels(backend: BackendId): Promise<void>
  /** Drop the previous catalog or error and fetch it again. */
  retryModels(backend: BackendId): Promise<void>
  create(workspaceId: string, backend: BackendId, model: string, effort: Effort): Promise<SessionRow>
  send(sessionId: string, text: string): Promise<void>
  /** Interrupt the turn in flight and send this message ahead of the queue. */
  cancel(sessionId: string): Promise<void>
  /**
   * Close a session tab (the worktree is untouched). If it was active, the next remaining
   * session (else the previous, else compose mode) becomes active.
   */
  close(workspaceId: string, sessionId: string): Promise<void>
  /** Fork into a new session with another model/effort and make it active right away. */
  fork(input: SessionForkInput): Promise<SessionRow>
  /** Bring a recently closed tab back (transcript and worktree were never deleted). */
  reopen(workspaceId: string, sessionId: string): Promise<void>
  setActive(workspaceId: string, sessionId: string): void
}

/** Per tab: the number of the last event shown, and whether its history has been fetched. */
const lastSeq = new Map<string, number>()
const loaded = new Set<string>()
const loading = new Map<string, Promise<void>>()
/** Events beyond a gap stay here, including when a history request fails. */
const waiting = new Map<string, Map<number, SequencedEvent>>()
const workspaceEpochs = new Map<string, number>()
const inventoryRequests = new Map<string, number>()
const childRequests = new Map<string, number>()
const sessionEpochs = new Map<string, number>()
const sessionWorkspaces = new Map<string, string>()
const forgottenWorkspaces = new Set<string>()
const forgottenSessions = new Set<string>()
const workspaceEpoch = (id: string) => workspaceEpochs.get(id) ?? 0
const sessionEpoch = (id: string) => sessionEpochs.get(id) ?? 0
const currentSession = (id: string, epoch: number) => sessionEpoch(id) === epoch && !forgottenSessions.has(id)

function rememberSession(session: SessionRow): void {
  sessionWorkspaces.set(session.id, session.workspaceId)
  forgottenSessions.delete(session.id)
}

function heldEvents(sessionId: string): Map<number, SequencedEvent> {
  let held = waiting.get(sessionId)
  if (held === undefined) {
    held = new Map()
    waiting.set(sessionId, held)
  }
  return held
}

function setEvents(sessionId: string, next: (current: AgentEvent[]) => AgentEvent[]): void {
  useSessions.setState((s) => ({
    eventsBySession: { ...s.eventsBySession, [sessionId]: next(s.eventsBySession[sessionId] ?? []) }
  }))
}

/** Appends a live event unless its number says it is already shown; reports whether it was new. */
function showLive(sessionId: string, event: AgentEvent, seq: number | undefined): boolean {
  if (seq !== undefined) {
    if (seq <= (lastSeq.get(sessionId) ?? 0)) return false
    lastSeq.set(sessionId, seq)
  }
  setEvents(sessionId, (current) => [...current, event])
  return true
}

/**
 * Fetches a tab's events numbered above `after`. Live events can arrive while the answer is
 * on its way: a turn runs in a tab before it is opened, or carries on across a reconnect.
 * Those are held back and joined on by number, so the transcript is complete, in order,
 * with no repeats.
 */
function fetchEvents(sessionId: string, after: number): Promise<void> {
  if (forgottenSessions.has(sessionId)) return Promise.resolve()
  const inFlight = loading.get(sessionId)
  if (inFlight !== undefined) return inFlight
  const held = heldEvents(sessionId)
  const epoch = sessionEpoch(sessionId)
  let advanced = false
  const done = window.loom.sessions
    .eventsAfter(sessionId, after)
    .then((fetched) => {
      if (!currentSession(sessionId, epoch)) return
      for (const entry of fetched) held.set(entry.seq, entry)
      let last = after
      const fresh: AgentEvent[] = []
      while (held.has(last + 1)) {
        last += 1
        fresh.push(held.get(last)!.event)
        held.delete(last)
      }
      for (const seq of held.keys()) if (seq <= last) held.delete(seq)
      advanced = last > after
      lastSeq.set(sessionId, last)
      loaded.add(sessionId)
      // From zero the answer is the whole history: it replaces whatever arrived before it.
      setEvents(sessionId, (current) => (after === 0 ? fresh : [...current, ...fresh]))
    })
    .finally(() => {
      if (loading.get(sessionId) === done) loading.delete(sessionId)
      if (currentSession(sessionId, epoch) && advanced && held.size > 0) {
        void fetchEvents(sessionId, lastSeq.get(sessionId) ?? 0).catch(() => {})
      }
    })
  loading.set(sessionId, done)
  return done
}

/** A tab's whole history is fetched once. */
function loadHistory(sessionId: string): Promise<void> {
  return loaded.has(sessionId) ? Promise.resolve() : fetchEvents(sessionId, 0)
}

export const useSessions = create<SessionsState>((set, get) => ({
  activity: { revision: -1, bySession: {} },
  unreadBySession: {},
  async loadUnread() {
    const before = new Map(workspaceEpochs)
    const unread = await window.loom.sessions.unread()
    const current = Object.fromEntries(
      Object.entries(unread).filter(
        ([, value]) =>
          !forgottenWorkspaces.has(value.workspaceId) &&
          workspaceEpoch(value.workspaceId) === (before.get(value.workspaceId) ?? 0)
      )
    )
    // Live replies and read/close tombstones win over an older startup snapshot.
    set((s) => ({ unreadBySession: { ...current, ...s.unreadBySession } }))
  },
  async markRead(sessionId) {
    const epoch = sessionEpoch(sessionId)
    const unread = get().unreadBySession[sessionId]
    if (!unread?.seq) return
    await window.loom.sessions.markRead(sessionId, unread.seq)
    if (!currentSession(sessionId, epoch)) return
    set((s) =>
      s.unreadBySession[sessionId]?.seq === unread.seq
        ? { unreadBySession: { ...s.unreadBySession, [sessionId]: { ...unread, seq: 0 } } }
        : s
    )
  },
  sessionsByWorkspace: {},
  eventsBySession: {},
  activeSessionByWorkspace: {},
  childrenByParent: {},
  inspectedChildByParent: {},
  loadTranscript: loadHistory,
  inspectChild(parentId, childId) {
    if (childId && !get().childrenByParent[parentId]?.some((row) => row.id === childId)) return
    set({ inspectedChildByParent: { ...get().inspectedChildByParent, [parentId]: childId } })
  },
  async loadChildren(parent) {
    if (parent.parentSessionId) return
    const epoch = workspaceEpoch(parent.workspaceId)
    const request = (childRequests.get(parent.id) ?? 0) + 1
    childRequests.set(parent.id, request)
    const rows = await window.loom.sessions.list(parent.workspaceId, parent.id)
    if (
      workspaceEpoch(parent.workspaceId) !== epoch ||
      childRequests.get(parent.id) !== request ||
      !get().sessionsByWorkspace[parent.workspaceId]?.some((row) => row.id === parent.id)
    )
      return
    const children = rows.filter((row) => row.parentSessionId === parent.id && !row.closedAt)
    for (const row of children) rememberSession(row)
    const selected = get().inspectedChildByParent[parent.id]
    const unreadBySession = { ...get().unreadBySession }
    for (const previous of get().childrenByParent[parent.id] ?? [])
      if (!children.some((row) => row.id === previous.id))
        unreadBySession[previous.id] = { workspaceId: previous.workspaceId, seq: 0, eventId: 0 }
    set({
      unreadBySession,
      childrenByParent: { ...get().childrenByParent, [parent.id]: children },
      inspectedChildByParent: {
        ...get().inspectedChildByParent,
        [parent.id]: children.some((row) => row.id === selected) ? selected! : null
      }
    })
  },
  modelsByBackend: {},
  modelErrorByBackend: {},

  forgetWorkspaces(workspaceIds) {
    const workspaces = new Set(workspaceIds)
    if (workspaces.size === 0) return
    const state = get()
    const sessions = new Set<string>()
    for (const workspaceId of workspaces) {
      workspaceEpochs.set(workspaceId, workspaceEpoch(workspaceId) + 1)
      forgottenWorkspaces.add(workspaceId)
      for (const session of state.sessionsByWorkspace[workspaceId] ?? []) sessions.add(session.id)
      const active = state.activeSessionByWorkspace[workspaceId]
      if (active) sessions.add(active)
    }
    for (const [sessionId, workspaceId] of sessionWorkspaces)
      if (workspaces.has(workspaceId)) sessions.add(sessionId)
    const childrenByParent = Object.fromEntries(
      Object.entries(state.childrenByParent)
        .filter(([parentId]) => !sessions.has(parentId))
        .map(([parentId, children]) => [parentId, children.filter((row) => !workspaces.has(row.workspaceId))])
    )
    for (const [sessionId, value] of Object.entries(state.unreadBySession))
      if (workspaces.has(value.workspaceId)) sessions.add(sessionId)
    for (const [sessionId, workspaceId] of Object.entries(state.activity.bySession))
      if (workspaces.has(workspaceId)) sessions.add(sessionId)
    for (const sessionId of sessions) {
      sessionEpochs.set(sessionId, sessionEpoch(sessionId) + 1)
      forgottenSessions.add(sessionId)
      loaded.delete(sessionId)
      lastSeq.delete(sessionId)
      loading.delete(sessionId)
      waiting.delete(sessionId)
      sessionWorkspaces.delete(sessionId)
    }
    set({
      childrenByParent,
      inspectedChildByParent: Object.fromEntries(
        Object.entries(state.inspectedChildByParent).filter(
          ([parentId, childId]) => !sessions.has(parentId) && (!childId || !sessions.has(childId))
        )
      ),
      sessionsByWorkspace: Object.fromEntries(
        Object.entries(state.sessionsByWorkspace).filter(([id]) => !workspaces.has(id))
      ),
      activeSessionByWorkspace: Object.fromEntries(
        Object.entries(state.activeSessionByWorkspace).filter(([id]) => !workspaces.has(id))
      ),
      eventsBySession: Object.fromEntries(
        Object.entries(state.eventsBySession).filter(([id]) => !sessions.has(id))
      ),
      unreadBySession: Object.fromEntries(
        Object.entries(state.unreadBySession).filter(([id]) => !sessions.has(id))
      ),
      activity: {
        ...state.activity,
        bySession: Object.fromEntries(
          Object.entries(state.activity.bySession).filter(([, id]) => !workspaces.has(id))
        )
      }
    })
  },

  async load(workspaceId) {
    const epoch = workspaceEpoch(workspaceId)
    const request = (inventoryRequests.get(workspaceId) ?? 0) + 1
    inventoryRequests.set(workspaceId, request)
    const sessions = await window.loom.sessions.list(workspaceId)
    if (workspaceEpoch(workspaceId) !== epoch || inventoryRequests.get(workspaceId) !== request) return
    forgottenWorkspaces.delete(workspaceId)
    for (const session of sessions) {
      rememberSession(session)
      if (!session.parentSessionId) await loadHistory(session.id)
      if (workspaceEpoch(workspaceId) !== epoch || inventoryRequests.get(workspaceId) !== request) return
    }
    const unreadBySession = { ...get().unreadBySession }
    for (const previous of get().sessionsByWorkspace[workspaceId] ?? []) {
      if (!sessions.some((row) => row.id === previous.id))
        unreadBySession[previous.id] = { workspaceId, seq: 0, eventId: 0 }
    }
    const parents = sessions.filter((row) => !row.parentSessionId)
    const removedParents = new Set(
      (get().sessionsByWorkspace[workspaceId] ?? [])
        .filter((row) => !row.parentSessionId && !parents.some((parent) => parent.id === row.id))
        .map((row) => row.id)
    )
    for (const parentId of removedParents)
      for (const child of get().childrenByParent[parentId] ?? [])
        unreadBySession[child.id] = { workspaceId: child.workspaceId, seq: 0, eventId: 0 }
    set({
      unreadBySession,
      childrenByParent: Object.fromEntries(
        Object.entries(get().childrenByParent).filter(([id]) => !removedParents.has(id))
      ),
      inspectedChildByParent: Object.fromEntries(
        Object.entries(get().inspectedChildByParent).filter(([id]) => !removedParents.has(id))
      ),
      sessionsByWorkspace: { ...get().sessionsByWorkspace, [workspaceId]: sessions },
      activeSessionByWorkspace: {
        ...get().activeSessionByWorkspace,
        [workspaceId]:
          get().activeSessionByWorkspace[workspaceId] === '' ||
          parents.some((row) => row.id === get().activeSessionByWorkspace[workspaceId])
            ? get().activeSessionByWorkspace[workspaceId]!
            : (parents[0]?.id ?? null)
      }
    })
    for (const parent of parents)
      void get()
        .loadChildren(parent)
        .catch(() => {})
  },

  async catchUp() {
    // A tab or workspace the runner cannot answer for right now is tried again next time.
    for (const workspaceId of Object.keys(get().sessionsByWorkspace)) {
      await get()
        .load(workspaceId)
        .catch(() => {})
    }
    await Promise.all(
      [...loaded].map((sessionId) => fetchEvents(sessionId, lastSeq.get(sessionId) ?? 0).catch(() => {}))
    )
  },

  async loadModels(backend) {
    if (get().modelsByBackend[backend] !== undefined) return
    // A recorded failure sticks until retryModels, so mounts do not hammer a broken provider.
    if (get().modelErrorByBackend[backend] !== undefined) return
    try {
      const models = await window.loom.providers.models(backend)
      set({ modelsByBackend: { ...get().modelsByBackend, [backend]: models } })
    } catch (err) {
      set({ modelErrorByBackend: { ...get().modelErrorByBackend, [backend]: String(err) } })
    }
  },

  async retryModels(backend) {
    const modelsByBackend = { ...get().modelsByBackend }
    const modelErrorByBackend = { ...get().modelErrorByBackend }
    delete modelsByBackend[backend]
    delete modelErrorByBackend[backend]
    set({ modelsByBackend, modelErrorByBackend })
    await get().loadModels(backend)
  },

  async create(workspaceId, backend, model, effort) {
    const epoch = workspaceEpoch(workspaceId)
    const session = await window.loom.sessions.create({
      workspaceId,
      backend,
      model,
      effort,
      title: 'New conversation'
    })
    if (workspaceEpoch(workspaceId) !== epoch) return session
    forgottenWorkspaces.delete(workspaceId)
    rememberSession(session)
    const rows = get().sessionsByWorkspace[workspaceId] ?? []
    set({
      sessionsByWorkspace: {
        ...get().sessionsByWorkspace,
        [workspaceId]: rows.some((row) => row.id === session.id) ? rows : [...rows, session]
      },
      eventsBySession: { ...get().eventsBySession, [session.id]: [] },
      activeSessionByWorkspace: { ...get().activeSessionByWorkspace, [workspaceId]: session.id }
    })
    // A tab that was just made has no history to fetch.
    loaded.add(session.id)
    return session
  },

  async send(sessionId, text) {
    await window.loom.sessions.send(sessionId, text)
  },

  async cancel(sessionId) {
    await window.loom.sessions.cancel(sessionId)
  },

  async close(workspaceId, sessionId) {
    const epoch = workspaceEpoch(workspaceId)
    await window.loom.sessions.close(sessionId)
    if (workspaceEpoch(workspaceId) !== epoch) return
    const list = get().sessionsByWorkspace[workspaceId] ?? []
    const remaining = list.filter((s) => s.id !== sessionId)
    const wasActive = get().activeSessionByWorkspace[workspaceId] === sessionId
    // '' is the compose sentinel: no sessions left means the composer starts a fresh one.
    const parents = remaining.filter((row) => !row.parentSessionId)
    const parentIndex = list.filter((row) => !row.parentSessionId).findIndex((row) => row.id === sessionId)
    const nextActive = (parents[parentIndex] ?? parents[parentIndex - 1])?.id ?? ''
    const eventsBySession = { ...get().eventsBySession }
    delete eventsBySession[sessionId]
    loaded.delete(sessionId)
    lastSeq.delete(sessionId)
    const unreadBySession = { ...get().unreadBySession, [sessionId]: { workspaceId, seq: 0, eventId: 0 } }
    for (const child of get().childrenByParent[sessionId] ?? [])
      unreadBySession[child.id] = { workspaceId: child.workspaceId, seq: 0, eventId: 0 }
    set({
      sessionsByWorkspace: { ...get().sessionsByWorkspace, [workspaceId]: remaining },
      childrenByParent: Object.fromEntries(
        Object.entries(get().childrenByParent).filter(([id]) => id !== sessionId)
      ),
      inspectedChildByParent: Object.fromEntries(
        Object.entries(get().inspectedChildByParent).filter(([id]) => id !== sessionId)
      ),
      unreadBySession,
      eventsBySession,
      activeSessionByWorkspace: wasActive
        ? { ...get().activeSessionByWorkspace, [workspaceId]: nextActive }
        : get().activeSessionByWorkspace
    })
  },

  async fork(input) {
    const epoch = workspaceEpoch(input.workspaceId)
    const row = await window.loom.sessions.fork(input)
    if (workspaceEpoch(input.workspaceId) !== epoch) return row
    forgottenWorkspaces.delete(input.workspaceId)
    rememberSession(row)
    const rows = get().sessionsByWorkspace[input.workspaceId] ?? []
    set({
      sessionsByWorkspace: {
        ...get().sessionsByWorkspace,
        [input.workspaceId]: rows.some((session) => session.id === row.id) ? rows : [...rows, row]
      },
      activeSessionByWorkspace: { ...get().activeSessionByWorkspace, [input.workspaceId]: row.id }
    })
    // History arrives after the tab is already showing; live events that beat it are kept.
    void loadHistory(row.id).catch(() => {
      if (workspaceEpoch(input.workspaceId) !== epoch) return
      if (get().eventsBySession[row.id] === undefined) {
        set({ eventsBySession: { ...get().eventsBySession, [row.id]: [] } })
      }
    })
    return row
  },

  async reopen(workspaceId, sessionId) {
    const epoch = workspaceEpoch(workspaceId)
    await window.loom.sessions.reopen(sessionId)
    if (workspaceEpoch(workspaceId) !== epoch) return
    const unreadBySession = { ...get().unreadBySession }
    delete unreadBySession[sessionId]
    set({ unreadBySession })
    await get().loadUnread()
    if (workspaceEpoch(workspaceId) !== epoch) return
    await get().load(workspaceId)
    if (workspaceEpoch(workspaceId) !== epoch) return
    get().setActive(workspaceId, sessionId)
  },

  setActive(workspaceId, sessionId) {
    if (forgottenWorkspaces.has(workspaceId)) return
    const session =
      get().sessionsByWorkspace[workspaceId]?.find((row) => row.id === sessionId) ??
      Object.values(get().childrenByParent)
        .flat()
        .find((row) => row.id === sessionId)
    if (session?.parentSessionId) {
      if (session.parentWorkspaceId) get().setActive(session.parentWorkspaceId, session.parentSessionId)
      return
    }
    set({ activeSessionByWorkspace: { ...get().activeSessionByWorkspace, [workspaceId]: sessionId } })
  }
}))

/** A late completion from an older connection cannot end the newest prompt/turn. */
export function isTurnRunning(events: AgentEvent[]): boolean {
  return openTurn(events) !== undefined
}

let subscribed = false
export function subscribeSessionEvents(shouldPlayCompletionSound?: (sessionId: string) => boolean): void {
  if (subscribed) return
  subscribed = true
  const completionChime = createCompletionChime(undefined, shouldPlayCompletionSound)
  const applyActivity = (activity: SessionActivity) => {
    const bySession = Object.fromEntries(
      Object.entries(activity.bySession).filter(([, id]) => !forgottenWorkspaces.has(id))
    )
    for (const [sessionId, workspaceId] of Object.entries(bySession))
      sessionWorkspaces.set(sessionId, workspaceId)
    useSessions.setState((s) =>
      activity.revision > s.activity.revision ? { activity: { ...activity, bySession } } : s
    )
  }
  window.loom.onSessionActivity(applyActivity)
  const beforeActivity = new Map(workspaceEpochs)
  void window.loom.sessions
    .activity()
    .then((activity) =>
      applyActivity({
        ...activity,
        bySession: Object.fromEntries(
          Object.entries(activity.bySession).filter(
            ([, id]) => workspaceEpoch(id) === (beforeActivity.get(id) ?? 0)
          )
        )
      })
    )
    .catch((error: unknown) => {
      console.error('Could not load session activity', error)
    })
  window.loom.onSessionEvent((push) => {
    const { sessionId, event, unread } = push
    const workspaceId = push.workspaceId ?? unread?.workspaceId ?? sessionWorkspaces.get(sessionId)
    if (
      forgottenSessions.has(sessionId) ||
      (workspaceId !== undefined && forgottenWorkspaces.has(workspaceId))
    )
      return
    if (workspaceId !== undefined) sessionWorkspaces.set(sessionId, workspaceId)
    // Main numbers every event it pushes; the window type leaves the number out.
    const seq = (push as Partial<NumberedSessionEventPush>).seq
    const last = lastSeq.get(sessionId) ?? 0
    if (seq !== undefined && seq <= last) return
    if (
      seq !== undefined &&
      (loading.has(sessionId) ||
        (loaded.has(sessionId) && (seq > last + 1 || (waiting.get(sessionId)?.size ?? 0) > 0)))
    ) {
      const held = heldEvents(sessionId)
      if (held.has(seq)) return
      held.set(seq, { seq, event })
      void fetchEvents(sessionId, last).catch(() => {})
    }
    // A repeat was already shown, counted as unread and chimed for.
    else if (!showLive(sessionId, event, seq)) return
    if (unread !== undefined) {
      useSessions.setState((s) => ({ unreadBySession: { ...s.unreadBySession, [sessionId]: unread } }))
    }
    completionChime(push)
  })
  // Titles arrive after the first prompt: an excerpt first, then the model's own name.
  window.loom.onSessionTitle(({ sessionId, title }) => {
    useSessions.setState((s) => ({
      childrenByParent: Object.fromEntries(
        Object.entries(s.childrenByParent).map(([parentId, rows]) => [
          parentId,
          rows.map((row) =>
            row.id === sessionId
              ? { ...row, title }
              : row.parentSessionId === sessionId
                ? { ...row, parentTitle: title }
                : row
          )
        ])
      ),
      sessionsByWorkspace: Object.fromEntries(
        Object.entries(s.sessionsByWorkspace).map(([workspaceId, list]) => [
          workspaceId,
          list.map((row) =>
            row.id === sessionId
              ? { ...row, title }
              : row.parentSessionId === sessionId
                ? { ...row, parentTitle: title }
                : row
          )
        ])
      )
    }))
  })
  window.loom.onSessionsChanged?.(({ workspaceId }) => {
    void useSessions
      .getState()
      .load(workspaceId)
      .catch(() => {})
    for (const rows of Object.values(useSessions.getState().sessionsByWorkspace))
      for (const parent of rows)
        if (!parent.parentSessionId && parent.workspaceId !== workspaceId)
          void useSessions
            .getState()
            .loadChildren(parent)
            .catch(() => {})
  })
}
