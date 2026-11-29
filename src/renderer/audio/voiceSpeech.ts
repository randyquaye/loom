import type { AgentEvent } from '../../shared/events'
import type { SingleUseTokenResult } from '../../shared/ipc-contract'
import { extractSpeech, flushSpeech, SPEECH_CURSOR_START, type SpeechCursor } from '../../shared/speech'
import { speechPlayer } from './playback'
import { TtsClient } from './tts'
import { VoiceInputs } from './voiceInput'

export interface SpeechStatus {
  speaking: boolean
  fallback: string | null
  phase: 'idle' | 'preparing' | 'speaking' | 'stopped' | 'error'
  text: string | null
  error: string | null
}
interface Job {
  turnId: string
  kind: 'worker' | 'routine' | 'status' | 'question'
  warning: boolean
  caption: string | null
  expiry?: ReturnType<typeof setTimeout>
  sentences: string[]
  sent: number
  sealed: boolean
  started: boolean
  final: boolean
  client: TtsClient | null
  utterance: SpeechSynthesisUtterance | null
  failed: boolean
  idleTimer?: ReturnType<typeof setTimeout>
  fallbackTimer?: ReturnType<typeof setTimeout>
}
interface Turn {
  spoken: number
  excerpted: boolean
  muted: boolean
  overflowed: boolean
  cursor: SpeechCursor
  streamed: string
  responded: boolean
  lastUpdate: string
  updates: number
  ack?: ReturnType<typeof setTimeout>
  quiet?: ReturnType<typeof setTimeout>
}

/** Foreground output ownership only. Never sends, steers, or cancels worker execution. */
export class VoiceSpeech {
  private jobs: Job[] = []
  private active: Job | null = null
  private turns = new Map<string, Turn>()
  private humanPending = false
  private readonly inputs = new VoiceInputs()
  private unavailable: string | null = null
  private lastSetupError: string | null = null
  private nextStatus = 0
  private readonly questions = new Set<string>()
  private disposed = false
  private error: string | null = null
  private fallback: string | null = null
  private unsubscribe: () => void

  constructor(
    private readonly token: () => Promise<SingleUseTokenResult>,
    private readonly settings: () => { voiceId: string; speechSpeed: number },
    private readonly publish: (status: SpeechStatus) => void,
    private readonly describe: () => string,
    private readonly canNarrate: () => boolean = () => true
  ) {
    this.unsubscribe = speechPlayer.subscribe(() => this.drain())
    this.emit('idle')
  }

  receive(batch: readonly AgentEvent[]): void {
    if (this.disposed) return
    for (const event of batch) {
      if (event.type === 'user.text')
        this.humanPending =
          !event.peer && !event.delegation && this.inputs.consume(event.text, performance.now())
      if (event.type === 'turn.started') {
        if (this.turns.has(event.turnId)) continue
        const turn: Turn = {
          spoken: 0,
          excerpted: false,
          muted: false,
          overflowed: false,
          cursor: SPEECH_CURSOR_START,
          streamed: '',
          responded: false,
          lastUpdate: '',
          updates: 0
        }
        this.turns.set(event.turnId, turn)
        if (this.humanPending) {
          this.humanPending = false
          // Only a human foreground turn earns one speculative connection.
          if (this.canNarrate()) this.job(event.turnId)
          turn.ack = setTimeout(() => {
            if (!turn.responded) this.routine(event.turnId, 'Your request is running.')
          }, 600)
          this.armQuiet(event.turnId, turn)
        }
      } else if (event.type === 'text.delta' || event.type === 'text.done') {
        this.dropRoutine(event.turnId)
        const turn = this.turns.get(event.turnId) ?? this.restoreTurn(event.turnId)
        turn.responded = true
        clearTimeout(turn.ack)
        const text =
          event.type === 'text.delta'
            ? event.text
            : turn.streamed === ''
              ? event.text
              : event.text.startsWith(turn.streamed)
                ? event.text.slice(turn.streamed.length)
                : ''
        if (event.type === 'text.delta') turn.streamed += event.text
        const part = extractSpeech(text, turn.cursor)
        turn.cursor = part.cursor
        if (!turn.muted) this.deliver(event.turnId, turn, part.speech)
        if (event.type === 'text.done') {
          const tail = flushSpeech(turn.cursor)
          if (!turn.muted) this.deliver(event.turnId, turn, tail.speech)
          turn.cursor = tail.cursor
          turn.streamed = ''
          turn.muted = false
          turn.spoken = 0
          turn.excerpted = false
          this.seal(event.turnId)
        }
      } else if (event.type === 'question.requested' && event.blocking) {
        if (!this.questions.has(event.requestId)) {
          this.questions.add(event.requestId)
          const text =
            event.purpose === 'approval'
              ? 'Approval needed. Please check the question on screen.'
              : 'Your answer is needed. Please check the question on screen.'
          const current = this.active
          this.priority(`question:${event.requestId}`, text, 'question')
          // A blocking worker cannot finish its message until answered. Drain eligible prose now.
          if (current === this.active && current?.kind === 'worker' && !current.sealed)
            this.seal(current.turnId)
        }
      } else if (event.type === 'question.answered' || event.type === 'question.resolved') {
        this.discard((job) => job.turnId === `question:${event.requestId}` && !job.started)
      } else if (event.type === 'turn.done') {
        this.humanPending = false
        this.dropRoutine(event.turnId)
        const turn = this.turns.get(event.turnId)
        if (turn) {
          clearTimeout(turn.ack)
          clearTimeout(turn.quiet)
          if (!turn.muted) this.deliver(event.turnId, turn, flushSpeech(turn.cursor).speech)
          this.turns.delete(event.turnId)
        }
        this.seal(event.turnId)
      }
    }
    this.pump()
  }

