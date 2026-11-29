import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { AgentEvent } from '../../shared/events'
const audio = vi.hoisted(() => ({
  speaking: false,
  listeners: new Set<() => void>(),
  stop: vi.fn(),
  subscribe(fn: () => void) {
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }
}))
vi.mock('./playback', () => ({ speechPlayer: audio }))
const tts = vi.hoisted(() => ({
  clients: [] as Array<{
    send: ReturnType<typeof vi.fn>
    flush: ReturnType<typeof vi.fn>
    stop: ReturnType<typeof vi.fn>
    finish(): void
    begin(): void
    fail(): void
  }>
}))
vi.mock('./tts', () => ({
  TtsClient: class {
    send = vi.fn()
    flush = vi.fn()
    stop = vi.fn()
    start = vi.fn()
    constructor(
      error: (message: string) => void,
      _: unknown,
      hooks: { onFinal(): void; onPlaybackStart(): void }
    ) {
      tts.clients.push({
        send: this.send,
        flush: this.flush,
        stop: this.stop,
        finish: () => hooks.onFinal(),
        begin: () => {
          audio.speaking = true
          hooks.onPlaybackStart()
        },
        fail: () => error('Disconnected')
      })
    }
  }
}))
import { VoiceSpeech } from './voiceSpeech'
const token = vi.fn()
const status = vi.fn()
const speak = vi.fn()
function controller() {
  return new VoiceSpeech(
    token,
    () => ({ voiceId: 'v', speechSpeed: 1 }),
    status,
    () => 'Running checks.'
  )
}
const event = (type: 'turn.started' | 'turn.done' | 'text.done' | 'text.delta', turnId: string, text = '') =>
  ({ type, turnId, text, at: 0, stopReason: 'end' }) as AgentEvent
