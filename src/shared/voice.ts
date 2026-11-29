import type { AgentEvent, QuestionRequest } from './events'
import { openTurn } from './turn-state'
import type { TalkPhase } from './stt'

/** What the agent is busy with; the stage formats it (tools reuse the transcript's summary). */
export type VoiceActivity =
  { kind: 'tool'; name: string; args: unknown } | { kind: 'subagent'; description: string }

export type VoiceState =
  | { kind: 'ready' }
  | { kind: 'listening' }
  | { kind: 'finalizing' }
  | { kind: 'thinking' }
  | { kind: 'working'; activity: VoiceActivity }
  | { kind: 'speaking' }
  | { kind: 'error'; message: string }

/** Execution truth, independent of capture and output. Never infer progress from speech. */
export interface VoiceWork {
  kind: 'ready' | 'thinking' | 'working' | 'waiting' | 'error'
  activity: VoiceActivity | null
  toolCount: number
  childCount: number
  pendingQuestions: QuestionRequest[]
  startedAt: number | null
  message: string | null
  stopReason: Extract<AgentEvent, { type: 'turn.done' }>['stopReason'] | null
}

export function deriveVoiceWork(events: readonly AgentEvent[]): VoiceWork {
  const active = openTurn(events)
  // The prompt and provider use different IDs. Retired IDs must not join the current
  // projection merely because their late events arrived after the latest prompt.
  const promptId = active?.promptId
  let start = events.findLastIndex(
    (event) => event.type === 'user.text' && (promptId === undefined || event.turnId === promptId)
  )
  if (start === -1)
    start = events.findLastIndex(
      (event) => event.type === 'turn.started' && (promptId === undefined || event.turnId === promptId)
    )
  const retired = new Set<string>()
  for (const event of events.slice(0, Math.max(start, 0)))
    if ('turnId' in event && event.turnId !== undefined) retired.add(event.turnId)
  const ids = new Set<string>()
  const first = events[start]
  if (first !== undefined && 'turnId' in first && first.turnId !== undefined) ids.add(first.turnId)
  if (active !== undefined) {
    ids.add(active.promptId)
    ids.add(active.turnId)
  }
  const open = new Map<string, VoiceActivity>()
  let message: string | null = null
  let startedAt: number | null = null
  let stopReason: VoiceWork['stopReason'] = null
  let announced = false
  for (const event of events.slice(Math.max(start, 0))) {
    if (event.type === 'turn.started' && !retired.has(event.turnId)) {
      ids.add(event.turnId)
      announced = true
      startedAt ??= event.at
    }
    if ('turnId' in event && event.turnId !== undefined && !ids.has(event.turnId)) {
      // A legacy failed start may omit turn.started; openTurn owns that rule.
      if (event.type !== 'turn.done' || announced || retired.has(event.turnId)) continue
    }
    switch (event.type) {
      case 'tool.call':
        open.set(event.callId, { kind: 'tool', name: event.name, args: event.args })
        message = null
        break
      case 'subagent.start':
        open.set(event.callId, { kind: 'subagent', description: event.description })
        message = null
        break
      case 'tool.result':
        open.delete(event.callId)
        break
      case 'subagent.end':
        open.delete(event.callId)
        break
      case 'text.delta':
      case 'text.done':
      case 'reasoning.delta':
        message = null
        break
      case 'error':
        message = event.message
        break
      case 'turn.done':
        stopReason = event.stopReason
        if (event.stopReason === 'error') message ??= 'The turn failed'
        break
    }
  }
  // Questions outlive the current turn when explicitly marked nonblocking.
  const pending = new Map<string, QuestionRequest>()
  const ended = new Set<string>()
  for (const event of events) {
    if (event.type === 'question.requested') pending.set(event.requestId, event)
    else if (event.type === 'question.answered' || event.type === 'question.resolved')
      pending.delete(event.requestId)
    else if (event.type === 'turn.done') ended.add(event.turnId)
  }
  const pendingQuestions = [...pending.values()].filter(
    (question) => !question.blocking || !ended.has(question.turnId)
  )
  if (active === undefined) {
    open.clear()
  }
  const activities = [...open.values()]
  const activity = activities.at(-1) ?? null
  const waiting = pendingQuestions.some((question) => question.blocking && ids.has(question.turnId))
  const kind =
    message !== null
      ? 'error'
      : active === undefined
        ? 'ready'
        : waiting
          ? 'waiting'
          : activity !== null
            ? 'working'
            : 'thinking'
  return {
    kind,
    activity,
    toolCount: activities.filter((item) => item.kind === 'tool').length,
    childCount: activities.filter((item) => item.kind === 'subagent').length,
    pendingQuestions,
    startedAt,
    message,
    stopReason: active === undefined ? stopReason : null
  }
}