  markInput(text: string): void {
    this.inputs.record(text, performance.now())
  }

  command(text: string): boolean {
    if (this.disposed) return false
    const command = voiceCommand(text)
    if (command === 'stop speaking') {
      this.stop()
      return true
    }
    if (command === 'status') {
      this.priority(`status:${++this.nextStatus}`, this.describe().slice(0, 240), 'status')
      return true
    }
    return false
  }

  stop(): void {
    const active = this.active
    this.active = null
    for (const job of this.jobs) {
      clearTimeout(job.expiry)
      clearTimeout(job.fallbackTimer)
    }
    this.jobs = []
    clearTimeout(active?.expiry)
    clearTimeout(active?.idleTimer)
    active?.client?.stop()
    window.speechSynthesis.cancel()
    speechPlayer.stop()
    for (const turn of this.turns.values()) {
      clearTimeout(turn.ack)
      clearTimeout(turn.quiet)
      turn.muted = turn.streamed !== '' || turn.cursor.held !== '' || turn.cursor.inFence
      // Preserve parsing state; only a later whole message may resume output.
    }
    this.error = null
    this.publish({ speaking: false, fallback: this.fallback, phase: 'stopped', text: null, error: null })
  }

  dispose(): void {
    this.disposed = true
    this.stop()
    this.turns.clear()
    this.unsubscribe()
  }

  private restoreTurn(id: string): Turn {
    const turn: Turn = {
      spoken: 0,
      excerpted: false,
      muted: false,
      overflowed: false,
      cursor: SPEECH_CURSOR_START,
      streamed: '',
      responded: true,
      lastUpdate: '',
      updates: 0
    }
    this.turns.set(id, turn)
    return turn
  }

  private armQuiet(id: string, turn: Turn): void {
    const delays = [15000, 15000, 30000]
    turn.quiet = setTimeout(() => {
      const text = this.describe().slice(0, 80)
      if (text !== turn.lastUpdate && this.routine(id, text)) turn.lastUpdate = text
      turn.updates += 1
      if (turn.updates < delays.length) this.armQuiet(id, turn)
    }, delays[turn.updates])
  }

  private routine(id: string, text: string): boolean {
    if (
      this.disposed ||
      !this.canNarrate() ||
      this.turns.get(id)?.overflowed ||
      speechPlayer.speaking ||
      this.jobs.some((j) => j.sentences.length > 0)
    )
      return false
    const job = this.job(id)
    job.kind = 'routine'
    job.expiry = setTimeout(() => this.dropRoutine(id), 5000)
    this.add(id, [text])
    this.seal(id)
    return true
  }

  private dropRoutine(id: string): void {
    this.discard((job) => job.turnId === id && job.kind === 'routine' && !job.started)
  }

