import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { questionRequest, type AgentEvent, type QuestionRequest } from '../../../shared/events'
import type { PromptImage, SessionOpts } from '../../../shared/models'
import { validateQuestionAnswers } from '../../../shared/questions'
import type { WorkspaceRuntime } from '../../runtime/types'
import { createEventQueue } from '../queue'
import type { RunningSession } from '../types'
import { openAntigravitySession } from './antigravity-acp'
import { antigravityTurnEvents } from './antigravity-events'
import { errorEvent, isRec, list, str, sub, type Rec } from './record'
import type { RpcCall, RpcId } from './rpc'

type Connection = Awaited<ReturnType<typeof openAntigravitySession>>
type StopReason = Extract<AgentEvent, { type: 'turn.done' }>['stopReason']
const CANCELLED = { outcome: { outcome: 'cancelled' } }
const APPROVAL_OPTIONS = new Map([
  ['allow_once', 'Allow once'],
  ['reject_once', 'Deny once'],
  ['allow_always', 'Always allow'],
  ['reject_always', 'Always deny']
])

function stopReason(result: unknown): StopReason {
  switch (isRec(result) ? str(result, 'stopReason') : undefined) {
    case 'end_turn':
    case 'refusal':
      return 'end'
    case 'max_tokens':
    case 'max_turn_requests':
      return 'limit'
    case 'cancelled':
      return 'cancelled'
    default:
      throw new Error('Antigravity returned an unknown stop reason')
  }
}

function approvalChoices(params: Rec) {
  return list(params, 'options').flatMap((option) => {
    const kind = str(option, 'kind') ?? ''
    const label = APPROVAL_OPTIONS.get(kind)
    const value = str(option, 'optionId')
    if (!label || !value) return []
    return [{ label: str(option, 'name') || label, description: label, value }]
  })
}

