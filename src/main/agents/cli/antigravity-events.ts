import type { AgentEvent, FilePatch } from '../../../shared/events'
import type { EventQueue } from '../queue'
import { list, str, sub, type Rec } from './record'

const TOOL_NAMES = new Map([
  ['read', 'read_file'],
  ['edit', 'edit_file'],
  ['delete', 'edit_file'],
  ['move', 'edit_file'],
  ['execute', 'bash'],
  ['fetch', 'web_fetch']
])

function textContent(content: Rec): string | undefined {
  return content['type'] === 'text' ? str(content, 'text') : undefined
}

function filePatch(content: Rec): FilePatch[] {
  if (content['type'] !== 'diff') return []
  const path = str(content, 'path')
  const before = str(content, 'oldText')
  const after = str(content, 'newText')
  if (!path || after === undefined || before === after) return []
  const oldLines = before?.match(/[^\n]*\n|[^\n]+$/g) ?? []
  const newLines = after.match(/[^\n]*\n|[^\n]+$/g) ?? []
  let start = 0
  while (start < oldLines.length && oldLines[start] === newLines[start]) start++
  let oldEnd = oldLines.length
  let newEnd = newLines.length
  while (oldEnd > start && newEnd > start && oldLines[oldEnd - 1] === newLines[newEnd - 1]) {
    oldEnd--
    newEnd--
  }
  const body = (lines: string[], marker: string) =>
    lines
      .map((line) => `${marker}${line}${line.endsWith('\n') ? '' : '\n\\ No newline at end of file\n'}`)
      .join('')
  const removed = oldLines.slice(start, oldEnd)
  const added = newLines.slice(start, newEnd)
  const header = `@@ -${start + Number(removed.length > 0)},${removed.length} +${start + Number(added.length > 0)},${added.length} @@`
  return [
    {
      path,
      kind: before === undefined ? 'create' : 'modify',
      diff: `${header}\n${body(removed, '-')}${body(added, '+')}`
    }
  ]
}

/** ACP tool updates are sparse. Keep one Loom row and merge updates until it completes. */
export function antigravityTurnEvents(turnId: string, queue: EventQueue) {
  let text = ''
  const tools = new Map<string, Rec>()
  const finished = new Set<string>()

  function flushText(): void {
    if (text === '') return
    queue.push({ type: 'text.done', turnId, text })
    text = ''
  }

  function toolUpdate(update: Rec): string | undefined {
    const nativeId = str(update, 'toolCallId')
    if (!nativeId) return
    const callId = `${turnId}:${nativeId}`
    if (finished.has(callId)) return callId
    const previous = tools.get(callId)
    const current = { ...previous }
    for (const [key, value] of Object.entries(update)) {
      if (value !== null && value !== undefined) current[key] = value
    }
    tools.set(callId, current)
    if (previous === undefined) {
      flushText()
      const title = str(current, 'title')
      const kind = str(current, 'kind') ?? ''
      const name = TOOL_NAMES.get(kind) ?? (str(current, 'name') || title || 'Tool')
      const path = str(list(current, 'locations')[0] ?? {}, 'path')
      const args = current['rawInput'] ?? { title, path, command: kind === 'execute' ? title : undefined }
      queue.push({ type: 'tool.call', turnId, callId, name: name.slice(0, 128), args })
    }
    const status = str(current, 'status')
    if (status === 'completed' || status === 'failed' || status === 'cancelled') {
      const content = list(current, 'content')
      const output = content
        .map((item) => textContent(sub(item, 'content') ?? {}))
        .filter(Boolean)
        .join('\n')
      const raw = current['rawOutput']
      const patches = status === 'completed' ? content.flatMap(filePatch) : []
      queue.push({
        type: 'tool.result',
        turnId,
        callId,
        ok: status === 'completed',
        output: output || (typeof raw === 'string' ? raw : raw !== undefined ? JSON.stringify(raw) : ''),
        ...(patches.length === 0 ? {} : { patches })
      })
      tools.delete(callId)
      finished.add(callId)
    }
    return callId
  }

  return {
    toolUpdate,
    toolDetails: (callId: string) => tools.get(callId),
    update(update: Rec): void {
      const type = str(update, 'sessionUpdate')
      const chunk = textContent(sub(update, 'content') ?? {})
      if (type === 'agent_message_chunk' && chunk !== undefined) {
        text += chunk
        queue.push({ type: 'text.delta', turnId, text: chunk })
      } else if (type === 'agent_thought_chunk' && chunk !== undefined) {
        queue.push({ type: 'reasoning.delta', turnId, text: chunk })
      } else if (type === 'tool_call' || type === 'tool_call_update') {
        toolUpdate(update)
      }
    },
    finish(stopReason: Extract<AgentEvent, { type: 'turn.done' }>['stopReason']): void {
      flushText()
      for (const callId of tools.keys()) {
        queue.push({
          type: 'tool.result',
          turnId,
          callId,
          ok: false,
          output: stopReason === 'cancelled' ? 'Cancelled' : 'Tool ended without a result'
        })
      }
    }
  }
}
