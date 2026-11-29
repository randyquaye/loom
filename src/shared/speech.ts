/** A single spoken projection of worker Markdown; the original transcript is untouched. */
type Artifact = 'code' | 'link' | 'table' | 'image'
export interface SpeechCursor {
  inFence: boolean
  /** All unspoken prose/raw syntax stays here until its boundary is safe. */
  held: string
  /** Optional metadata keeps existing cursor consumers compatible. Reset on flush. */
  fence?: string
  references?: readonly Artifact[]
  lineStart?: boolean
}

export const SPEECH_CURSOR_START: SpeechCursor = Object.freeze({ inFence: false, held: '' })
const COMMAND =
  /^(?:(?:npm|pnpm|yarn|git|node|python\d?|pip\d?|bash|sh|curl|wget|sudo|docker|cargo|npx)(?:\s|$)|go\s+(?:test|run|build|fmt|vet|get|mod)\b|make\s+(?:all|build|test|check|lint|clean|install)\b)/i
const URL = /^(?:https?:\/\/|www\.|ftp:\/\/|file:\/\/|data:)/i
const CUES: Record<Artifact, string> = {
  code: 'The code is in the transcript.',
  link: 'Links are in the transcript.',
  table: 'The table is in the transcript.',
  image: 'The image is in the transcript.'
}
interface Token {
  end: number
  text: string
  kind?: Artifact
  cue?: string
  /** Replacement nouns do not need repeating when they are the whole unit. */
  referenceOnly?: boolean
}