export function startAntigravitySession(opts: SessionOpts, runtime: WorkspaceRuntime): RunningSession {
  const queue = createEventQueue()
  let connection: Connection | undefined
  let providerId = opts.resumeId
  let closed = false
  let closing: Promise<void> | undefined

  interface Turn {
    id: string
    done: Promise<void>
    finish(): void
    startup: AbortController
    events: ReturnType<typeof antigravityTurnEvents>
    cancelling?: Promise<void>
    cancelled: boolean
    approvals: Map<
      string,
      { event: QuestionRequest; replyId: RpcId; options: ReturnType<typeof approvalChoices> }
    >
    answers: Set<Promise<void>>
  }
  let active: Turn | undefined

  function resolveApproval(turn: Turn, requestId: string): void {
    if (turn.approvals.delete(requestId))
      queue.push({ type: 'question.resolved', requestId, turnId: turn.id })
  }

  function onCall(call: RpcCall, rpc: Connection['rpc']): void {
    const turn = active
    const params = isRec(call.params) ? call.params : {}
    const sameSession = connection !== undefined && params['sessionId'] === connection.sessionId
    if (call.id === undefined) {
      const update = sub(params, 'update')
      if (sameSession && turn !== undefined && call.method === 'session/update' && update !== undefined) {
        turn.events.update(update)
      }
      return
    }
    if (call.method !== 'session/request_permission') {
      void rpc.reject(call.id, -32601, `Unsupported Antigravity request: ${call.method}`).catch(() => {})
      return
    }
    const tool = sub(params, 'toolCall')
    const options = approvalChoices(params)
    if (
      !sameSession ||
      turn === undefined ||
      turn.cancelled ||
      tool === undefined ||
      options.length === 0 ||
      new Set(options.map((option) => option.label)).size !== options.length
    ) {
      void rpc.respond(call.id, CANCELLED).catch(() => {})
      return
    }
    const callId = turn.events.toolUpdate(tool)
    if (callId === undefined) {
      void rpc.respond(call.id, CANCELLED).catch(() => {})
      return
    }
    const requestId = randomUUID()
    const details = turn.events.toolDetails(callId) ?? tool
    const input = details['rawInput']
    const paths = list(details, 'locations')
      .map((location) => str(location, 'path'))
      .filter(Boolean)
    const question = [
      str(details, 'title') || 'Allow this tool call?',
      ...paths,
      input === null || input === undefined ? undefined : JSON.stringify(input, null, 2)
    ]
      .filter(Boolean)
      .join('\n')
    const event = questionRequest.parse({
      type: 'question.requested',
      requestId,
      turnId: turn.id,
      callId,
      purpose: 'approval',
      blocking: true,
      questions: [{ id: 'decision', header: 'Approval', question, options }]
    })
    turn.approvals.set(requestId, { event, replyId: call.id, options })
    queue.push(event)
  }

  async function run(turn: Turn, text: string, images: PromptImage[]): Promise<void> {
    let reason: StopReason = 'error'
    try {
      if (connection === undefined) {
        const ready = await openAntigravitySession(
          { ...opts, resumeId: providerId },
          runtime,
          onCall,
          turn.startup.signal
        )
        providerId = ready.sessionId
        connection = ready
        void ready.rpc.closed.then(() => {
          if (connection === ready) connection = undefined
        })
      }
      if (turn.cancelled) {
        reason = 'cancelled'
        return
      }
      const ready = connection
      queue.push({ type: 'turn.started', turnId: turn.id, at: Date.now() })
      const result = await ready.rpc.request('session/prompt', {
        sessionId: ready.sessionId,
        prompt: [
          { type: 'text', text },
          ...images.map(({ mimeType, data }) => ({ type: 'image', mimeType, data }))
        ]
      })
      reason = turn.cancelled ? 'cancelled' : stopReason(result)
    } catch (error) {
      if (turn.cancelled) reason = 'cancelled'
      else
        queue.push(
          errorEvent(
            turn.id,
            'antigravity.turn',
            error instanceof Error ? error.message : String(error),
            false
          )
        )
    } finally {
      if (turn.answers.size > 0) await Promise.allSettled(turn.answers)
      for (const requestId of turn.approvals.keys()) resolveApproval(turn, requestId)
      turn.events.finish(reason)
      active = undefined
      queue.push({ type: 'turn.done', turnId: turn.id, stopReason: reason })
      turn.finish()
    }
  }

  async function cancelTurn(turn: Turn): Promise<void> {
    turn.cancelled = true
    turn.startup.abort()
    const ready = connection
    if (ready !== undefined) {
      const { rpc, sessionId } = ready
      const writes = [rpc.notify('session/cancel', { sessionId })]
      for (const [requestId, pending] of turn.approvals) {
        writes.push(rpc.respond(pending.replyId, CANCELLED))
        resolveApproval(turn, requestId)
      }
      const sent = Promise.all(writes).then(() => turn.done)
      const completed = await Promise.race([
        sent.then(
          () => true,
          () => false
        ),
        delay(3000, false, { ref: false })
      ])
      if (!completed) await ready.close()
    }
    await turn.done
  }

  function cancel(): Promise<void> {
    const turn = active
    if (turn === undefined) return Promise.resolve()
    turn.cancelling ??= cancelTurn(turn)
    return turn.cancelling
  }

  return {
    events: queue.iterable,
    providerSessionId: () => providerId,
    async send(text, images = []) {
      if (closed) throw new Error('Antigravity session is closed')
      if (active !== undefined) throw new Error('An Antigravity turn is already running')
      const id = randomUUID()
      let finish!: () => void
      const done = new Promise<void>((resolve) => {
        finish = resolve
      })
      active = {
        id,
        startup: new AbortController(),
        cancelled: false,
        done,
        finish,
        events: antigravityTurnEvents(id, queue),
        approvals: new Map(),
        answers: new Set()
      }
      await run(active, text, images)
    },
    async answerQuestion(answer) {
      const turn = active
      const ready = connection
      const pending = turn?.approvals.get(answer.requestId)
      if (turn === undefined || ready === undefined || pending === undefined || turn.cancelled) {
        throw new Error('Antigravity approval is no longer pending')
      }
      const answers = validateQuestionAnswers(pending.event, answer)
      const decision = answers['decision']
      const choice =
        decision?.length === 1 ? pending.options.find((option) => option.label === decision[0]) : undefined
      if (choice === undefined) throw new Error('Choose an Antigravity approval option')
      // Remove before writing so a double-click or cancellation cannot reply to the same request.
      turn.approvals.delete(answer.requestId)
      const reply = ready.rpc
        .respond(pending.replyId, { outcome: { outcome: 'selected', optionId: choice.value } })
        .then(() =>
          queue.push({ type: 'question.answered', requestId: answer.requestId, turnId: turn.id, answers })
        )
        .finally(() =>
          queue.push({ type: 'question.resolved', requestId: answer.requestId, turnId: turn.id })
        )
      turn.answers.add(reply)
      try {
        await reply
      } finally {
        turn.answers.delete(reply)
      }
    },
    cancel,
    close() {
      closed = true
      closing ??= (async () => {
        try {
          await cancel()
          const ready = connection
          if (ready === undefined) return
          await Promise.race([
            ready.rpc.request('session/close', { sessionId: ready.sessionId }).catch(() => {}),
            delay(1000, undefined, { ref: false })
          ])
          await ready.close()
        } finally {
          queue.end()
        }
      })()
      return closing
    }
  }
}
