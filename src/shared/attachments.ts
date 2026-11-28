export interface TranscriptAttachment {
  path: string
  kind: 'image' | 'code' | 'table' | 'document'
}

function fileKind(path: string): TranscriptAttachment['kind'] {
  if (/\.(csv|tsv)$/i.test(path)) return 'table'
  if (/\.(?:[cm]?[jt]sx?|css|html?|json|ya?ml|sh|py|tf|toml)$/i.test(path)) return 'code'
  return 'document'
}

/** Only consume the leading blocks produced by composeWithAttachments, never message prose. */
export function splitUserAttachments(text: string) {
  const attachments: TranscriptAttachment[] = []
  for (;;) {
    const image = /^<attached image: ([^\n]+)>(?:\n\n|$)/.exec(text)
    const file =
      /^<attached file: ([^\n]+) — \d+ lines, [\d.]+ KB(?:, truncated to first \d+ lines)?>\n(`{3,4})\n[\s\S]*?\n\2(?:\n\n|$)/.exec(
        text
      )
    const match = image ?? file
    if (match === null) break
    const path = match[1]!
    attachments.push({ path, kind: image !== null ? 'image' : fileKind(path) })
    text = text.slice(match[0].length)
  }
  return { text, attachments }
}
