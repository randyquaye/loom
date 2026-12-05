import { describe, expect, it } from 'vitest'
import { toEntries } from './evidence'

describe('toEntries', () => {
  // The PR guide steps through these entries, so turn coalescing decides what "next event" means.
  it('lets final text supersede streamed deltas and joins delta-only turns into one entry', () => {
    const entries = toEntries([
      { seq: 1, event: { type: 'text.delta', turnId: 'a', text: 'dra' } },
      { seq: 2, event: { type: 'text.done', turnId: 'a', text: 'final' } },
      { seq: 3, event: { type: 'text.delta', turnId: 'b', text: 'par' } },
      { seq: 4, event: { type: 'text.delta', turnId: 'b', text: 'tial' } },
      { seq: 5, event: { type: 'turn.done', turnId: 'b', stopReason: 'end', at: 1 } }
    ])
    expect(entries.map((e) => [e.kind, e.body, e.ref])).toEqual([
      ['assistant', 'final', 'seq 2 · turn a'],
      ['partial', 'partial', 'seq 3 · turn b']
    ])
  })
})