/** Safe narration: no raw arguments, worker prose, request text or secret answers. */
export function describeVoiceWork(events: readonly AgentEvent[]): string {
  const work = deriveVoiceWork(events)
  let label: string
  switch (work.kind) {
    case 'ready':
      label = work.stopReason === 'cancelled' ? 'Task stopped' : 'No task running'
      break
    case 'error':
      label = 'Task needs attention'
      break
    case 'waiting':
      label = work.pendingQuestions.some((q) => q.blocking && q.purpose === 'approval')
        ? 'Waiting for approval'
        : 'Waiting for your answer'
      break
    case 'thinking':
      label = work.startedAt === null ? 'Request received' : 'Working'
      break
    case 'working': {
      const name = work.activity?.kind === 'tool' ? work.activity.name.toLowerCase() : ''
      label =
        (
          {
            read: 'Reading files',
            read_file: 'Reading files',
            bash: 'Running a command',
            grep: 'Searching files',
            glob: 'Finding files',
            write_file: 'Writing files',
            edit_file: 'Editing files'
          } as Record<string, string>
        )[name] ?? 'Working'
      break
    }
  }
  const parts = [label]
  if (work.toolCount > 0) parts.push(`${work.toolCount} tool${work.toolCount === 1 ? '' : 's'} active`)
  if (work.childCount > 0) parts.push(`${work.childCount} subagent${work.childCount === 1 ? '' : 's'} active`)
  if (work.kind !== 'waiting' && work.pendingQuestions.length > 0)
    parts.push(
      `${work.pendingQuestions.length} question${work.pendingQuestions.length === 1 ? '' : 's'} available`
    )
  return parts.join(' · ')
}

/** Natural status from the same execution facts; never narrate worker arguments or questions. */
export function narrateVoiceWork(events: readonly AgentEvent[]): string {
  const work = deriveVoiceWork(events)
  let status: string
  switch (work.kind) {
    case 'ready':
      status = work.stopReason === 'cancelled' ? 'The task stopped.' : 'No task is running.'
      break
    case 'thinking':
      status = work.startedAt === null ? 'Your request was received.' : 'Work is in progress.'
      break
    case 'working':
      status = 'Work is in progress.'
      break
    case 'waiting':
      status = work.pendingQuestions.some((question) => question.blocking && question.purpose === 'approval')
        ? 'An approval needs your answer.'
        : 'A question needs your answer.'
      break
    case 'error':
      status = 'The task needs attention. Check the transcript.'
      break
  }
  const active: string[] = []
  if (work.toolCount > 0) active.push(`${work.toolCount} tool${work.toolCount === 1 ? '' : 's'}`)
  if (work.childCount > 0) active.push(`${work.childCount} subagent${work.childCount === 1 ? '' : 's'}`)
  if (active.length > 0)
    status += ` ${active.join(' and ')} ${work.toolCount + work.childCount === 1 ? 'is' : 'are'} still active.`
  if (work.kind !== 'waiting' && work.pendingQuestions.length > 0)
    status += ' A question is available in the transcript.'
  return status
}

/** Backward-compatible combined state; new UI consumes the work projection separately. */
export function deriveVoiceState(
  events: readonly AgentEvent[],
  talk: TalkPhase,
  speaking: boolean
): VoiceState {
  if (talk === 'capturing') return { kind: 'listening' }
  if (talk === 'finalizing') return { kind: 'finalizing' }
  if (speaking) return { kind: 'speaking' }
  const work = deriveVoiceWork(events)
  if (work.kind === 'error') return { kind: 'error', message: work.message ?? 'The turn failed' }
  if (work.kind === 'ready') return { kind: 'ready' }
  if (work.activity !== null) return { kind: 'working', activity: work.activity }
  return { kind: 'thinking' }
}

/**
 * What the last finished reply contained that speech skips, so the stage can point at it.
 * null while a turn is still running (or none has run). Fences are counted from text.done,
 * which every backend emits with the complete text.
 */
export function unspokenCounts(
  events: readonly AgentEvent[]
): { codeBlocks: number; fileEdits: number } | null {
  if (openTurn(events) !== undefined) return null
  const start = events.findLastIndex((event) => event.type === 'user.text')
  const boundary = events.findLast((event) => event.type === 'user.text' || event.type === 'turn.done')
  if (start === -1 || boundary?.type !== 'turn.done') return null
  let fences = 0
  let fileEdits = 0
  for (const event of events.slice(start + 1)) {
    if (event.type === 'text.done')
      fences += event.text.split('\n').filter((l) => l.trimStart().startsWith('```')).length
    else if (event.type === 'tool.call' && (event.name === 'write_file' || event.name === 'edit_file'))
      fileEdits += 1
  }
  return { codeBlocks: Math.floor(fences / 2), fileEdits }
}
