import { useEffect, useId, useMemo } from 'react'
import { ThinkingOrb, type OrbState } from 'thinking-orbs'
import type { AgentEvent } from '../../../shared/events'
import { deriveVoiceWork, narrateVoiceWork } from '../../../shared/voice'
import { stopSpeech, useSpeechStatus, type SpeechStatus } from '../../audio/speechController'
import type { Talk } from '../../audio/talk'
import { useSessions } from '../../state/sessions'
import { useUi } from '../../state/ui'
import { useToasts } from '../ui/Toast'
import './voice-stage.css'

const NO_EVENTS: AgentEvent[] = []

function audioLine(speech: SpeechStatus): string {
  switch (speech.phase) {
    case 'preparing':
      return 'Preparing voice…'
    case 'speaking':
      return 'Speaking'
    case 'stopped':
      return 'Speech stopped'
    case 'error':
      return 'Voice unavailable — read the transcript'
    case 'idle':
      return 'Voice ready'
  }
}

function microphoneLine(talk: Talk, speaking: boolean): string {
  if (talk.handsFree && speaking && !talk.interruptible) return 'Microphone paused during speech'
  if (talk.phase === 'finalizing') return 'Finalizing your words…'
  if (talk.phase === 'capturing') return 'Listening'
  if (talk.handsFree) return 'Listening hands-free'
  return 'Hold Space or the mic to talk'
}

/** The orb carries visual status; the ordinary chat remains the only transcript. */
export function VoiceStage({
  sessionId,
  talk,
  disabled = false
}: {
  sessionId: string
  talk: Talk
  disabled?: boolean
}) {
  const events = useSessions((s) => s.eventsBySession[sessionId]) ?? NO_EVENTS
  const voiceEnabled = useUi((s) => s.voiceEnabled)
  const speech = useSpeechStatus()
  const work = useMemo(() => deriveVoiceWork(events), [events])
  const workLabel = useMemo(() => narrateVoiceWork(events), [events])
  const push = useToasts((s) => s.push)
  const error = talk.stt.error ?? speech.error
  useEffect(() => {
    if (error !== null) push(error, 'err')
  }, [error, push])
  const output = voiceEnabled ? audioLine(speech) : 'Voice replies off'
  const input = microphoneLine(talk, speech.speaking)
  const descriptionId = useId()
  const description = [error, output, workLabel, input].filter(Boolean).join('. ')
  const outputPending = speech.phase === 'preparing' || speech.phase === 'speaking'
  const capturing = !talk.handsFree && talk.phase === 'capturing'
  const microphonePaused = talk.handsFree && speech.speaking && !talk.interruptible
  const acceptedCapture = talk.phase === 'capturing' && !microphonePaused && !disabled
  const orbError = error !== null || work.kind === 'error'
  const waiting = work.pendingQuestions.some((question) => question.blocking)
  // Motion consumes the existing facts without keeping separate task state.
  let orbState: OrbState = 'breathing'
  let orbPaused = true
  if (acceptedCapture) {
    orbState = 'listening'
    orbPaused = false
  } else if (orbError || waiting) {
    orbState = 'shaping'
  } else {
    if (speech.speaking) orbState = 'composing'
    else if (speech.phase === 'preparing' || talk.phase === 'finalizing') orbState = 'connecting'
    else if (work.toolCount > 0 || work.childCount > 0) orbState = 'working'
    else if (work.kind === 'thinking') orbState = 'solving'
    orbPaused = orbState === 'breathing'
  }
  return (
    <section
      className="voice-stage"
      aria-label="Voice conversation"
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || event.defaultPrevented) return
        event.preventDefault()
        if (talk.phase === 'capturing' || talk.phase === 'finalizing') talk.cancel()
        else stopSpeech()
      }}
    >
      <button
        type="button"
        className="voice-orb"
        disabled={disabled || (talk.handsFree && !outputPending)}
        aria-label={talk.handsFree ? 'Interrupt voice reply' : capturing ? 'Finish talking' : 'Start talking'}
        aria-describedby={descriptionId}
        title={description}
        onPointerDown={(event) => {
          if (event.button !== 0) return
          event.currentTarget.setPointerCapture(event.pointerId)
          void talk.press()
        }}
        onPointerUp={(event) => {
          if (!event.currentTarget.hasPointerCapture(event.pointerId)) return
          event.currentTarget.releasePointerCapture(event.pointerId)
          void talk.release()
        }}
        onPointerCancel={talk.cancel}
        onClick={(event) => {
          if (event.detail !== 0) return
          if (capturing) void talk.release()
          else void talk.press()
        }}
      >
        <ThinkingOrb
          state={orbState}
          size={64}
          theme="dark"
          paused={disabled || orbPaused}
          aria-hidden="true"
          className="voice-orb-canvas"
          {...(orbState === 'shaping' ? { opts: { shape: orbError ? 1 : 2 } } : {})}
        />
      </button>
      <span id={descriptionId} className="voice-status-description" role="status" aria-atomic="true">
        {description}
      </span>
      {!talk.handsFree && (talk.phase === 'capturing' || talk.phase === 'finalizing') && (
        <button type="button" className="btn btn-ghost" onClick={talk.cancel}>
          Cancel recording
        </button>
      )}
    </section>
  )
}
