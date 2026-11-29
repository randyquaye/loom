import { describe, expect, it } from 'vitest'
import { extractSpeech, flushSpeech, SPEECH_CURSOR_START, type SpeechCursor } from '../src/shared/speech'

function spoken(chunks: string[]): string {
  let cursor: SpeechCursor = SPEECH_CURSOR_START
  const speech: string[] = []
  for (const chunk of chunks) {
    const next = extractSpeech(chunk, cursor)
    speech.push(...next.speech)
    cursor = next.cursor
  }
  speech.push(...flushSpeech(cursor).speech)
  return speech.join(' ').replace(/\s+/g, ' ').trim()
}

describe('narration eligibility', () => {
  it('speaks prose sentences and holds an incomplete tail', () => {
    const first = extractSpeech('Fix the queue drain. It drops', SPEECH_CURSOR_START)
    expect(first.speech).toEqual(['Fix the queue drain.'])
    const second = extractSpeech(' forced messages.\n', first.cursor)
    expect(second.speech).toEqual(['It drops forced messages.'])
  })

  it('reassembles prose split mid-line across chunks', () => {
    const a = extractSpeech('Fix the queue', SPEECH_CURSOR_START)
    expect(a.speech).toEqual([])
    const b = extractSpeech(' drain.\n', a.cursor)
    expect(b.speech).toEqual(['Fix the queue drain.'])
  })

  it('speaks list text but skips fenced code and quotes', () => {
    const fed = extractSpeech(
      'Here is the fix:\n\n```ts\nexport const a = 1\n```\n\n- evidence one\n> quoted citation\nDone now.\n',
      SPEECH_CURSOR_START
    )
    expect(fed.speech.join(' ')).toMatch(/^Here is the fix: .*code.*transcript.* evidence one Done now\.$/)
    expect(fed.speech.join(' ')).not.toMatch(/export|const a|quoted citation/)
  })

  it('streams list text without speaking split markers or losing the final item', () => {
    const first = extractSpeech('1.', SPEECH_CURSOR_START)
    expect(first.speech).toEqual([])
    const second = extractSpeech(' Queue messages. ', first.cursor)
    expect(second.speech).toEqual(['Queue messages.'])
    const third = extractSpeech('Keep their order.\n  - Read', second.cursor)
    expect(third.speech).toEqual(['Keep their order.'])
    const fourth = extractSpeech(' nested bullets\n+ Final item', third.cursor)
    expect(fourth.speech).toEqual(['Read nested bullets'])
    expect(flushSpeech(fourth.cursor)).toEqual({
      speech: ['Final item'],
      cursor: SPEECH_CURSOR_START
    })
  })

  it('flushes the held tail at turn end and resets the cursor', () => {
    const fed = extractSpeech('Closing prose without punctuation', SPEECH_CURSOR_START)
    expect(fed.speech).toEqual([])
    const flushed = flushSpeech(fed.cursor)
    expect(flushed.speech).toEqual(['Closing prose without punctuation'])
    expect(flushed.cursor).toEqual(SPEECH_CURSOR_START)
  })

  it('an empty flush speaks nothing', () => {
    expect(flushSpeech(SPEECH_CURSOR_START).speech).toEqual([])
  })
})