  private discard(matches: (job: Job) => boolean, advance = true): void {
    const stale = this.jobs.filter(matches)
    if (stale.length === 0) return
    this.jobs = this.jobs.filter((job) => !stale.includes(job))
    for (const job of stale) {
      clearTimeout(job.expiry)
      clearTimeout(job.idleTimer)
      clearTimeout(job.fallbackTimer)
      if (job === this.active) {
        this.active = null
        if (job.utterance) window.speechSynthesis.cancel()
        job.client?.stop()
      }
    }
    if (advance) {
      this.emit(this.active ? 'preparing' : 'idle')
      this.pump()
    }
  }

  private priority(id: string, text: string, kind: 'status' | 'question'): void {
    this.discard(
      (job) =>
        !job.started &&
        (job.kind === 'routine' ||
          job.sentences.length === 0 ||
          (kind === 'status' && job.kind === 'status')),
      false
    )
    const job = this.job(id)
    job.kind = kind
    this.jobs = this.jobs.filter((item) => item !== job)
    this.jobs.splice(this.active ? 1 : 0, 0, job)
    this.add(id, [text])
    this.seal(id)
  }

  /** Delivery excerpt only: no paraphrasing, result selection, or parser policy. */
  private deliver(id: string, turn: Turn, sentences: string[]): void {
    if (turn.excerpted || turn.overflowed) return
    const selected: string[] = []
    for (const sentence of sentences) {
      const size = sentence.length + (turn.spoken > 0 ? 1 : 0)
      if (turn.spoken + size > 600) {
        selected.push('The rest is in the transcript.')
        turn.excerpted = true
        break
      }
      turn.spoken += size
      selected.push(sentence)
    }
    this.add(id, selected)
  }

  private job(turnId: string): Job {
    let job = this.jobs.findLast((j) => j.turnId === turnId && !j.sealed && !j.failed)
    if (!job) {
      job = {
        turnId,
        kind: 'worker',
        warning: false,
        caption: null,
        sentences: [],
        sent: 0,
        sealed: false,
        started: false,
        final: false,
        client: null,
        utterance: null,
        failed: false
      }
      this.jobs.push(job)
    }
    return job
  }

  private add(id: string, sentences: string[]): void {
    if (sentences.length === 0 || this.turns.get(id)?.overflowed) return
    const size = this.jobs.reduce(
      (n, j) => n + (j.kind === 'status' || j.kind === 'question' ? 0 : j.sentences.join(' ').length),
      0
    )
    const priority = this.jobs.some(
      (job) => job.turnId === id && (job.kind === 'status' || job.kind === 'question')
    )
    if (!priority && size + sentences.join(' ').length > 12000) {
      const turn = this.turns.get(id) ?? this.restoreTurn(id)
      turn.overflowed = true
      for (const job of this.jobs) if (job.turnId === id) job.warning = true
      this.error = 'Voice output is too far behind. Read the remaining reply in the transcript.'
      this.emit('error')
      return
    }
    const job = this.job(id)
    clearTimeout(job.idleTimer)
    job.sentences.push(...sentences)
    this.pump()
    if (job === this.active && !job.started) this.emit('preparing')
    this.send(job)
  }

  private seal(id: string): void {
    for (const job of this.jobs.filter((j) => j.turnId === id && !j.sealed)) {
      job.sealed = true
      if (job.client) job.client.flush()
      if (job === this.active && job.sentences.length === 0) {
        job.client?.stop()
        job.final = true
        this.drain()
      }
    }
  }

