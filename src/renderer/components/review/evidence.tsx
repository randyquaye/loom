import type { ReviewEvidence } from '../../../shared/review'

export type Entry = {
  key: string
  ref: string
  kind: string
  title: string
  body: string
  long?: boolean
  turnId?: string
}

/** Final text supersedes streamed deltas per turn; delta-only turns keep their joined text. */
export function toEntries(events: ReviewEvidence[]): Entry[] {
  const done = new Set(events.flatMap(({ event }) => (event.type === 'text.done' ? [event.turnId] : [])))
  const entries: Entry[] = []
  for (const { seq, event } of events) {
    const ref = (turn?: string, call?: string) =>
      [`seq ${seq}`, turn && `turn ${turn}`, call && `call ${call}`].filter(Boolean).join(' · ')
    switch (event.type) {
      case 'user.text':
      case 'user.steer':
        entries.push({
          key: `${seq}`,
          ref: ref(event.turnId),
          kind: 'user',
          title: event.type === 'user.steer' ? 'User steer' : 'User prompt',
          body: event.text
        })
        break
      case 'text.done':
        entries.push({
          key: `${seq}`,
          ref: ref(event.turnId),
          kind: 'assistant',
          title: 'Assistant response',
          body: event.text
        })
        break
      case 'text.delta': {
        if (done.has(event.turnId)) break
        const last = entries[entries.length - 1]
        if (last?.kind === 'partial' && last.turnId === event.turnId) last.body += event.text
        else
          entries.push({
            key: `${seq}`,
            turnId: event.turnId,
            ref: ref(event.turnId),
            kind: 'partial',
            title: 'Assistant response (streamed, no final text recorded)',
            body: event.text
          })
        break
      }
      case 'tool.call':
        entries.push({
          key: `${seq}`,
          ref: ref(event.turnId, event.callId),
          kind: 'tool',
          title: `Tool call: ${event.name}`,
          body: JSON.stringify(event.args, null, 2) ?? '',
          long: true
        })
        break
      case 'tool.result':
        entries.push({
          key: `${seq}`,
          ref: ref(event.turnId, event.callId),
          kind: event.ok ? 'tool' : 'failure',
          title: event.ok ? 'Tool result: reported success' : 'Tool result: reported failure',
          body: event.output,
          long: true
        })
        break
      case 'error':
        entries.push({
          key: `${seq}`,
          ref: ref(event.turnId),
          kind: 'failure',
          title: `Error: ${event.code}`,
          body: event.message
        })
        break
      case 'turn.done':
        if (event.stopReason !== 'end')
          entries.push({
            key: `${seq}`,
            ref: ref(event.turnId),
            kind: 'failure',
            title: `Turn ended: ${event.stopReason}`,
            body: ''
          })
        break
    }
  }
  return entries
}

/** One evidence record: title, source refs, and its recorded text. */
export function EvidenceEntry({ entry }: { entry: Entry }) {
  return (
    <>
      <div className="review-entry-head">
        <span>{entry.title}</span>
        <span className="review-ref" title={entry.ref}>
          {entry.ref}
        </span>
      </div>
      {entry.body !== '' &&
        (entry.long ? (
          <details>
            <summary>Show {entry.kind === 'tool' || entry.kind === 'failure' ? 'record' : 'text'}</summary>
            <pre className="review-pre">{entry.body}</pre>
          </details>
        ) : (
          <pre className="review-pre review-prose">{entry.body}</pre>
        ))}
    </>
  )
}
