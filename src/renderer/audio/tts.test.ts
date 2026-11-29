import { afterEach, beforeEach, expect, it, vi } from 'vitest'
const player = vi.hoisted(() => ({ enqueue: vi.fn(), stop: vi.fn() }))
vi.mock('./playback', () => ({ speechPlayer: player }))
import { TtsClient } from './tts'
class Socket {
  static OPEN = 1
  static CONNECTING = 0
  static instances: Socket[] = []
  readyState = 0
  onopen: (() => void) | null = null
  onclose: (() => void) | null = null
  onerror: (() => void) | null = null
  onmessage: ((event: { data: string }) => void) | null = null
  send = vi.fn()
  close = vi.fn(() => {
    this.readyState = 3
  })
  constructor() {
    Socket.instances.push(this)
  }
  open() {
    this.readyState = 1
    this.onopen?.()
  }
  message(value: unknown) {
    this.onmessage?.({ data: JSON.stringify(value) })
  }
}
beforeEach(() => {
  vi.useFakeTimers()
  Socket.instances = []
  vi.stubGlobal('WebSocket', Socket)
  vi.clearAllMocks()
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})
it('recovers once when connection never opens, ignoring late audio', () => {
  const error = vi.fn()
  const client = new TtsClient(error)
  client.start('token', 'voice', 1)
  client.send('Hello')
  vi.advanceTimersByTime(5000)
  expect(error).toHaveBeenCalledTimes(1)
  Socket.instances[0]!.message({ audio: 'late' })
  Socket.instances[0]!.onerror?.()
  expect(player.enqueue).not.toHaveBeenCalled()
  expect(error).toHaveBeenCalledTimes(1)
})
it('starts the first-audio budget when text reaches an open connection', () => {
  const error = vi.fn()
  const client = new TtsClient(error)
  client.start('token', 'voice', 1)
  Socket.instances[0]!.open()
  vi.advanceTimersByTime(6000)
  expect(error).not.toHaveBeenCalled()
  client.send('Hello')
  vi.advanceTimersByTime(5000)
  expect(error).toHaveBeenCalledTimes(1)
})
it('normal finalization releases ownership once without stopping buffered playback', () => {
  const error = vi.fn(),
    final = vi.fn()
  const client = new TtsClient(error, undefined, { onFinal: final })
  client.start('token', 'voice', 1)
  const socket = Socket.instances[0]!
  socket.open()
  client.send('Hello')
  socket.message({ audio: 'pcm' })
  socket.message({ isFinal: true })
  socket.onclose?.()
  vi.advanceTimersByTime(10000)
  expect(final).toHaveBeenCalledTimes(1)
  expect(error).not.toHaveBeenCalled()
  expect(player.stop).not.toHaveBeenCalled()
})
it('unexpected closure reports once and explicit stop suppresses every late callback', () => {
  const error = vi.fn()
  const client = new TtsClient(error)
  client.start('token', 'voice', 1)
  const socket = Socket.instances[0]!
  socket.open()
  socket.onclose?.()
  socket.onerror?.()
  expect(error).toHaveBeenCalledTimes(1)
  client.stop()
  socket.message({ audio: 'late' })
  expect(player.enqueue).not.toHaveBeenCalled()
})
it('reports only aligned text whose audio buffer starts, excluding later unsounded text', () => {
  const started = vi.fn()
  const client = new TtsClient(vi.fn(), undefined, { onPlaybackStart: started })
  client.start('token', 'voice', 1)
  const socket = Socket.instances[0]!
  socket.open()
  client.send('First.')
  socket.message({ audio: 'pcm', alignment: { chars: Array.from('First. ') } })
  client.send('Unplayed future text.')
  expect(started).not.toHaveBeenCalled()
  const onStart = player.enqueue.mock.calls[0]![1] as () => void
  onStart()
  expect(started).toHaveBeenCalledExactlyOnceWith('First. ')
})
it('does not invent caption offsets after audio arrives without alignment', () => {
  const started = vi.fn()
  const client = new TtsClient(vi.fn(), undefined, { onPlaybackStart: started })
  client.start('token', 'voice', 1)
  const socket = Socket.instances[0]!
  socket.open()
  client.send('Several words here.')
  socket.message({ audio: 'pcm' })
  socket.message({ audio: 'pcm', alignment: { chars: Array.from('words ') } })
  for (const call of player.enqueue.mock.calls) (call[1] as () => void)()
  expect(started.mock.calls.flat()).toEqual([null, null])
})
