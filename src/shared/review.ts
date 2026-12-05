import type { AgentEvent } from './events'

/** Immutable Git objects retained independently of ordinary undo checkpoints. */
export interface ReviewSnapshot {
  commit: string
  tree: string
}

/** An explicitly started interval associates session context, never exclusive authorship. */
export interface ReviewCapture {
  id: string
  workspaceId: string
  sessionId: string
  startedAt: number
  endedAt: number | null
  status: 'recording' | 'complete' | 'interrupted' | 'failed'
  base: ReviewSnapshot | null
  target: ReviewSnapshot | null
  startSeq: number
  endSeq: number | null
  error: string | null
}

export interface ReviewEvidence {
  seq: number
  event: AgentEvent
}

export interface ReviewDetail {
  capture: ReviewCapture
  diff: string | null
  events: ReviewEvidence[]
  unavailable: string | null
}
