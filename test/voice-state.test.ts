import { describe, expect, it } from 'vitest'
import type { AgentEvent } from '../src/shared/events'
import {
  deriveVoiceState,
  deriveVoiceWork,
  describeVoiceWork,
  narrateVoiceWork,
  unspokenCounts
} from '../src/shared/voice'

const t = 't1'
const user: AgentEvent = { type: 'user.text', turnId: t, text: 'fix it' }
const started: AgentEvent = { type: 'turn.started', turnId: t, at: 1 }
const call = (callId: string, name = 'Read'): Extract<AgentEvent, { type: 'tool.call' }> => ({
  type: 'tool.call',
  turnId: t,
  callId,
  name,
  args: { file_path: `src/${callId}.ts` }
})

describe('independent voice work projection', () => {
  const question: AgentEvent = {
    type: 'question.requested',
    requestId: 'approval',
    turnId: t,
    purpose: 'approval',
    blocking: true,
    questions: [
      { id: 'q', header: 'Permission', question: 'SECRET QUESTION', isOther: false, isSecret: true }
    ]
  }

  it('keeps newer work when a retired provider completes after the new prompt', () => {
    const events: AgentEvent[] = [
      user,
      { ...started, turnId: 'provider-old' },
      { ...done(), turnId: 'provider-old' },
      { ...user, turnId: 'prompt-new' },
      { ...started, turnId: 'provider-new', at: 2 },
      { ...call('new'), turnId: 'provider-new' },
      { ...done(), turnId: 'provider-old' }
    ]
    expect(deriveVoiceWork(events)).toMatchObject({ kind: 'working', toolCount: 1, startedAt: 2 })
    expect(stateOf(events)).toMatchObject({ kind: 'working' })
    expect(deriveVoiceWork([...events, { ...done(), turnId: 'provider-new' }])).toMatchObject({
      kind: 'ready',
      toolCount: 0
    })
  })

  it('ignores retired starts and errors while a new prompt awaits its provider', () => {
    const events: AgentEvent[] = [
      user,
      { ...started, turnId: 'old-provider' },
      { ...done(), turnId: 'old-provider' },
      { ...user, turnId: 'next-prompt' },
      { ...started, turnId: 'old-provider' },
      { type: 'error', turnId: 'old-provider', code: 'old', message: 'Retired error', retryable: false },
      { ...done('error'), turnId: 'old-provider' }
    ]
    expect(deriveVoiceWork(events)).toMatchObject({ kind: 'thinking', startedAt: null, message: null })
  })

  it('does not offer completed-response counts when only an older turn has completed', () => {
    const events: AgentEvent[] = [
      user,
      started,
      done(),
      { ...user, turnId: 'next' },
      { ...started, turnId: 'next' },
      { ...call('edit', 'edit_file'), turnId: 'next' },
      done()
    ]
    expect(unspokenCounts(events)).toBeNull()
  })

  it('describes the newest remaining activity without conflating children and tools', () => {
    const events: AgentEvent[] = [
      user,
      started,
      { type: 'subagent.start', turnId: t, callId: 'child', description: 'Review' },
      call('a', 'read_file')
    ]
    expect(describeVoiceWork(events)).toBe('Reading files · 1 tool active · 1 subagent active')
    expect(describeVoiceWork([...events, result('a')])).toBe('Working · 1 subagent active')
  })

  it('tracks tools and children separately while speech and a pending approval coexist', () => {
    const events: AgentEvent[] = [
      user,
      started,
      call('a'),
      call('b'),
      { type: 'subagent.start', turnId: t, callId: 'child', description: 'SECRET TASK' },
      question
    ]
    expect(deriveVoiceState(events, 'idle', true)).toEqual({ kind: 'speaking' })
    expect(deriveVoiceWork(events)).toMatchObject({
      kind: 'waiting',
      toolCount: 2,
      childCount: 1,
      pendingQuestions: [question]
    })
    expect(deriveVoiceWork([...events, result('b')])).toMatchObject({
      toolCount: 1,
      childCount: 1,
      pendingQuestions: [question]
    })
    expect(describeVoiceWork(events)).toContain('approval')
    expect(describeVoiceWork(events)).not.toContain('SECRET')
  })

  it('resolves requests individually and preserves nonblocking follow-ups after completion', () => {
    const followUp: AgentEvent = { ...question, requestId: 'follow-up', purpose: undefined, blocking: false }
    const events = [user, started, call('a'), question, followUp]
    const answered: AgentEvent = {
      type: 'question.answered',
      turnId: t,
      requestId: 'approval',
      answers: { q: ['yes'] }
    }
    expect(deriveVoiceWork([...events, answered])).toMatchObject({
      kind: 'working',
      pendingQuestions: [followUp]
    })
    expect(deriveVoiceWork([...events, done()])).toMatchObject({
      kind: 'ready',
      pendingQuestions: [followUp]
    })
    expect(
      deriveVoiceWork([...events, answered, { type: 'question.resolved', turnId: t, requestId: 'follow-up' }])
    ).toMatchObject({ pendingQuestions: [] })
  })

  it('describes activity without exposing command arguments or arbitrary tool names', () => {
    const events = [user, started, { ...call('a', 'SECRET_TOOL'), args: { command: 'SECRET COMMAND' } }]
    expect(describeVoiceWork(events)).toBe('Working · 1 tool active')
    expect(describeVoiceWork([user, started, call('a', 'bash')])).toBe('Running a command · 1 tool active')
  })

  it('narrates verified work naturally without UI metadata or technical arguments', () => {
    const events: AgentEvent[] = [
      user,
      started,
      { ...call('a', 'bash'), args: { command: 'curl https://SECRET.test --token=SECRET' } },
      { type: 'subagent.start', turnId: t, callId: 'child', description: 'SECRET CHILD TASK' }
    ]
    const narration = narrateVoiceWork(events)
    expect(narration).toMatch(/1 tool/)
    expect(narration).toMatch(/1 subagent/)
    expect(narration).not.toMatch(/·|SECRET|curl|https|--token/)
    expect(describeVoiceWork(events)).toContain(' · ')
  })

  it('narrates waiting and remaining parallel activity without question secrets or success claims', () => {
    const events: AgentEvent[] = [user, started, call('a'), call('b'), question]
    const narration = narrateVoiceWork(events)
    expect(narration).toMatch(/approval/i)
    expect(narration).toMatch(/2 tools/)
    expect(narration).not.toMatch(/SECRET|·|complete|successful/)
    expect(
      narrateVoiceWork([
        ...events,
        { type: 'question.answered', turnId: t, requestId: 'approval', answers: { q: ['SECRET ANSWER'] } }
      ])
    ).not.toMatch(/approval|SECRET/)
    expect(narrateVoiceWork([user])).toMatch(/received/i)
    expect(narrateVoiceWork([user, started, done()])).toMatch(/no task.*running/i)
  })

  it('supports provider-only histories and legacy failed starts', () => {
    expect(deriveVoiceWork([started, call('a')])).toMatchObject({ kind: 'working', toolCount: 1 })
    expect(deriveVoiceWork([user, { ...done('error'), turnId: 'unannounced' }])).toMatchObject({
      kind: 'error',
      message: 'The turn failed'
    })
  })
})
const result = (callId: string): AgentEvent => ({
  type: 'tool.result',
  turnId: t,
  callId,
  ok: true,
  output: ''
})
const done = (stopReason: 'end' | 'error' = 'end'): AgentEvent => ({
  type: 'turn.done',
  turnId: t,
  stopReason
})