describe('human-readable speech content', () => {
  const malformedReplies = [
    {
      text: 'Fixed: retries now stop when attempts <= 3.\n\nAll 48 tests pass and the build is green.\n',
      keeps: ['attempts <= 3.', 'All 48 tests pass and the build is green.']
    },
    { text: 'If a < b then swap. Done.\n', keeps: ['If a < b then swap.', 'Done.'] },
    {
      text: 'Use the ` key to toggle.\n\nI fixed the queue.\n\nAll tests pass.\n',
      keeps: ['key to toggle.', 'I fixed the queue.', 'All tests pass.']
    },
    {
      text: 'Index arr[0 is wrong.\n\nI fixed the queue. All tests pass.\n',
      keeps: ['arr[0 is wrong.', 'I fixed the queue.', 'All tests pass.']
    },
    {
      text: 'Wrap code in ``` fences. Then commit.\n\nThe final result is ready.\n',
      keeps: ['fences.', 'Then commit.', 'The final result is ready.']
    }
  ]

  it.each(malformedReplies)(
    'recovers malformed inline markup without losing results: $text',
    ({ text, keeps }) => {
      const expected = spoken([text])
      for (const phrase of keeps) expect(expected).toContain(phrase)
      const streamed = extractSpeech(text, SPEECH_CURSOR_START)
      for (const phrase of keeps) expect(streamed.speech.join(' ')).toContain(phrase)
      for (let split = 0; split <= text.length; split++)
        expect(spoken([text.slice(0, split), text.slice(split)]), `split ${split}`).toBe(expected)
      expect(spoken([...text])).toBe(expected)
      expect(spoken(text.match(/[\s\S]{1,6}/g) ?? [])).toBe(expected)
    }
  )

  it('keeps unfinished commands protected at a line boundary while later prose speaks once', () => {
    const text = 'Run `npm test. --secret=DO_NOT_READ\n\nThe queue fix is complete.\nAll 48 tests pass.\n'
    const expected = spoken([text])
    expect(expected).toContain('The queue fix is complete.')
    expect(expected.match(/All 48 tests pass\./g)).toHaveLength(1)
    expect(expected).not.toMatch(/npm|--secret|DO_NOT_READ|`/)
    for (let split = 0; split <= text.length; split++)
      expect(spoken([text.slice(0, split), text.slice(split)])).toBe(expected)
    expect(spoken([...text])).toBe(expected)
  })

  it('keeps array references and comparisons distinct from Markdown links and HTML tags', () => {
    const text = 'Compare arr[0] with arr[1]. If a < b, keep attempts <= 3.\nThe result is ready.\n'
    expect(spoken([text])).toBe(text.replace(/\n/g, ' ').trim())
    expect(spoken([...text])).toBe(spoken([text]))
    const compact = 'If a<b && c>d, continue.\nResult ready.\n'
    expect(spoken([compact])).toBe(compact.replace(/\n/g, ' ').trim())
    expect(spoken([...compact])).toBe(spoken([compact]))
  })

  it('does not expose a bare command name from an unfinished code span', () => {
    for (const name of ['npm', 'git']) {
      const text = `Run \`${name}\nThe result is ready.\n`
      const result = spoken([text])
      expect(result).toContain('The result is ready.')
      expect(result).not.toContain(name)
      expect(spoken([...text])).toBe(result)
    }
  })

  it('keeps meaningful inline identifiers and replaces command syntax with a grammatical reference', () => {
    expect(spoken(['The `retry` flag keeps the existing request alive.\n'])).toBe(
      'The retry flag keeps the existing request alive.'
    )
    const command = spoken(['Run `npm test -- --runInBand` after saving.\n'])
    expect(command).toContain('Run the command after saving.')
    expect(command).toMatch(/command.*transcript/)
    expect(command).not.toMatch(/npm|--|runInBand|Run See/)
  })

  it('retains distinct Markdown link labels and their comparison without destinations', () => {
    const result = spoken([
      'Compare [Fast path](https://example.test/fast?a=1) with [Slow path](https://example.test/slow#detail).\n'
    ])
    expect(result).toContain('Compare Fast path with Slow path.')
    expect(result).not.toMatch(/https|example\.test|a=1|#detail|\]\(/)
    expect(result).not.toContain('Compare the link with the link')
  })

  it('handles a bare URL and terminal punctuation without inventing attachments', () => {
    const result = spoken([
      'The supporting details are at https://example.test/path?q=encoded%20value. Continue with the checks.\n'
    ])
    expect(result).toContain('The supporting details are at')
    expect(result).toContain('transcript. Continue with the checks.')
    expect(result).not.toMatch(/https|example|encoded|%20|attached/)
  })

  it('keeps useful file/event/function names while dropping path directories and line numbers', () => {
    const result = spoken([
      'The `retry` flag is handled by `useSpeech` after `turn.done`. Check src/shared/speech.ts:145:2 and `src/shared/voice.ts`.\n'
    ])
    expect(result).toContain('The retry flag is handled by useSpeech after turn.done.')
    expect(result).toContain('speech.ts')
    expect(result).toContain('voice.ts')
    expect(result).not.toMatch(/src\/|145|:2|`/)
  })

  it('does not mistake short protocol names or fractions for repository paths', () => {
    const result = spoken(['Use `HTTP/2` for this endpoint; keep the `1/2` ratio.\n'])
    expect(result).toBe('Use HTTP/2 for this endpoint; keep the 1/2 ratio.')
    expect(spoken(['The explanation should `make sense` before we `go further`.\n'])).toBe(
      'The explanation should make sense before we go further.'
    )
  })

  it('retains basenames for parenthesized source references and long extensionless paths', () => {
    const result = spoken([
      'Check (src/shared/speech.ts:145). Configuration is under /Users/example/.config/loom/workspaces/voice-session before restarting.\n'
    ])
    expect(result).toContain('speech.ts')
    expect(result).toContain('voice-session before restarting.')
    expect(result).not.toMatch(/src\/shared|145|Users\/example|\.config\/loom/)
  })

  it('drops task-list and HTML formatting without joining separate words or reading markup', () => {
    const result = spoken([
      '- [x] **Keep** the current behavior.\n---\nNext<br>step is <strong>review</strong>.\n'
    ])
    expect(result).toBe('Keep the current behavior. Next step is review.')
  })

  it('protects URL syntax in parentheses and code-like Markdown labels', () => {
    const result = spoken([
      'Read the reference (https://example.test/a_(b)). The [retry flag](https://example.test/retry) matters; [`npm test --secret`](https://example.test/cmd) is detailed there.\n'
    ])
    expect(result).toContain('retry flag matters')
    expect(result).not.toMatch(/https|example\.test|npm|--secret|`/)
  })

  it('coalesces adjacent nonempty fenced-code references, including tilde and longer fences', () => {
    const result = spoken([
      'The queue keeps arrival order.\n````ts\nconst secret = "NEVER READ"\n```\n````\n\n~~~sh\nnpm install --secret\n~~~\nCheck the result next.\n```ts\nconst later = 2\n```\n'
    ])
    expect(result).toContain('The queue keeps arrival order.')
    expect(result).toContain('Check the result next.')
    expect(result.match(/transcript/g)).toHaveLength(1)
    expect(result).not.toMatch(/NEVER READ|const secret|npm|```|~~~/)
    expect(spoken(['```ts\n\n```\n'])).toBe('')
    expect(spoken(['`` ``\n'])).toBe('')
  })

  it('references real fenced content promptly without waiting for its closing fence', () => {
    const opening = extractSpeech('```ts\n', SPEECH_CURSOR_START)
    expect(opening.speech).toEqual([])
    const content = extractSpeech('const value = 1', opening.cursor)
    expect(content.speech.join(' ')).toMatch(/code.*transcript/)
    expect(content.speech.join(' ')).not.toContain('const')
    const closing = extractSpeech('\n```\n', content.cursor)
    expect(closing.speech).toEqual([])
  })

  it('references images, data payloads and technical tables without reading their syntax', () => {
    const result = spoken([
      'The chart supports the result.\n![timings](data:image/png;base64,NEVER_READ_PAYLOAD)\n\n| Stage | Value |\n| --- | ---: |\n| TTS | 300ms |\n| Tool | 900ms |\nThe table is evidence, not an estimate.\n'
    ])
    expect(result).toContain('The chart supports the result.')
    expect(result).toContain('The table is evidence, not an estimate.')
    expect(result).toMatch(/image.*transcript/)
    expect(result).toMatch(/table.*transcript/)
    expect(result).not.toMatch(/NEVER_READ|base64|300ms|900ms|\|/)
  })

  it('keeps prose while omitting long paths and presentation markers', () => {
    const result = spoken([
      '## Result\n**Keep** the existing behavior. Inspect src/renderer/audio/voiceSpeech.ts before changing it.\n'
    ])
    expect(result).toContain('Result')
    expect(result).toContain('Keep the existing behavior.')
    expect(result).toContain('before changing it.')
    expect(result).toContain('transcript')
    expect(result).toContain('voiceSpeech.ts')
    expect(result).not.toMatch(/##|\*\*|src\/renderer/)
  })

  it.each([
    'Use `npm test. -- --watch=false` after saving. Continue with the checks.\n',
    'Compare [Fast. Safe? path](https://example.test/a_(b)?q=x) with [Slow path](https://example.test/b). Continue.\n',
    'Read https://example.test/changes?version=1.2.3. Continue.\n',
    'The retry flag works.\n```ts\nconst output = "never read"\n```\nThen continue.\n',
    'Keep the explanation.\n![plot](data:image/png;base64,DO_NOT_READ)\nContinue.\n'
  ])('has equivalent exactly-once prose at every streaming split: %s', (reply) => {
    const finalOnly = spoken([reply])
    for (let split = 0; split <= reply.length; split++) {
      expect(spoken([reply.slice(0, split), reply.slice(split)]), `split ${split}`).toBe(finalOnly)
    }
    expect(spoken([...reply])).toBe(finalOnly)
    expect(finalOnly).not.toMatch(
      /https|example\.test|npm|watch=false|const output|never read|DO_NOT_READ|base64/
    )
    expect(finalOnly.match(/Continue|continue/)).toHaveLength(1)
  })

  it('withholds unfinished inline syntax and does not leak it during final flush', () => {
    for (const fragment of [
      'Use `npm test. --secret ',
      'Read [Fast. Safe? path',
      'Read https://example.test/'
    ]) {
      const partial = extractSpeech(fragment, SPEECH_CURSOR_START)
      expect(partial.speech).toEqual([])
      const final = flushSpeech(partial.cursor)
      expect(final.speech.join(' ')).not.toMatch(/npm|--secret|https|example\.test|\[Fast/)
      expect(final.cursor).toEqual(SPEECH_CURSOR_START)
    }
  })
})