function plain(text: string): string {
  return text
    .replace(
      /\*\*([^*]+)\*\*|__([^_]+)__/g,
      (_match, stars: string | undefined, underscores: string | undefined) => stars ?? underscores ?? ''
    )
    .replace(/(?<!\w)[*_]|[*_](?!\w)/g, '')
    .replace(/\\([\\`*_[\]<>])/g, '$1')
    .replace(/\s+/g, ' ')
    .trim()
}

/** Link labels use the same projection as prose, rather than bypassing code/URL handling. */
function labelText(label: string): string {
  let text = ''
  for (let i = 0; i < label.length;) {
    if (/\s/.test(label[i]!)) {
      text += ' '
      i++
      continue
    }
    const next = token(label, i, true)!
    text += next.text
    i = next.end
  }
  return text.trim()
}

function basename(text: string): string {
  return (
    text
      .replace(/:\d+(?::\d+)?$/, '')
      .split(/[\\/]/)
      .at(-1) ?? text
  )
}

function pathName(text: string): string | null {
  if (!/[\\/]/.test(text)) return null
  const rooted = /^(?:~?[\\/]|\.{1,2}[\\/]|[a-z]:[\\/])/i.test(text)
  const file = /\.[a-z\d]{1,10}(?::\d+(?::\d+)?)?$/i.test(text)
  const longPath = text.length > 40 && text.split(/[\\/]/).length > 2
  return rooted || file || longPath ? basename(text) : null
}

/** Balanced Markdown destinations/labels, including parentheses inside URL paths. */
function closing(raw: string, start: number, left: string, right: string, limit: number): number {
  let depth = 0
  for (let i = start; i < limit; i++) {
    if (raw[i] === '\\') {
      i++
      continue
    }
    if (raw[i] === left) depth++
    else if (raw[i] === right && --depth === 0) return i
  }
  return -1
}

function inlineCode(content: string): Pick<Token, 'text' | 'kind' | 'cue' | 'referenceOnly'> {
  const value = content.trim().replace(/\s+/g, ' ')
  if (value === '') return { text: '' }
  if (/^[\p{L}\p{N}_./-]{1,40}$/u.test(value) && !value.startsWith('--'))
    return { text: pathName(value) ?? value }
  if (
    value.length <= 50 &&
    /^[\p{L}\p{N} '\u2019-]+$/u.test(value) &&
    !COMMAND.test(value) &&
    !value.includes('--')
  )
    return { text: value }
  const command = COMMAND.test(value) || /(?:^|\s)--[\w-]+/.test(value)
  return {
    text: command ? 'the command' : 'that code',
    kind: 'code',
    referenceOnly: true,
    cue: command ? 'The command is in the transcript.' : CUES.code
  }
}

/** Read one protected span/word. null means the stream may still change its meaning. */
function token(raw: string, start: number, final: boolean): Token | null {
  // Inline syntax cannot capture later lines. A malformed opener is recoverable once
  // this line ends, while potentially unfinished command text remains protected.
  const newline = raw.indexOf('\n', start)
  const limit = newline === -1 ? raw.length : newline
  const complete = newline !== -1 || final
  const tail = raw.slice(start, limit)
  if (tail[0] === '`') {
    const delimiter = /^`+/.exec(tail)![0]
    let end = raw.indexOf(delimiter, start + delimiter.length)
    while (end !== -1 && end < limit && (raw[end - 1] === '`' || raw[end + delimiter.length] === '`'))
      end = raw.indexOf(delimiter, end + delimiter.length)
    if (end >= limit) end = -1
    if (end === -1) {
      if (!complete) return null
      const content = tail.slice(delimiter.length).trim()
      const command = COMMAND.test(content)
      const code = command || /[=(){}|&;$<>]|(?:^|\s)--[\w-]+/.test(content)
      return code
        ? {
            end: limit,
            text: command ? 'the command' : 'that code',
            kind: 'code',
            referenceOnly: true,
            cue: command ? 'The command is in the transcript.' : CUES.code
          }
        : { end: start + delimiter.length, text: 'backtick' }
    }
    return { ...inlineCode(raw.slice(start + delimiter.length, end)), end: end + delimiter.length }
  }
  const image = tail.startsWith('![')
  if (image || tail[0] === '[') {
    const begin = start + (image ? 1 : 0)
    const array = !image && /[\w.)]/.test(raw[start - 1] ?? '')
    const labelEnd = closing(raw, begin, '[', ']', limit)
    if (labelEnd === -1) {
      if (!complete) return null
      return image
        ? { end: limit, text: 'the image', kind: 'image', referenceOnly: true }
        : { end: start + 1, text: array ? '[' : '' }
    }
    const next = labelEnd + 1 < limit ? raw[labelEnd + 1] : undefined
    if (next === undefined && !complete) return null
    let end = labelEnd + 1
    if (next === '(' || next === '[') {
      const last = closing(raw, end, next, next === '(' ? ')' : ']', limit)
      if (last === -1 && !complete) return null
      end = last === -1 ? limit : last + 1
    } else if (next === ':') {
      if (!complete) return null
      return { end: limit, text: '', kind: 'link' }
    } else {
      const label = labelText(raw.slice(begin + 1, labelEnd))
      return { end, text: array ? `[${label}]` : label }
    }
    const label = labelText(raw.slice(begin + 1, labelEnd))
    if (image)
      return label === '' || /\.(?:png|jpe?g|gif|webp|svg)$/i.test(label)
        ? { end, text: '' }
        : { end, text: 'the image', kind: 'image', referenceOnly: true }
    // Labels carry meaning; destinations never do. A URL-shaped label is not useful speech.
    const useful = label !== '' && !URL.test(label) && !/[{}<>]|data:|%[\da-f]{2}/i.test(label)
    return { end, text: useful ? label : 'a link', kind: 'link', referenceOnly: !useful }
  }
  if (tail[0] === '<') {
    const end = raw.indexOf('>', start + 1)
    if (end === -1 || end >= limit) {
      if (!complete && (tail === '<' || /^<\/?[A-Za-z]/.test(tail))) return null
      return { end: start + 1, text: '<' }
    }
    const content = raw.slice(start + 1, end)
    const link = URL.test(content) && !/\s/.test(content)
    const tag = /^<\/?[A-Za-z][\w-]*(?:\s+[\w:-]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?)*\s*\/?>$/.test(
      raw.slice(start, end + 1)
    )
    if (!link && !tag) return { end: start + 1, text: '<' }
    return {
      end: end + 1,
      text: link ? 'a link' : /^\/?(?:br|p|div|li|h[1-6])\b/i.test(content) ? ' ' : '',
      ...(link ? { kind: 'link' as const, referenceOnly: true } : {})
    }
  }
  if (URL.test(tail)) {
    const size = /^[^\s<>]+/.exec(tail)![0].length
    if (start + size === limit && !complete) return null
    const value = tail.slice(0, size)
    let punctuation = /[.,;:!?]+$/.exec(value)?.[0] ?? ''
    let core = value.slice(0, value.length - punctuation.length)
    // A URL may contain balanced parentheses; only its unmatched outer closes are prose.
    while (core.endsWith(')') && (core.match(/\)/g)?.length ?? 0) > (core.match(/\(/g)?.length ?? 0)) {
      punctuation = ')' + punctuation
      core = core.slice(0, -1)
    }
    return { end: start + size, text: `a link${punctuation}`, kind: 'link', referenceOnly: true }
  }
  if (/^[('"]/.test(tail)) return { end: start + 1, text: tail[0]! }
  // Words stay whole so decimal points, file extensions and identifiers are not sentence cuts.
  const word = /^[^\s`\[<]+/.exec(tail)?.[0] ?? tail[0]!
  const text = plain(word)
  const suffix = /[.,;:!?)\]}]+$/.exec(text)?.[0] ?? ''
  const name = pathName(suffix === '' ? text : text.slice(0, -suffix.length))
  return name === null
    ? { end: start + word.length, text }
    : {
        end: start + word.length,
        text: name + suffix,
        kind: 'code',
        cue: 'File references are in the transcript.'
      }
}