/** The stage reads only the event stream, so each backend's ordering must land on the right state. */
const stateOf = (events: AgentEvent[]) => deriveVoiceState(events, 'idle', false)

describe('voice stage state across backend event orderings', () => {
  it('waits in thinking from send until the backend reports anything', () => {
    expect(stateOf([])).toEqual({ kind: 'ready' })
    expect(stateOf([user])).toEqual({ kind: 'thinking' })
    expect(stateOf([user, started])).toEqual({ kind: 'thinking' })
  })

  it('streams text, then works on a tool, then returns to thinking (claude, loop backends)', () => {
    const streamed: AgentEvent[] = [user, started, { type: 'text.delta', turnId: t, text: 'Looking. ' }]
    expect(stateOf(streamed)).toEqual({ kind: 'thinking' })
    const working = [...streamed, call('a')]
    expect(stateOf(working)).toEqual({
      kind: 'working',
      activity: { kind: 'tool', name: 'Read', args: { file_path: 'src/a.ts' } }
    })
    expect(stateOf([...working, result('a')])).toEqual({ kind: 'thinking' })
    expect(stateOf([...working, result('a'), done()])).toEqual({ kind: 'ready' })
  })

  it('stays working while any parallel call is still open, showing the latest open one', () => {
    const events = [user, started, call('a'), call('b', 'Grep'), result('b')]
    expect(stateOf(events)).toMatchObject({ kind: 'working', activity: { kind: 'tool', name: 'Read' } })
  })

  it('handles codex emitting only text.done at the end of a turn', () => {
    const mid = [user, started, call('a', 'Bash'), result('a')]
    expect(stateOf(mid)).toEqual({ kind: 'thinking' })
    expect(stateOf([...mid, { type: 'text.done', turnId: t, text: 'Done.' }, done()])).toEqual({
      kind: 'ready'
    })
  })

  it('treats a subagent as work until it ends', () => {
    const events: AgentEvent[] = [
      user,
      started,
      { type: 'subagent.start', turnId: t, callId: 's', description: 'Survey the parser' }
    ]
    expect(stateOf(events)).toEqual({
      kind: 'working',
      activity: { kind: 'subagent', description: 'Survey the parser' }
    })
    expect(stateOf([...events, { type: 'subagent.end', turnId: t, callId: 's', ok: true }])).toEqual({
      kind: 'thinking'
    })
  })

  it('surfaces a failed turn until the next message, including turn-less spawn failures', () => {
    const failed: AgentEvent[] = [
      user,
      started,
      { type: 'error', turnId: t, code: 'backend', message: 'rate limited', retryable: false },
      done('error')
    ]
    expect(stateOf(failed)).toEqual({ kind: 'error', message: 'rate limited' })
    expect(stateOf([...failed, { ...user, turnId: 't2' }])).toEqual({ kind: 'thinking' })
    const spawn: AgentEvent[] = [
      user,
      { type: 'error', code: 'spawn', message: 'spawn codex ENOENT', retryable: false }
    ]
    expect(stateOf(spawn)).toEqual({ kind: 'error', message: 'spawn codex ENOENT' })
  })

  it('drops a recoverable mid-turn error once the agent carries on', () => {
    const events: AgentEvent[] = [
      user,
      started,
      { type: 'error', code: 'checkpoint.save', message: 'checkpoint failed', retryable: false },
      { type: 'text.delta', turnId: t, text: 'Continuing. ' },
      done()
    ]
    expect(stateOf(events)).toEqual({ kind: 'ready' })
  })
})