  private pump(): void {
    if (this.disposed || this.active || this.jobs.length === 0) return
    const job = this.jobs[0]!
    if (job.sealed && job.sentences.length === 0) {
      this.jobs.shift()
      this.pump()
      return
    }
    this.active = job
    this.emit(job.sentences.length > 0 ? 'preparing' : 'idle')
    if (job.sentences.length === 0) {
      job.idleTimer = setTimeout(() => {
        if (this.active !== job || job.sentences.length > 0) return
        // Invalidate a still-pending token as well as an already-open idle socket.
        this.active = null
        this.jobs.shift()
        job.client?.stop()
        this.emit('idle')
        this.pump()
      }, 20000)
    }
    const unavailable = this.unavailable ?? (job.kind === 'routine' ? this.lastSetupError : null)
    if (unavailable) {
      this.fail(job, unavailable)
      return
    }
    void this.token()
      .then((token) => {
        if (this.active !== job || this.disposed) return
        if (token.kind !== 'ok') {
          const reason = token.kind === 'needs-key' ? 'No ElevenLabs API key' : token.message
          if (
            token.kind === 'needs-key' ||
            /\b(?:401|403)\b|unauthori[sz]ed|invalid.*(?:key|credential)/i.test(reason)
          )
            this.unavailable = reason
          this.fail(job, reason)
          return
        }
        this.lastSetupError = null
        const client = new TtsClient((message) => this.fail(job, message), undefined, {
          onFinal: () => {
            if (this.active === job) {
              job.final = true
              job.client = null
              this.drain()
            }
          },
          onPlaybackStart: (caption) => {
            if (this.active === job) {
              if (!job.started && !job.warning) this.error = null
              job.started = true
              clearTimeout(job.expiry)
              job.caption = typeof caption === 'string' ? (job.caption ?? '') + caption : null
              this.emit('speaking')
            }
          }
        })
        job.client = client
        const settings = this.settings()
        client.start(token.token, settings.voiceId, settings.speechSpeed)
        this.fallback = null
        this.send(job)
        if (job.sealed) client.flush()
      })
      .catch(() => {
        if (this.active === job) {
          this.fail(job, 'Speech setup failed')
        }
      })
  }

  private send(job: Job): void {
    if (job !== this.active || !job.client || job.failed) return
    while (job.sent < job.sentences.length) job.client.send(job.sentences[job.sent++]!)
  }

  private fail(job: Job, reason: string): void {
    if (this.active !== job || job.failed || this.disposed) return
    job.failed = true
    if (!job.started) this.lastSetupError = reason
    clearTimeout(job.idleTimer)
    job.client?.stop()
    job.client = null
    const text = job.sentences.join(' ')
    if (text === '') {
      job.final = true
      this.drain()
      return
    }
    if (!job.started && text !== '') {
      this.fallback = reason
      const utterance = new SpeechSynthesisUtterance(text)
      job.utterance = utterance
      utterance.onstart = () => {
        if (this.active === job) {
          clearTimeout(job.fallbackTimer)
          if (!job.warning) this.error = null
          job.started = true
          job.caption = text
          this.emit('speaking')
        }
      }
      utterance.onend = () => {
        if (this.active === job) {
          clearTimeout(job.fallbackTimer)
          job.utterance = null
          job.final = true
          this.drain()
        }
      }
      const failed = () => {
        if (this.active !== job || job.utterance !== utterance) return
        clearTimeout(job.fallbackTimer)
        job.utterance = null
        job.final = true
        this.error = 'Speech could not be played. Read the transcript.'
        window.speechSynthesis.cancel()
        this.drain()
      }
      utterance.onerror = failed
      job.fallbackTimer = setTimeout(failed, 5000)
      try {
        window.speechSynthesis.speak(utterance)
      } catch {
        failed()
      }
    } else {
      this.error = `${reason}. Read the reply in the transcript.`
      job.final = true
      this.drain()
      this.emit('error')
    }
  }

  private drain(): void {
    const job = this.active
    if (job && !job.final)
      this.emit(speechPlayer.speaking ? 'speaking' : job.sentences.length ? 'preparing' : 'idle')
    if (job?.final && !speechPlayer.speaking && !job.utterance) {
      clearTimeout(job.idleTimer)
      clearTimeout(job.expiry)
      clearTimeout(job.fallbackTimer)
      this.jobs.shift()
      this.active = null
      this.emit(this.error ? 'error' : 'idle')
      this.pump()
    }
  }

  private emit(phase: SpeechStatus['phase']): void {
    const job = this.active
    const speaking = speechPlayer.speaking || !!(job?.utterance && job.started)
    this.publish({
      phase,
      speaking,
      fallback: this.fallback,
      text: job?.started ? job.caption : null,
      error: this.error
    })
  }
}

/** Recognized commands must never fall through to worker dispatch, even while muted. */
export function voiceCommand(text: string): 'stop speaking' | 'status' | null {
  const value = text
    .trim()
    .toLowerCase()
    .replace(/[’]/g, "'")
    .replace(/[.!?]+$/, '')
  if (value === 'stop speaking') return value
  return ["what's happening", 'what are you doing', 'status update'].includes(value) ? 'status' : null
}