beforeEach(() => {
  vi.useFakeTimers()
  tts.clients = []
  audio.speaking = false
  audio.listeners.clear()
  vi.clearAllMocks()
  token.mockResolvedValue({ kind: 'ok', token: 'token' })
  vi.stubGlobal('window', { speechSynthesis: { speak, cancel: vi.fn() } })
  vi.stubGlobal(
    'SpeechSynthesisUtterance',
    class {
      constructor(public text: string) {}
    }
  )
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})
it('ignores a token resolved after output stop without cancelling any worker', async () => {
  let resolve!: (value: unknown) => void
  token.mockReturnValue(
    new Promise((r) => {
      resolve = r
    })
  )
  const voice = controller()
  voice.receive([event('turn.started', 'a'), event('text.done', 'a', 'Hello.')])
  voice.stop()
  resolve({ kind: 'ok', token: 'late' })
  await Promise.resolve()
  expect(tts.clients).toHaveLength(0)
  voice.dispose()
})
it('preserves earlier playback when an automatic queued turn begins', async () => {
  const voice = controller()
  voice.receive([
    event('turn.started', 'a'),
    event('text.done', 'a', 'First reply.'),
    event('turn.done', 'a')
  ])
  await Promise.resolve()
  tts.clients[0]!.begin()
  voice.receive([event('turn.started', 'b'), event('text.done', 'b', 'Second reply.')])
  expect(tts.clients[0]!.stop).not.toHaveBeenCalled()
  tts.clients[0]!.finish()
  expect(tts.clients).toHaveLength(1)
  audio.speaking = false
  audio.listeners.forEach((fn) => fn())
  await Promise.resolve()
  expect(tts.clients[1]!.send).toHaveBeenCalledWith('Second reply.')
  voice.dispose()
})
it('speaks streamed/final and final-only messages once', async () => {
  const voice = controller()
  voice.receive([
    event('turn.started', 'a'),
    event('text.delta', 'a', 'Hello. '),
    event('text.done', 'a', 'Hello. World.')
  ])
  await Promise.resolve()
  expect(tts.clients[0]!.send.mock.calls.flat()).toEqual(['Hello.', 'World.'])
  tts.clients[0]!.finish()
  await Promise.resolve()
  voice.receive([event('text.done', 'a', 'Final only.')])
  await Promise.resolve()
  expect(tts.clients[1]!.send).toHaveBeenCalledWith('Final only.')
  voice.dispose()
})
it('handles only explicit spoken commands locally and never replays a partly heard reply', async () => {
  const voice = controller()
  expect(voice.command('stop')).toBe(false)
  voice.receive([event('turn.started', 'a'), event('text.done', 'a', 'A useful result.')])
  await Promise.resolve()
  tts.clients[0]!.begin()
  tts.clients[0]!.fail()
  expect(speak).not.toHaveBeenCalled()
  expect(status).toHaveBeenLastCalledWith(
    expect.objectContaining({ phase: 'error', error: expect.any(String) })
  )
  expect(voice.command("what's happening?")).toBe(true)
  expect(voice.command('stop speaking')).toBe(true)
  voice.dispose()
})
it('caps automatic feedback and never repeats identical work descriptions', async () => {
  const describe = vi.fn(() => 'Running checks.')
  const voice = new VoiceSpeech(token, () => ({ voiceId: 'v', speechSpeed: 1 }), status, describe)
  voice.markInput('Please inspect')
  voice.receive([{ type: 'user.text', turnId: 'a', text: 'Please inspect' }, event('turn.started', 'a')])
  await Promise.resolve()
  vi.advanceTimersByTime(600)
  await Promise.resolve()
  tts.clients[0]!.finish()
  await Promise.resolve()
  vi.advanceTimersByTime(14400)
  await Promise.resolve()
  tts.clients.at(-1)!.finish()
  await Promise.resolve()
  vi.advanceTimersByTime(120000)
  await Promise.resolve()
  const sent = tts.clients.flatMap((c) => c.send.mock.calls.flat()) as string[]
  expect(sent.join('').length).toBeLessThanOrEqual(270)
  expect(sent.filter((t) => t === 'Running checks.')).toHaveLength(1)
  expect(describe).toHaveBeenCalledTimes(3)
  voice.dispose()
})
it('never prepares or automatically acknowledges peer/delegated input', async () => {
  const voice = controller()
  voice.receive([
    {
      type: 'user.text',
      turnId: 'a',
      text: 'Peer request',
      peer: { messageId: 'm', sessionId: 's', workspaceId: 'w', rootId: 'r' }
    },
    event('turn.started', 'a')
  ])
  vi.advanceTimersByTime(120000)
  await Promise.resolve()
  expect(token).not.toHaveBeenCalled()
  voice.dispose()
})
it('closes unused preparation after twenty seconds without reconnecting', async () => {
  const voice = controller()
  voice.markInput('Please inspect')
  voice.receive([{ type: 'user.text', turnId: 'a', text: 'Please inspect' }, event('turn.started', 'a')])
  await Promise.resolve()
  // Occupied output suppresses automatic feedback, while worker text suppresses acceptance.
  audio.speaking = true
  voice.receive([event('text.delta', 'a', '```\n')])
  vi.advanceTimersByTime(20000)
  await Promise.resolve()
  expect(tts.clients[0]!.stop).toHaveBeenCalledTimes(1)
  const before = token.mock.calls.length
  vi.advanceTimersByTime(120000)
  await Promise.resolve()
  expect(token).toHaveBeenCalledTimes(before)
  voice.dispose()
})
it('drops queued automatic narration when its turn completes before playback begins', async () => {
  const voice = controller()
  voice.markInput('Please inspect')
  voice.receive([{ type: 'user.text', turnId: 'a', text: 'Please inspect' }, event('turn.started', 'a')])
  await Promise.resolve()
  vi.advanceTimersByTime(600)
  // The acceptance text is sent, but no audio has begun.
  voice.receive([event('turn.done', 'a')])
  expect(tts.clients[0]!.stop).toHaveBeenCalledTimes(1)
  tts.clients[0]!.begin()
  expect(status).not.toHaveBeenLastCalledWith(expect.objectContaining({ phase: 'speaking' }))
  voice.dispose()
})
it('does not announce a voice failure for speculative preparation without pending text', async () => {
  token.mockResolvedValue({ kind: 'needs-key' })
  const voice = controller()
  voice.markInput('Please inspect')
  voice.receive([{ type: 'user.text', turnId: 'a', text: 'Please inspect' }, event('turn.started', 'a')])
  await Promise.resolve()
  expect(status.mock.calls.some(([state]) => state.phase === 'error')).toBe(false)
  voice.dispose()
})
it('silently parses a stopped fenced message and resumes only at a new whole message', async () => {
  const voice = controller()
  const prefix = 'An unfinished fragment\n```ts\nconst secret = 1\n'
  voice.receive([event('turn.started', 'a'), event('text.delta', 'a', prefix)])
  await Promise.resolve()
  voice.stop()
  voice.receive([
    event('text.delta', 'a', 'const hidden = 2\n```\nThe old continuation. '),
    event('text.done', 'a', prefix + 'const hidden = 2\n```\nThe old continuation. End.')
  ])
  await Promise.resolve()
  expect(
    tts.clients
      .flatMap((c) => c.send.mock.calls.flat())
      .filter((t) => String(t).includes('hidden') || String(t).includes('continuation'))
  ).toEqual([])
  voice.receive([event('text.done', 'a', 'A new whole message.')])
  await Promise.resolve()
  expect(tts.clients.at(-1)!.send).toHaveBeenCalledWith('A new whole message.')
  voice.dispose()
})
it('clears a previous playback failure when a later healthy job begins', async () => {
  const voice = controller()
  voice.receive([event('text.done', 'a', 'First reply.')])
  await Promise.resolve()
  tts.clients[0]!.begin()
  tts.clients[0]!.fail()
  audio.speaking = false
  audio.listeners.forEach((fn) => fn())
  voice.receive([event('text.done', 'b', 'Recovered reply.')])
  await Promise.resolve()
  tts.clients.at(-1)!.begin()
  expect(status).toHaveBeenLastCalledWith(expect.objectContaining({ phase: 'speaking', error: null }))
  voice.dispose()
})
it('preserves requested output while hidden and suppresses only automatic narration', async () => {
  let visible = true
  const voice = new VoiceSpeech(
    token,
    () => ({ voiceId: 'v', speechSpeed: 1 }),
    status,
    () => 'Working.',
    () => visible
  )
  voice.markInput('Please inspect')
  voice.receive([{ type: 'user.text', turnId: 'a', text: 'Please inspect' }, event('turn.started', 'a')])
  await Promise.resolve()
  visible = false
  vi.advanceTimersByTime(600)
  expect(tts.clients[0]!.send).not.toHaveBeenCalled()
  voice.receive([event('text.done', 'a', 'Requested output.')])
  await Promise.resolve()
  tts.clients[0]!.begin()
  expect(tts.clients[0]!.stop).not.toHaveBeenCalled()
  expect(tts.clients[0]!.send).toHaveBeenCalledWith('Requested output.')
  voice.dispose()
})
it('keeps empty speculation idle but marks actual pending text as preparing', async () => {
  const voice = controller()
  voice.markInput('Please inspect')
  voice.receive([{ type: 'user.text', turnId: 'a', text: 'Please inspect' }, event('turn.started', 'a')])
  await Promise.resolve()
  expect(status.mock.calls.some(([state]) => state.phase === 'preparing')).toBe(false)
  voice.receive([event('text.delta', 'a', 'Actual pending sentence. ')])
  expect(status).toHaveBeenLastCalledWith(expect.objectContaining({ phase: 'preparing' }))
  voice.dispose()
})
it('answers status after audible output, ahead of backlog, without sealing worker prose', async () => {
  const voice = controller()
  voice.receive([event('text.delta', 'a', 'Current reply. ')])
  await Promise.resolve()
  tts.clients[0]!.begin()
  voice.receive([event('text.done', 'b', 'Queued backlog.')])
  voice.command('status update')
  expect(tts.clients[0]!.flush).not.toHaveBeenCalled()
  voice.receive([event('text.done', 'a', 'Current reply. Complete.')])
  tts.clients[0]!.finish()
  audio.speaking = false
  audio.listeners.forEach((fn) => fn())
  await Promise.resolve()
  expect(tts.clients[1]!.send).toHaveBeenCalledWith('Running checks.')
  voice.dispose()
})
it('suppresses the rest of an overflowing turn, retaining the warning through earlier audio', async () => {
  const voice = controller()
  voice.receive([event('text.done', 'a', 'Opening sentence.')])
  await Promise.resolve()
  tts.clients[0]!.begin()
  for (let i = 0; i < 19; i++) voice.receive([event('text.done', `backlog${i}`, 'B'.repeat(599) + '.')])
  voice.receive([
    event('text.delta', 'a', 'X'.repeat(599) + '. '),
    event('text.delta', 'a', 'Do not resume with holes. ')
  ])
  tts.clients[0]!.begin()
  expect(tts.clients[0]!.send).not.toHaveBeenCalledWith('Do not resume with holes.')
  expect(status).toHaveBeenLastCalledWith(
    expect.objectContaining({ error: expect.stringContaining('transcript') })
  )
  voice.dispose()
})
it('caches unavailable token setup across jobs in a controller epoch', async () => {
  token.mockResolvedValue({ kind: 'needs-key' })
  const voice = controller()
  voice.receive([event('text.done', 'a', 'First.')])
  await Promise.resolve()
  const first = speak.mock.calls[0]![0] as SpeechSynthesisUtterance
  first.onstart?.({} as SpeechSynthesisEvent)
  first.onend?.({} as SpeechSynthesisEvent)
  voice.receive([event('text.done', 'b', 'Second.')])
  await Promise.resolve()
  expect(token).toHaveBeenCalledTimes(1)
  expect(speak).toHaveBeenCalledTimes(2)
  voice.dispose()
})
it('releases output with readable failure when system speech throws synchronously', async () => {
  token.mockResolvedValue({ kind: 'needs-key' })
  speak.mockImplementation(() => {
    throw new Error('blocked')
  })
  const voice = controller()
  voice.receive([event('text.done', 'a', 'First.')])
  await Promise.resolve()
  await Promise.resolve()
  expect(status).toHaveBeenLastCalledWith(
    expect.objectContaining({ phase: 'error', error: expect.stringContaining('transcript') })
  )
  speak.mockImplementation(() => {})
  voice.receive([event('text.done', 'b', 'Second.')])
  await Promise.resolve()
  expect(speak).toHaveBeenCalledTimes(2)
  voice.dispose()
})
it('times out an OS voice that never starts without limiting speech after onstart', async () => {
  token.mockResolvedValue({ kind: 'needs-key' })
  const voice = controller()
  voice.receive([event('text.done', 'a', 'First.')])
  await Promise.resolve()
  const stale = speak.mock.calls[0]![0] as SpeechSynthesisUtterance
  vi.advanceTimersByTime(5000)
  expect(status).toHaveBeenLastCalledWith(
    expect.objectContaining({ phase: 'error', error: expect.stringContaining('transcript') })
  )
  voice.receive([event('text.done', 'b', 'Second.')])
  await Promise.resolve()
  const next = speak.mock.calls[1]![0] as SpeechSynthesisUtterance
  next.onstart?.({} as SpeechSynthesisEvent)
  vi.advanceTimersByTime(60000)
  expect(status).toHaveBeenLastCalledWith(expect.objectContaining({ phase: 'speaking', error: null }))
  stale.onstart?.({} as SpeechSynthesisEvent)
  expect(status).toHaveBeenLastCalledWith(expect.objectContaining({ phase: 'speaking', error: null }))
  voice.dispose()
})
it('cancels pending OS reassurance when completion supersedes it', async () => {
  token.mockResolvedValue({ kind: 'needs-key' })
  const voice = controller()
  voice.markInput('Please inspect')
  voice.receive([{ type: 'user.text', turnId: 'a', text: 'Please inspect' }, event('turn.started', 'a')])
  await Promise.resolve()
  vi.advanceTimersByTime(600)
  expect(speak).toHaveBeenCalledTimes(1)
  voice.receive([event('turn.done', 'a')])
  expect(window.speechSynthesis.cancel).toHaveBeenCalledTimes(1)
  voice.dispose()
})
it('announces blocking requests once with safe priority and withdraws resolved pending alerts', async () => {
  const voice = controller()
  voice.receive([event('text.done', 'a', 'Current result.')])
  await Promise.resolve()
  tts.clients[0]!.begin()
  voice.receive([event('text.done', 'b', 'Queued backlog.')])
  const question = {
    type: 'question.requested',
    turnId: 'b',
    requestId: 'q',
    blocking: true,
    purpose: 'approval',
    questions: [
      {
        id: 'secret',
        header: 'Secret',
        question: 'Never speak this credential',
        isSecret: true,
        isOther: false
      }
    ]
  } as AgentEvent
  voice.receive([question, question])
  tts.clients[0]!.finish()
  audio.speaking = false
  audio.listeners.forEach((fn) => fn())
  await Promise.resolve()
  const alert = tts.clients[1]!.send.mock.calls.flat().join(' ')
  expect(alert).toContain('Approval needed')
  expect(alert.length).toBeLessThanOrEqual(60)
  expect(alert).not.toContain('credential')
  voice.receive([{ type: 'question.resolved', turnId: 'b', requestId: 'q' }])
  expect(tts.clients[1]!.stop).toHaveBeenCalledTimes(1)
  voice.dispose()
})
it('speaks at most six hundred worker characters per message plus one transcript-rest cue', async () => {
  const voice = controller()
  const sentence = 'A'.repeat(198) + '.'
  const message = Array(8).fill(sentence).join(' ')
  voice.receive([event('text.done', 'a', message)])
  await Promise.resolve()
  const sent = tts.clients[0]!.send.mock.calls.flat() as string[]
  const cue = 'The rest is in the transcript.'
  expect(sent.filter((text) => text === cue)).toHaveLength(1)
  expect(sent.filter((text) => text !== cue).join(' ').length).toBeLessThanOrEqual(600)
  tts.clients[0]!.finish()
  await Promise.resolve()
  voice.receive([event('text.done', 'a', 'A later whole message.')])
  await Promise.resolve()
  expect(tts.clients.at(-1)!.send).toHaveBeenCalledWith('A later whole message.')
  voice.dispose()
})
it('keeps intentional status available independently of a full worker backlog', async () => {
  const voice = controller()
  for (let i = 0; i < 20; i++) voice.receive([event('text.done', `t${i}`, 'A'.repeat(599) + '.')])
  await Promise.resolve()
  tts.clients[0]!.begin()
  voice.command('status update')
  tts.clients[0]!.finish()
  audio.speaking = false
  audio.listeners.forEach((fn) => fn())
  await Promise.resolve()
  expect(tts.clients[1]!.send).toHaveBeenCalledWith('Running checks.')
  voice.dispose()
})
it('recovers transient token setup on a later job without retrying the failed job', async () => {
  token
    .mockResolvedValueOnce({ kind: 'error', message: 'Network timed out' })
    .mockResolvedValue({ kind: 'ok', token: 't' })
  const voice = controller()
  voice.receive([event('text.done', 'a', 'First.')])
  await Promise.resolve()
  const fallback = speak.mock.calls[0]![0] as SpeechSynthesisUtterance
  fallback.onstart?.({} as SpeechSynthesisEvent)
  fallback.onend?.({} as SpeechSynthesisEvent)
  expect(token).toHaveBeenCalledTimes(1)
  voice.receive([event('text.done', 'b', 'Second.')])
  await Promise.resolve()
  expect(token).toHaveBeenCalledTimes(2)
  expect(tts.clients[0]!.send).toHaveBeenCalledWith('Second.')
  voice.dispose()
})
it('does not retry transient preparation for automatic feedback, but permits later worker text', async () => {
  token
    .mockResolvedValueOnce({ kind: 'error', message: 'Network timed out' })
    .mockResolvedValue({ kind: 'ok', token: 't' })
  const voice = controller()
  voice.markInput('Please inspect')
  voice.receive([{ type: 'user.text', turnId: 'a', text: 'Please inspect' }, event('turn.started', 'a')])
  await Promise.resolve()
  vi.advanceTimersByTime(600)
  await Promise.resolve()
  expect(token).toHaveBeenCalledTimes(1)
  const fallback = speak.mock.calls[0]![0] as SpeechSynthesisUtterance
  fallback.onstart?.({} as SpeechSynthesisEvent)
  fallback.onend?.({} as SpeechSynthesisEvent)
  voice.receive([event('text.done', 'a', 'Actual worker result.')])
  await Promise.resolve()
  expect(token).toHaveBeenCalledTimes(2)
  expect(tts.clients[0]!.send).toHaveBeenCalledWith('Actual worker result.')
  voice.dispose()
})
it('finishes delivered prose before a blocking alert without waiting for worker completion', async () => {
  const voice = controller()
  voice.receive([event('text.delta', 'a', 'I found a problem. ')])
  await Promise.resolve()
  tts.clients[0]!.begin()
  audio.speaking = false
  audio.listeners.forEach((fn) => fn())
  voice.receive([{ type: 'question.requested', turnId: 'a', requestId: 'q', blocking: true, questions: [] }])
  expect(tts.clients[0]!.flush).toHaveBeenCalledTimes(1)
  tts.clients[0]!.finish()
  await Promise.resolve()
  expect(tts.clients[1]!.send).toHaveBeenCalledWith(
    'Your answer is needed. Please check the question on screen.'
  )
  voice.dispose()
})