function project(
  chunk: string,
  cursor: SpeechCursor,
  final: boolean
): { speech: string[]; cursor: SpeechCursor } {
  const raw = cursor.held + chunk
  let inFence = cursor.inFence
  let fence = cursor.fence ?? '```'
  let lineStart = cursor.lineStart ?? true
  let boundaryLineStart = lineStart
  const references = new Set(cursor.references)
  const speech: string[] = []
  let parts: Token[] = []
  let consumed = 0
  let i = 0

  function cue(kind: Artifact, wording = CUES[kind]): void {
    if (references.has(kind)) return
    references.add(kind)
    speech.push(wording)
  }
  function emit(): void {
    const meaningful = parts.some(
      (part) => part.text.replace(/[\s.,;:!?]/g, '') !== '' && !part.referenceOnly
    )
    const text = parts
      .map((part) => part.text)
      .join('')
      .replace(/\s+/g, ' ')
      .trim()
    if (text !== '' && meaningful) speech.push(text)
    for (const part of parts) if (part.kind !== undefined) cue(part.kind, part.cue)
    parts = []
  }
  function commit(end: number, nextLineStart: boolean): void {
    consumed = i = end
    lineStart = boundaryLineStart = nextLineStart
  }

  while (i < raw.length) {
    if (lineStart) {
      const newline = raw.indexOf('\n', i)
      const complete = newline !== -1 || final
      const line = raw.slice(i, newline === -1 ? undefined : newline).replace(/\r$/, '')
      const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line)
      const end = newline === -1 ? raw.length : newline + 1
      if (inFence) {
        if (!complete) {
          // Ground the cue as soon as content exists, retaining raw text for fence parsing.
          if (line.trim() !== '' && !/^\s*[`~]*$/.test(line) && !marker) cue('code')
          break
        }
        if (
          marker &&
          marker[1]![0] === fence[0] &&
          marker[1]!.length >= fence.length &&
          marker[2]!.trim() === ''
        )
          inFence = false
        else if (line.trim() !== '') cue('code')
        commit(end, true)
        continue
      }
      if (marker || /^\s*>/.test(line) || /^\s*\|/.test(line) || /^\s*(?:[-*_]\s*){3,}$/.test(line)) {
        if (!complete) break
        if (marker) {
          inFence = true
          fence = marker[1]!
        } else if (/^\s*\|/.test(line)) cue('table')
        commit(end, true)
        continue
      }
      const prefix = /^(?: {0,3}#{1,6}\s+|\s*(?:[-+*•]|\d+[.)])\s+(?:\[[ xX]\]\s+)?)/.exec(line)?.[0]
      if (prefix) i += prefix.length
      lineStart = false
      if (i >= raw.length) break
    }
    if (/\s/.test(raw[i]!)) {
      const newline = raw[i] === '\n'
      const end = i + 1
      if (newline || /[.!?]$/.test(parts.at(-1)?.text ?? '')) {
        emit()
        commit(end, newline)
      } else {
        parts.push({ end, text: ' ' })
        i = end
      }
      continue
    }
    const next = token(raw, i, final)
    if (next === null) break
    parts.push(next)
    i = next.end
  }
  if (final) {
    emit()
    return { speech, cursor: SPEECH_CURSOR_START }
  }
  return {
    speech,
    cursor: {
      inFence,
      held: raw.slice(consumed),
      fence,
      references: [...references],
      lineStart: boundaryLineStart
    }
  }
}

export function extractSpeech(
  chunk: string,
  cursor: SpeechCursor
): { speech: string[]; cursor: SpeechCursor } {
  return project(chunk, cursor, false)
}

/** Final-only responses and streamed tails use the same projection, then reset every field. */
export function flushSpeech(cursor: SpeechCursor): { speech: string[]; cursor: SpeechCursor } {
  return project('', cursor, true)
}
