import { speechPlayer } from './playback'

const TTS_URL = 'wss://api.elevenlabs.io/v1/text-to-speech'
const STREAM_PARAMS =
  'model_id=eleven_flash_v2_5&output_format=pcm_24000&auto_mode=true&inactivity_timeout=180'
const DEADLINE_MS = 5000

interface TtsLifecycle {
  onFinal?(): void
  onPlaybackStart?(text: string | null): void
}

/** One synthesis stream. Terminal events invalidate every late socket callback. */
export class TtsClient {
  private ws: WebSocket | null = null
  private gen = 0
  private outbox: string[] = []
  private openTimer: ReturnType<typeof setTimeout> | undefined
  private audioTimer: ReturnType<typeof setTimeout> | undefined
  private receivedAudio = false
  private cancelled = false
  private sentText = ''
  private alignedChars = 0
  private alignmentKnown = true

  constructor(
    private readonly onError: (message: string) => void,
    private readonly onSynthesized: (chars: number) => void = () => {},
    private readonly lifecycle: TtsLifecycle = {}
  ) {}

  start(token: string, voiceId: string, speed: number): void {
    const gen = ++this.gen
    const url = `${TTS_URL}/${encodeURIComponent(voiceId)}/stream-input?${STREAM_PARAMS}&single_use_token=${encodeURIComponent(token)}`
    const ws = new WebSocket(url)
    this.ws = ws
    this.openTimer = setTimeout(() => this.fail('Speech connection timed out'), DEADLINE_MS)
    ws.onopen = () => {
      if (gen !== this.gen) return
      clearTimeout(this.openTimer)
      ws.send(
        JSON.stringify({ text: ' ', voice_settings: { stability: 0.5, similarity_boost: 0.75, speed } })
      )
      const queued = this.outbox
      this.outbox = []
      for (const payload of queued) this.push(payload)
    }
    ws.onmessage = (event) => {
      if (gen !== this.gen) return
      let msg: Record<string, unknown>
      try {
        msg = JSON.parse(String(event.data)) as Record<string, unknown>
      } catch {
        return
      }
      const audio = msg.audio
      if (typeof audio === 'string' && audio !== '') {
        this.receivedAudio = true
        clearTimeout(this.audioTimer)
        const aligned = (msg.alignment as { chars?: unknown } | null | undefined)?.chars
        const count = Array.isArray(aligned) ? aligned.length : 0
        if (count === 0) this.alignmentKnown = false
        const caption =
          this.alignmentKnown && count > 0
            ? this.sentText.slice(this.alignedChars, this.alignedChars + count)
            : null
        this.alignedChars += count
        try {
          speechPlayer.enqueue(audio, () => {
            if (!this.cancelled) this.lifecycle.onPlaybackStart?.(caption)
          })
        } catch {
          this.fail('Speech audio could not be played')
          return
        }
      }
      const aligned = (msg.alignment as { chars?: unknown } | null | undefined)?.chars
      if (Array.isArray(aligned)) this.onSynthesized(aligned.length)
      const error = msg.message ?? msg.error
      if (audio === undefined && typeof error === 'string') {
        this.fail(error)
        return
      }
      if (msg.isFinal === true) {
        this.close()
        this.lifecycle.onFinal?.()
      }
    }
    ws.onerror = () => {
      if (gen === this.gen) this.fail('Speech synthesis connection failed')
    }
    ws.onclose = () => {
      if (gen === this.gen) this.fail('Speech synthesis connection closed unexpectedly')
    }
  }

  send(text: string): void {
    this.sentText += `${text} `
    this.push(JSON.stringify({ text: `${text} ` }))
  }
  flush(): void {
    this.push(JSON.stringify({ text: '' }))
  }

  private push(payload: string): void {
    if (this.ws !== null && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(payload)
      if (!this.receivedAudio && this.audioTimer === undefined && JSON.parse(payload).text !== '') {
        this.audioTimer = setTimeout(() => this.fail('Speech audio timed out'), DEADLINE_MS)
      }
    } else this.outbox.push(payload)
  }

  stop(): void {
    this.cancelled = true
    this.close()
    speechPlayer.stop()
  }

  private fail(message: string): void {
    this.close()
    this.onError(message)
  }

  private close(): void {
    this.gen += 1
    clearTimeout(this.openTimer)
    clearTimeout(this.audioTimer)
    this.outbox = []
    const ws = this.ws
    this.ws = null
    if (ws !== null && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING))
      ws.close()
  }
}
