import { useEffect, useRef, useSyncExternalStore } from 'react'
import { narrateVoiceWork } from '../../shared/voice'
import { useSessions } from '../state/sessions'
import { useUi } from '../state/ui'
import { useDefaults } from '../state/defaults'
import { speechPlayer } from './playback'
import { VoiceSpeech, voiceCommand, type SpeechStatus } from './voiceSpeech'

export type { SpeechStatus } from './voiceSpeech'
let controller: VoiceSpeech | null = null
let status: SpeechStatus = { speaking: false, fallback: null, phase: 'idle', text: null, error: null }
const listeners = new Set<() => void>()
function publish(next: SpeechStatus): void {
  if (Object.keys(next).every((key) => next[key as keyof SpeechStatus] === status[key as keyof SpeechStatus]))
    return
  status = next
  for (const listener of listeners) listener()
}
export function subscribeSpeech(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}
export function getSpeechStatus(): SpeechStatus {
  return status
}
export function useSpeechStatus(): SpeechStatus {
  return useSyncExternalStore(subscribeSpeech, getSpeechStatus)
}
export function stopSpeech(): void {
  controller?.stop()
}
/** Only complete spoken commands reach this boundary. Execution remains the composer's responsibility. */
export function handleVoiceCommand(text: string): boolean {
  if (!voiceCommand(text)) return false
  controller?.command(text)
  return true
}

/** A committed request gets local receipt feedback even while its worker turn is queued. */
export function receiveVoiceInput(text: string): void {
  if (text.trim() === '') return
  controller?.markInput(text)
  if (status.speaking || (status.fallback && status.phase === 'preparing')) return
  // Receipt is best effort; autoplay/device failure must never prevent submitting the request.
  try {
    speechPlayer.receipt()
  } catch {
    /* The visible queue still acknowledges receipt. */
  }
}

const isVisible = () => document.visibilityState === 'visible'

/** One owner for foreground narration and worker prose; enabling never replays history. */
export function useSpeech(sessionId: string): void {
  const voiceEnabled = useUi((s) => s.voiceEnabled)
  const enabled = voiceEnabled
  const events = useSessions((s) => s.eventsBySession[sessionId])
  const seen = useRef(0)
  const owned = useRef<VoiceSpeech | null>(null)
  useEffect(() => {
    seen.current = useSessions.getState().eventsBySession[sessionId]?.length ?? 0
    if (!enabled) {
      publish({ ...status, speaking: false, phase: 'idle', text: null, error: null })
      return
    }
    const voice = new VoiceSpeech(
      () => window.loom.elevenlabs.ttsToken(),
      () => useDefaults.getState(),
      publish,
      () => narrateVoiceWork(useSessions.getState().eventsBySession[sessionId] ?? []),
      isVisible
    )
    controller?.dispose()
    controller = voice
    owned.current = voice
    return () => {
      voice.dispose()
      if (controller === voice) controller = null
      owned.current = null
    }
  }, [sessionId, enabled])
  useEffect(() => {
    if (!enabled || !events || !owned.current) return
    // A restored event array is observation history, never an instruction to replay it.
    if (events.length < seen.current) {
      seen.current = events.length
      return
    }
    const batch = events.slice(seen.current)
    seen.current = events.length
    owned.current.receive(batch)
  }, [events, enabled, sessionId])
}
