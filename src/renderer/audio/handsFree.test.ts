import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { STT_INITIAL, type SttState } from '../../shared/stt'
const speech = vi.hoisted(() => ({
  speaking: false,
  text: null as string | null,
  stop: vi.fn(),
  listeners: new Set<() => void>()
}))
const capture = vi.hoisted(() => ({ chunk: null as ((chunk: Int16Array) => void) | null, stop: vi.fn() }))
const clients = vi.hoisted(
  () =>
    [] as Array<{ state(state: SttState): void; commit(text: string): void; send: ReturnType<typeof vi.fn> }>
)
vi.mock('./speechController', () => ({
  getSpeechStatus: () => speech,
  subscribeSpeech: (fn: () => void) => {
    speech.listeners.add(fn)
    return () => speech.listeners.delete(fn)
  },
  stopSpeech: speech.stop
}))
vi.mock('./stt', () => ({
  startMic: async (fn: (chunk: Int16Array) => void) => {
    capture.chunk = fn
    return { stop: capture.stop, level: () => 0 }
  },
  SttClient: class {
    sendChunk = vi.fn()
    clear = vi.fn()
    cancel = vi.fn()
    start = vi.fn()
    constructor(state: (state: SttState) => void, hooks: { onCommit(text: string): void }) {
      clients.push({ state, commit: hooks.onCommit, send: this.sendChunk })
    }
  }
}))
import { HandsFreeListener } from './handsFree'
beforeEach(() => {
  vi.useFakeTimers()
  vi.clearAllMocks()
  clients.length = 0
  speech.listeners.clear()
  speech.speaking = false
  speech.text = null
  vi.stubGlobal('window', { loom: { elevenlabs: { sttToken: async () => ({ kind: 'ok', token: 't' }) } } })
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})
it('keeps default echo muting and permits recognized headphone interruption before one committed handoff', async () => {
  const utterance = vi.fn()
  const listener = new HandsFreeListener({ onState: vi.fn(), onUtterance: utterance, onStop: vi.fn() })
  await listener.start()
  speech.speaking = true
  speech.text = 'Reading files'
  speech.listeners.forEach((fn) => fn())
  capture.chunk!(Int16Array.of(12, -12))
  expect(clients[0]!.send).toHaveBeenLastCalledWith(Int16Array.of(0, 0))
  listener.setInterruptible(true)
  capture.chunk!(Int16Array.of(12, -12))
  expect(clients[0]!.send).toHaveBeenLastCalledWith(Int16Array.of(12, -12))
  clients[0]!.state({ ...STT_INITIAL, live: 'Please change direction' })
  expect(speech.stop).toHaveBeenCalledTimes(1)
  expect(utterance).not.toHaveBeenCalled()
  clients[0]!.commit('Please change direction')
  expect(utterance).toHaveBeenCalledExactlyOnceWith('Please change direction')
  listener.stop()
  clients[0]!.commit('Late input')
  expect(utterance).toHaveBeenCalledTimes(1)
})
it('drops opt-in echo without interrupting output or extending idle lifetime', async () => {
  const utterance = vi.fn(),
    stopped = vi.fn()
  const listener = new HandsFreeListener({ onState: vi.fn(), onUtterance: utterance, onStop: stopped })
  await listener.start()
  listener.setInterruptible(true)
  vi.advanceTimersByTime(290000)
  speech.speaking = true
  speech.text = 'Your request is running'
  speech.listeners.forEach((fn) => fn())
  clients[0]!.state({ ...STT_INITIAL, live: 'Your request is running' })
  clients[0]!.commit('Your request is running')
  expect(utterance).not.toHaveBeenCalled()
  expect(speech.stop).not.toHaveBeenCalled()
  vi.advanceTimersByTime(10000)
  expect(stopped).toHaveBeenCalledExactlyOnceWith('Hands-free turned off after 5 minutes of silence')
})
it('disarms headphone input after two output-adjacent handoffs and reports it to the toggle', async () => {
  const changed = vi.fn()
  const listener = new HandsFreeListener({
    onState: vi.fn(),
    onUtterance: vi.fn(),
    onStop: vi.fn(),
    onInterruptibleChange: changed
  })
  await listener.start()
  listener.setInterruptible(true)
  speech.speaking = true
  speech.text = 'Reading files'
  speech.listeners.forEach((fn) => fn())
  clients[0]!.commit('Inspect permissions')
  clients[0]!.commit('Inspect settings')
  expect(changed).toHaveBeenCalledExactlyOnceWith(false)
  capture.chunk!(Int16Array.of(10))
  expect(clients[0]!.send).toHaveBeenLastCalledWith(Int16Array.of(0))
  listener.stop()
})
it('counts adjacency at first recognition, preserving ordinary replies after output ends', async () => {
  const changed = vi.fn()
  const listener = new HandsFreeListener({
    onState: vi.fn(),
    onUtterance: vi.fn(),
    onStop: vi.fn(),
    onInterruptibleChange: changed
  })
  await listener.start()
  listener.setInterruptible(true)
  speech.speaking = true
  speech.text = 'Yes no and maybe'
  speech.listeners.forEach((fn) => fn())
  speech.speaking = false
  speech.listeners.forEach((fn) => fn())
  clients[0]!.commit('yes')
  clients[0]!.commit('no')
  expect(changed).not.toHaveBeenCalled()
  speech.speaking = true
  clients[0]!.state({ ...STT_INITIAL, live: 'First interruption' })
  speech.speaking = false
  clients[0]!.commit('First interruption')
  speech.speaking = true
  clients[0]!.state({ ...STT_INITIAL, live: 'Second interruption' })
  speech.speaking = false
  clients[0]!.commit('Second interruption')
  expect(changed).toHaveBeenCalledExactlyOnceWith(false)
  listener.stop()
})
it('disarms delayed unaligned echo from meaningful capture during short output, without partial dispatch', async () => {
  let now = 0
  vi.spyOn(performance, 'now').mockImplementation(() => now)
  const changed = vi.fn(),
    utterance = vi.fn()
  const listener = new HandsFreeListener({
    onState: vi.fn(),
    onUtterance: utterance,
    onStop: vi.fn(),
    onInterruptibleChange: changed
  })
  await listener.start()
  listener.setInterruptible(true)
  for (const text of ['First delayed echo', 'Second delayed echo']) {
    speech.speaking = true
    speech.text = null
    speech.listeners.forEach((fn) => fn())
    capture.chunk!(new Int16Array(1600).fill(1000))
    speech.speaking = false
    speech.listeners.forEach((fn) => fn())
    now += 3000
    clients[0]!.state({ ...STT_INITIAL, live: text })
    expect(utterance).toHaveBeenCalledTimes(text.startsWith('First') ? 0 : 1)
    clients[0]!.commit(text)
  }
  expect(changed).toHaveBeenCalledExactlyOnceWith(false)
  expect(utterance).toHaveBeenCalledTimes(2)
  listener.stop()
})
it('preserves ordinary short replies that begin after output and a quiet capture boundary', async () => {
  const changed = vi.fn(),
    utterance = vi.fn()
  const listener = new HandsFreeListener({
    onState: vi.fn(),
    onUtterance: utterance,
    onStop: vi.fn(),
    onInterruptibleChange: changed
  })
  await listener.start()
  listener.setInterruptible(true)
  for (const text of ['yes', 'no']) {
    speech.speaking = true
    speech.text = null
    speech.listeners.forEach((fn) => fn())
    capture.chunk!(new Int16Array(1600).fill(1000))
    speech.speaking = false
    speech.listeners.forEach((fn) => fn())
    capture.chunk!(new Int16Array(3200))
    capture.chunk!(new Int16Array(1600).fill(1000))
    clients[0]!.state({ ...STT_INITIAL, live: text })
    clients[0]!.commit(text)
  }
  expect(utterance.mock.calls.flat()).toEqual(['yes', 'no'])
  expect(changed).not.toHaveBeenCalled()
  listener.stop()
})
