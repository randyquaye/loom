import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { openDb } from '../src/main/db'
import { git } from '../src/main/git/run'
import { registerBackend } from '../src/main/agents/registry'
import type { RunningSession } from '../src/main/agents/types'
import { createEventQueue } from '../src/main/agents/queue'
import { setEnvSecretStore } from '../src/main/env/vars'
import { aesGcmCipher, createSecretStore } from '../src/main/secrets'
import { sqliteQueueStore } from '../src/main/sessions/queue-store'
import { createSessionSubagents } from '../src/main/sessions/subagents'
import type { SessionRow, WorkspaceRow } from '../src/shared/ipc-contract'
import * as service from '../src/main/sessions/service'

vi.mock('node-pty', () => ({}))
const cleanup: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close()
})

async function fixture(
  options: {
    steering?: 'reject' | 'unsupported'
    holdChildren?: boolean
    parentBackend?: 'claude' | 'codex'
  } = {}
) {
  const root = await mkdtemp(path.join(tmpdir(), 'loom-subagents-'))
  await git(root, ['init', '-q'])
  await git(root, ['config', 'user.name', 'Test'])
  await git(root, ['config', 'user.email', 'test@example.com'])
  await git(root, ['config', 'commit.gpgsign', 'false'])
  await writeFile(path.join(root, 'source.txt'), 'committed\n')
  await git(root, ['add', '.'])
  await git(root, ['commit', '-qm', 'Initial'])
  const db = openDb(':memory:')
  db.prepare("INSERT INTO projects(id,name,repo_path,created_at) VALUES ('p','Project',?,0)").run(root)
  db.prepare(
    "INSERT INTO workspaces(id,project_id,name,branch,worktree_path,created_at,state) VALUES ('w','p','Parent','main',?,0,'ready')"
  ).run(root)
  setEnvSecretStore(createSecretStore(path.join(root, 'secrets.enc'), aesGcmCipher(randomBytes(32))))
  service.setLoomDataRoot(root)
  service.persistQueues(sqliteQueueStore(db))
  const streams = new Map<string, ReturnType<typeof createEventQueue>>()
  const sent = new Map<string, string[]>()
  const steered = new Map<string, string[]>()
  const releaseSends: Array<() => void> = []
  const cancelled = new Set<string>()
  const providers = new Map<string, RunningSession>()
  let rejectSteering = options.steering === 'reject'
  for (const id of ['claude', 'codex'] as const)
    registerBackend({
      id,
      kind: 'cli',
      authStatus: async () => ({ state: 'ready' }),
      listModels: async () => [{ id: 'test', label: 'Test', efforts: ['high'], supportsSteering: true }],
      startSession: async (opts) => {
        const sessionId = opts.env!.LOOM_SESSION_ID!
        const events = createEventQueue()
        streams.set(sessionId, events)
        sent.set(sessionId, [])
        steered.set(sessionId, [])
        const session: RunningSession = {
          send: async (text) => {
            sent.get(sessionId)!.push(text)
            if (
              options.holdChildren &&
              db.prepare('SELECT 1 FROM sessions WHERE id=? AND parent_session_id IS NOT NULL').get(sessionId)
            )
              await new Promise<void>((resolve) => releaseSends.push(resolve))
          },
          steer: async (text, _images, messageId) => {
            if (rejectSteering)
              throw Object.assign(new Error('The turn ended before guidance was delivered'), {
                code: 'LOOM_STEER_UNAVAILABLE'
              })
            steered.get(sessionId)!.push(text)
            const prompt = service
              .sessionEvents(db, sessionId)
              .findLast((event) => event.type === 'user.text')!
            events.push({ type: 'user.steer', turnId: prompt.turnId, text, messageId })
          },
          cancel: async () => {
            cancelled.add(sessionId)
            events.push({ type: 'turn.done', turnId: 'cancel', stopReason: 'cancelled' })
          },
          close: async () => {
            events.end()
          },
          events: events.iterable
        }
        if (options.steering === 'unsupported') delete session.steer
        providers.set(sessionId, session)
        return session
      }
    })
  const parent = service.createSession(db, {
    workspaceId: 'w',
    backend: options.parentBackend ?? 'claude',
    model: 'test',
    effort: 'high',
    title: 'Parent'
  })
  const other = service.createSession(db, {
    workspaceId: 'w',
    backend: 'codex',
    model: 'test',
    effort: 'high',
    title: 'Other'
  })
  let admitted = true
  const controller = createSessionSubagents({
    db,
    dataRoot: root,
    url: () => 'http://127.0.0.1:9999',
    isAdmitted: () => admitted
  })
  service.setSessionSubagents(controller)
  cleanup.push(async () => {
    for (const release of releaseSends) release()
    service.closeAllSessions(db)
    service.setSessionSubagents(null)
    service.setLoomDataRoot(null)
    for (const stream of streams.values()) stream.end()
    await new Promise((resolve) => setImmediate(resolve))
    db.close()
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })
  await service.sendTurn(db, parent.id, 'Delegate this work')
  const request = async (body: Record<string, unknown>, sender = parent.id) => {
    const response = await controller.routes.request('/session-subagents', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${controller.environment(sender).LOOM_SUBAGENT_TOKEN}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(body)
    })
    return {
      status: response.status,
      body: (await response.json()) as { session: SessionRow; workspace: WorkspaceRow; error?: string }
    }
  }
  const spawn = async (workspace = 'shared', id = randomUUID()) => {
    const receipt = await request({
      operation: 'spawn',
      id,
      backend: 'codex',
      model: 'test',
      effort: 'high',
      title: 'Review',
      text: 'Review source.txt',
      workspace
    })
    if (receipt.status === 200)
      await vi.waitFor(() => expect(streams.has(receipt.body.session.id)).toBe(true))
    return receipt
  }
  const finish = (id: string, text = 'Review complete') => {
    const turnId = randomUUID()
    streams.get(id)!.push({ type: 'turn.started', turnId, at: Date.now() })
    streams.get(id)!.push({ type: 'text.done', turnId, text })
    streams.get(id)!.push({ type: 'turn.done', turnId, stopReason: 'end' })
  }
  return {
    db,
    root,
    parent,
    other,
    controller,
    request,
    spawn,
    finish,
    sent,
    steered,
    streams,
    cancelled,
    providers,
    allowSteering: () => {
      rejectSteering = false
    },
    revoke: () => {
      admitted = false
    }
  }
}

describe('owned subagent sessions', () => {
  it('keeps uncertain delivery visible for retry without blocking a new human message', async () => {
    const h = await fixture()
    const child = (await h.spawn()).body.session.id
    h.providers.get(h.parent.id)!.steer = async () => {
      throw new Error('Provider rejected guidance')
    }
    h.finish(child)
    await vi.waitFor(() =>
      expect(service.sessionQueue(h.parent.id)[0]).toMatchObject({
        waitingFor: 'Needs retry',
        deliveryError: 'Provider rejected guidance'
      })
    )
    await service.sendTurn(h.db, h.parent.id, 'Continue with my new task')
    h.finish(h.parent.id)
    await vi.waitFor(() => expect(h.sent.get(h.parent.id)![1]).toBe('Continue with my new task'))
    expect(service.sessionQueue(h.parent.id)[0]).toMatchObject({ waitingFor: 'Needs retry' })
    expect(h.controller.status(h.parent.id, child).assignments[0]).toMatchObject({
      delivery: { state: 'held', reason: 'provider_rejected' }
    })
  })

  it('lets a queued human turn release the continuation limit ahead of held automation', async () => {
    const h = await fixture({ steering: 'unsupported' })
    const child = (await h.spawn()).body.session.id
    h.finish(child)
    await vi.waitFor(() => expect(service.sessionQueue(h.parent.id)).toHaveLength(1))
    h.db.prepare('UPDATE sessions SET delegation_continuations=32 WHERE id=?').run(h.parent.id)
    await service.sendTurn(h.db, h.parent.id, 'Human continuation')
    h.finish(h.parent.id)
    await vi.waitFor(() => expect(h.sent.get(h.parent.id)![1]).toBe('Human continuation'))
    expect(service.sessionQueue(h.parent.id)).toHaveLength(1)
  })

  it('queues guidance safely when a child finishes between a status check and steering', async () => {
    const h = await fixture({ steering: 'reject' })
    const child = (await h.spawn()).body.session.id
    const id = randomUUID()
    expect(await h.request({ operation: 'steer', to: child, id, text: 'Next task' })).toMatchObject({
      status: 200,
      body: { mode: 'queued' }
    })
    h.finish(child)
    await vi.waitFor(() => expect(h.sent.get(child)).toHaveLength(2))
    h.finish(child, 'Next task complete')
    await vi.waitFor(() =>
      expect(h.controller.status(h.parent.id, child).assignments.find((a) => a.id === id)).toMatchObject({
        state: 'returned',
        result: 'Next task complete'
      })
    )
  })

  it('keeps provider-control failures separate from child task results', async () => {
    const h = await fixture()
    const child = (await h.spawn()).body.session.id
    h.providers.get(child)!.steer = async () => {
      throw new Error('Provider rejected guidance')
    }
    expect(
      (await h.request({ operation: 'steer', to: child, id: randomUUID(), text: 'Guidance' })).status
    ).toBe(400)
    await new Promise((resolve) => setImmediate(resolve))
    expect(h.steered.get(h.parent.id)).toHaveLength(0)
    expect(h.controller.status(h.parent.id, child)).toMatchObject({ state: 'running', running: true })
    h.finish(child)
    await vi.waitFor(() =>
      expect(h.controller.status(h.parent.id, child)).toMatchObject({ state: 'idle', running: false })
    )
  })

  it('recovers a human delivery when the native turn ends during acknowledgement', async () => {
    const h = await fixture({ steering: 'reject' })
    const child = (await h.spawn()).body.session.id
    h.finish(child)
    await vi.waitFor(() => expect(service.sessionQueue(h.parent.id)).toHaveLength(1))
    h.providers.get(h.parent.id)!.steer = async () => {
      h.finish(h.parent.id)
      await new Promise((resolve) => setImmediate(resolve))
      throw Object.assign(new Error('The turn ended before guidance was delivered'), {
        code: 'LOOM_STEER_UNAVAILABLE'
      })
    }
    await service.steerQueued(h.db, h.parent.id, service.sessionQueue(h.parent.id)[0]!.id)
    await vi.waitFor(() => expect(h.sent.get(h.parent.id)).toHaveLength(2))
    expect(service.sessionQueue(h.parent.id)).toEqual([])
  })

  it('persists a native acknowledgement before removing its queued delivery from memory', async () => {
    const h = await fixture({ steering: 'reject' })
    const child = (await h.spawn()).body.session.id
    h.finish(child)
    await vi.waitFor(() => expect(service.sessionQueue(h.parent.id)).toHaveLength(1))
    const input = service.sessionQueue(h.parent.id)[0]!
    let release!: () => void
    h.providers.get(h.parent.id)!.steer = async (text, _images, messageId) => {
      const prompt = service.sessionEvents(h.db, h.parent.id).findLast((event) => event.type === 'user.text')!
      h.streams.get(h.parent.id)!.push({ type: 'user.steer', turnId: prompt.turnId, text, messageId })
      await new Promise<void>((resolve) => {
        release = resolve
      })
    }
    const delivering = service.steerQueued(h.db, h.parent.id, input.id)
    try {
      await vi.waitFor(() =>
        expect(h.db.prepare('SELECT 1 FROM queued_messages WHERE id=?').get(input.id)).toBeUndefined()
      )
      expect(h.controller.status(h.parent.id, child).assignments[0]).toMatchObject({
        delivery: { state: 'delivered' }
      })
    } finally {
      release?.()
      await delivering
    }
  })

  it('guides an idle child as a retry-safe follow-up instead of reporting a failed task', async () => {
    const h = await fixture()
    const child = (await h.spawn()).body.session.id
    h.finish(child)
    await vi.waitFor(() => expect(service.sessionActivity().bySession[child]).toBeUndefined())
    const input = { operation: 'steer', to: child, id: randomUUID(), text: 'Review the follow-up' }
    const response = await h.request(input)
    expect(response).toMatchObject({ status: 200, body: { mode: 'sent' } })
    expect(await h.request(input)).toEqual(response)
    await vi.waitFor(() => expect(h.sent.get(child)).toHaveLength(2))
    h.finish(child, 'Follow-up complete')
    await vi.waitFor(() =>
      expect(h.controller.status(h.parent.id, child).assignments.at(-1)).toMatchObject({
        state: 'returned',
        result: 'Follow-up complete'
      })
    )
  })

  it('closes an idle child without inventing a cancelled task notification', async () => {
    const h = await fixture()
    const child = (await h.spawn()).body.session.id
    h.finish(child)
    await vi.waitFor(() => expect(h.steered.get(h.parent.id)).toHaveLength(1))
    const id = randomUUID()
    expect((await h.request({ operation: 'close', to: child, id })).status).toBe(200)
    await new Promise((resolve) => setImmediate(resolve))
    await new Promise((resolve) => setImmediate(resolve))
    expect(h.db.prepare('SELECT notification_id,result FROM subagent_requests WHERE id=?').get(id)).toEqual({
      notification_id: null,
      result: null
    })
    expect(h.steered.get(h.parent.id)).toHaveLength(1)
  })

  it('preserves provenance when a human delivers a queued child reply', async () => {
    const h = await fixture({ steering: 'reject' })
    const child = (await h.spawn()).body.session.id
    h.finish(child)
    await vi.waitFor(() => expect(service.sessionQueue(h.parent.id)).toHaveLength(1))
    expect(service.sessionQueue(h.parent.id)[0]).toMatchObject({
      source: 'subagent',
      waitingFor: 'After current turn'
    })
    h.allowSteering()
    await service.steerQueued(h.db, h.parent.id, service.sessionQueue(h.parent.id)[0]!.id)
    await vi.waitFor(() =>
      expect(h.controller.status(h.parent.id, child).assignments[0]).toMatchObject({
        delivery: { state: 'delivered' }
      })
    )
    expect(
      service
        .sessionEvents(h.db, h.parent.id)
        .filter((event) => event.type === 'user.steer' && event.delegation?.childSessionId === child)
    ).toHaveLength(1)
  })

  it('retries a queued child reply when the native parent announces its turn', async () => {
    const h = await fixture()
    const child = (await h.spawn()).body.session.id
    const steer = h.providers.get(h.parent.id)!.steer!
    delete h.providers.get(h.parent.id)!.steer
    h.finish(child)
    await vi.waitFor(() => expect(service.sessionQueue(h.parent.id)).toHaveLength(1))
    h.providers.get(h.parent.id)!.steer = steer
    h.streams.get(h.parent.id)!.push({ type: 'turn.started', turnId: 'parent-ready', at: Date.now() })
    await vi.waitFor(() => expect(h.steered.get(h.parent.id)).toHaveLength(1))
    expect(service.sessionQueue(h.parent.id)).toEqual([])
  })

  it('delivers a reply backlog when steering becomes available without requiring the parent to finish', async () => {
    const h = await fixture({ steering: 'reject' })
    const first = (await h.spawn()).body.session.id
    const second = (await h.spawn()).body.session.id
    h.finish(first, 'First reply')
    await vi.waitFor(() => expect(service.sessionQueue(h.parent.id)).toHaveLength(1))
    h.allowSteering()
    h.finish(second, 'Second reply')
    await vi.waitFor(() => expect(h.steered.get(h.parent.id)).toHaveLength(2))
    expect(h.steered.get(h.parent.id)![0]).toContain('First reply')
    expect(h.steered.get(h.parent.id)![1]).toContain('Second reply')
    expect(service.sessionActivity().bySession[h.parent.id]).toBe('w')
  })

  it('lets a human resume an idle parent with its queued child reply', async () => {
    const h = await fixture({ steering: 'reject' })
    const snapshots: Array<ReturnType<typeof service.sessionQueue>> = []
    service.setQueueSink((push) => {
      if (push.sessionId === h.parent.id) snapshots.push(push.items)
    })
    const child = (await h.spawn()).body.session.id
    h.finish(child)
    await vi.waitFor(() => expect(service.sessionQueue(h.parent.id)).toHaveLength(1))
    h.streams.get(h.parent.id)!.push({ type: 'turn.done', turnId: 'failed-parent', stopReason: 'error' })
    await vi.waitFor(() => expect(service.sessionActivity().bySession[h.parent.id]).toBeUndefined())
    const queued = service.sessionQueue(h.parent.id)[0]!
    expect(queued).toMatchObject({ source: 'subagent', waitingFor: 'Parent paused', canDeliver: true })
    expect(snapshots.at(-1)?.[0]).toMatchObject({ waitingFor: 'Parent paused' })
    await service.steerQueued(h.db, h.parent.id, queued.id)
    await vi.waitFor(() => expect(h.sent.get(h.parent.id)).toHaveLength(2))
    expect(h.controller.status(h.parent.id, child).assignments[0]).toMatchObject({
      delivery: { state: 'delivered' }
    })
  })

  it('shows current tools instead of only a busy flag in parent status checks', async () => {
    const h = await fixture()
    const child = (await h.spawn()).body.session.id
    h.streams.get(child)!.push({ type: 'turn.started', turnId: 'child-active', at: Date.now() })
    h.streams.get(child)!.push({
      type: 'tool.call',
      turnId: 'child-active',
      callId: 'read',
      name: 'read_file',
      args: { path: 'source.txt' }
    })
    await vi.waitFor(() =>
      expect(h.controller.status(h.parent.id, child)).toMatchObject({
        activity: { phase: 'working', tools: [{ name: 'read_file', callId: 'read' }] }
      })
    )
  })

  it('reports live work independently of an empty child queue and exposes waiting questions', async () => {
    const h = await fixture()
    const child = (await h.spawn()).body.session.id
    expect(h.controller.status(h.parent.id, child)).toMatchObject({
      state: 'running',
      running: true,
      queue: []
    })
    const prompt = service.sessionEvents(h.db, child).findLast((e) => e.type === 'user.text')!
    h.streams.get(child)!.push({
      type: 'question.requested',
      requestId: 'choice',
      turnId: prompt.turnId,
      blocking: true,
      questions: []
    })
    await vi.waitFor(() =>
      expect(h.controller.status(h.parent.id, child)).toMatchObject({
        state: 'waiting',
        running: true,
        questions: [{ requestId: 'choice' }]
      })
    )
    await vi.waitFor(() => expect(h.steered.get(h.parent.id)![0]).toContain('needs a task answer'))
  })

  it('returns stored spawn and follow-up receipts without waiting for provider completion', async () => {
    const h = await fixture({ holdChildren: true })
    const launch = h.spawn()
    await vi.waitFor(() => expect([...h.sent.keys()]).toHaveLength(2))
    const receipt = await Promise.race([
      launch,
      new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), 100))
    ])
    expect(receipt).toMatchObject({ status: 200, body: { receipt: 'stored' } })
    const child = receipt!.body.session.id
    h.finish(child)
    await vi.waitFor(() => expect(service.sessionActivity().bySession[child]).toBeUndefined())
    const followup = h.request({ operation: 'send', id: randomUUID(), to: child, text: 'Review again' })
    const next = await Promise.race([
      followup,
      new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), 100))
    ])
    expect(next).toMatchObject({ status: 200, body: { receipt: 'stored' } })
  })

  it.each(['claude', 'codex'] as const)(
    'delivers child results during an active %s parent turn exactly once',
    async (parentBackend) => {
      const h = await fixture({ parentBackend })
      const child = (await h.spawn()).body.session.id
      h.finish(child)
      await vi.waitFor(() => expect(h.steered.get(h.parent.id)).toHaveLength(1))
      expect(h.steered.get(h.parent.id)![0]).toContain('Review complete')
      expect(service.sessionActivity().bySession[h.parent.id]).toBe('w')
      expect(service.sessionQueue(h.parent.id)).toEqual([])
      await vi.waitFor(() =>
        expect(h.controller.status(h.parent.id, child).assignments[0]).toMatchObject({
          state: 'returned',
          delivery: { state: 'delivered' }
        })
      )
      h.controller.flush()
      await new Promise((resolve) => setImmediate(resolve))
      expect(h.steered.get(h.parent.id)).toHaveLength(1)
      expect(
        service
          .sessionEvents(h.db, h.parent.id)
          .filter((e) => e.type === 'user.steer' && e.delegation?.childSessionId === child)
      ).toHaveLength(1)
    }
  )

  it.each(['reject', 'unsupported'] as const)(
    'queues a reply when steering is %s and delivers after turn completion',
    async (steering) => {
      const h = await fixture({ steering })
      const child = (await h.spawn()).body.session.id
      h.finish(child)
      await vi.waitFor(() => expect(service.sessionQueue(h.parent.id)).toHaveLength(1))
      expect(h.controller.status(h.parent.id, child).assignments[0]).toMatchObject({
        delivery: { state: 'queued', reason: 'parent_busy' }
      })
      h.finish(h.parent.id)
      await vi.waitFor(() => expect(h.sent.get(h.parent.id)).toHaveLength(2))
      expect(service.sessionQueue(h.parent.id)).toEqual([])
      expect(h.controller.status(h.parent.id, child).assignments[0]).toMatchObject({
        delivery: { state: 'delivered' }
      })
    }
  )

  it('keeps simultaneous child results independently attributable and acknowledged', async () => {
    const h = await fixture()
    const first = (await h.spawn()).body.session.id
    const second = (await h.spawn()).body.session.id
    h.finish(first, 'First result')
    h.finish(second, 'Second result')
    await vi.waitFor(() => expect(h.steered.get(h.parent.id)).toHaveLength(2))
    for (const child of [first, second]) {
      expect(h.controller.status(h.parent.id, child).assignments[0]).toMatchObject({
        delivery: { state: 'delivered' }
      })
    }
    expect(service.sessionQueue(h.parent.id)).toEqual([])
  })

  it('preserves queued human input ahead of child results', async () => {
    const h = await fixture()
    const child = (await h.spawn()).body.session.id
    await service.sendTurn(h.db, h.parent.id, 'Human follow-up')
    h.finish(child)
    await vi.waitFor(() => expect(service.sessionQueue(h.parent.id)).toHaveLength(2))
    expect(h.steered.get(h.parent.id)).toEqual([])
    h.finish(h.parent.id)
    await vi.waitFor(() => expect(h.sent.get(h.parent.id)![1]).toBe('Human follow-up'))
    h.streams.get(h.parent.id)!.push({ type: 'turn.started', turnId: 'human-follow-up', at: Date.now() })
    await vi.waitFor(() => expect(h.steered.get(h.parent.id)![0]).toContain('Review complete'))
    expect(service.sessionQueue(h.parent.id)).toEqual([])
  })

  it('waits for a child result within the existing parent turn and supports bounded status checks', async () => {
    const h = await fixture()
    const child = (await h.spawn()).body.session.id
    const waiting = h.request({ operation: 'wait', to: child, timeoutMs: 1000 })
    h.finish(child)
    expect(await waiting).toMatchObject({
      status: 200,
      body: { state: 'idle', assignments: [{ state: 'returned', result: 'Review complete' }] }
    })
    expect(service.sessionActivity().bySession[h.parent.id]).toBe('w')
    await h.request({ operation: 'send', id: randomUUID(), to: child, text: 'Again' })
    expect(await h.request({ operation: 'wait', to: child, timeoutMs: 0 })).toMatchObject({
      status: 200,
      body: { state: 'running' }
    })
    expect((await h.request({ operation: 'wait', to: child, timeoutMs: 0 }, h.other.id)).status).toBe(403)
  })

  it.each(['paused', 'limit'] as const)(
    'keeps results visible and explains delivery held by %s',
    async (held) => {
      const h = await fixture()
      const child = (await h.spawn()).body.session.id
      h.db
        .prepare(
          `UPDATE sessions SET ${held === 'paused' ? 'delegation_paused=1' : 'delegation_continuations=32'} WHERE id=?`
        )
        .run(h.parent.id)
      h.finish(child)
      await vi.waitFor(() =>
        expect(h.controller.status(h.parent.id, child).assignments[0]).toMatchObject({
          state: 'returned',
          result: 'Review complete',
          delivery: { state: 'held', reason: held === 'paused' ? 'parent_paused' : 'continuation_limit' }
        })
      )
      expect(h.steered.get(h.parent.id)).toEqual([])
      expect(service.sessionQueue(h.parent.id)).toEqual([])
    }
  )

  it('creates one cross-provider child per request and keeps ownership across follow-ups', async () => {
    const h = await fixture()
    const id = randomUUID()
    const first = await h.spawn('shared', id)
    expect(first.status).toBe(200)
    expect(await h.spawn('shared', id)).toEqual(first)
    const child = first.body.session
    expect(child).toMatchObject({ parentSessionId: h.parent.id, backend: 'codex', workspaceId: 'w' })
    await vi.waitFor(() => expect(h.sent.get(child.id)).toHaveLength(1))
    expect(h.sent.get(child.id)![0]).toContain('Review source.txt')
    expect(service.sessionEvents(h.db, child.id)[0]).toMatchObject({
      delegation: { kind: 'instruction', parentSessionId: h.parent.id }
    })
    h.finish(child.id)
    await vi.waitFor(() =>
      expect(h.controller.status(h.parent.id, child.id).assignments[0]!.state).toBe('returned')
    )
    expect(
      (await h.request({ operation: 'send', id: randomUUID(), to: child.id, text: 'Review again' })).status
    ).toBe(200)
    await vi.waitFor(() => expect(h.sent.get(child.id)).toHaveLength(2))
    expect(service.listSessions(h.db, 'w').find((s) => s.id === child.id)?.closedAt).toBeNull()
  })

  it('rejects siblings, nesting, forged sender fields, and changed retry content', async () => {
    const h = await fixture()
    const id = randomUUID()
    const { body } = await h.spawn('shared', id)
    const child = body.session.id
    await service.sendTurn(h.db, h.other.id, 'Independent work')
    expect(
      (await h.request({ operation: 'send', id: randomUUID(), to: child, text: 'Take over' }, h.other.id))
        .status
    ).toBe(403)
    expect(
      (
        await h.request(
          {
            operation: 'spawn',
            id: randomUUID(),
            backend: 'codex',
            model: 'test',
            effort: 'high',
            title: 'Nested',
            workspace: 'shared',
            text: 'work'
          },
          child
        )
      ).status
    ).toBe(403)
    expect(
      (await h.request({ operation: 'send', id: randomUUID(), to: child, text: 'work', from: h.other.id }))
        .status
    ).toBe(400)
    expect(
      (
        await h.request({
          operation: 'spawn',
          id,
          backend: 'codex',
          model: 'test',
          effort: 'high',
          title: 'Changed',
          workspace: 'shared',
          text: 'different'
        })
      ).status
    ).toBe(409)
  })

  it('rejects direct human controls while allowing transcript inspection', async () => {
    const h = await fixture()
    const child = (await h.spawn()).body.session.id
    await expect(service.sendTurn(h.db, child, 'Human takeover')).rejects.toThrow(/parent/i)
    await expect(service.steerTurn(h.db, child, 'Human takeover')).rejects.toThrow(/parent/i)
    await expect(service.cancelTurn(h.db, child)).rejects.toThrow(/parent/i)
    expect(() => service.closeSessionRow(h.db, child)).toThrow(/parent/i)
    await expect(
      service.forkSession(h.db, {
        workspaceId: 'w',
        sourceSessionId: child,
        backend: 'codex',
        model: 'test',
        effort: 'high'
      })
    ).rejects.toThrow(/parent/i)
    expect(() => service.sessionEvents(h.db, child)).not.toThrow()
  })

  it('returns a result once and wakes an idle parent without closing its child', async () => {
    const h = await fixture()
    const child = (await h.spawn()).body.session.id
    await vi.waitFor(() => expect(h.sent.get(child)).toHaveLength(1))
    h.finish(h.parent.id, 'Waiting for review')
    await vi.waitFor(() => expect(service.sessionActivity().bySession[h.parent.id]).toBeUndefined())
    h.finish(child)
    await vi.waitFor(() => expect(h.sent.get(h.parent.id)).toHaveLength(2))
    expect(h.sent.get(h.parent.id)![1]).toContain('Review complete')
    expect(
      service
        .sessionEvents(h.db, h.parent.id)
        .filter((e) => e.type === 'user.text' && e.delegation?.kind === 'result')
    ).toHaveLength(1)
    expect(service.listSessions(h.db, 'w').some((s) => s.id === child)).toBe(true)
  })

  it('holds child queues when the human stops the parent and rejects late ownership commands', async () => {
    const h = await fixture()
    const child = (await h.spawn()).body.session.id
    await vi.waitFor(() => expect(h.sent.get(child)).toHaveLength(1))
    await h.request({ operation: 'send', id: randomUUID(), to: child, text: 'Queued task' })
    await service.cancelTurn(h.db, h.parent.id)
    await vi.waitFor(() => expect(h.cancelled.has(child)).toBe(true))
    expect(h.sent.get(child)).toHaveLength(1)
    expect(service.sessionQueue(child)).toHaveLength(1)
    service.closeSessionRow(h.db, h.parent.id)
    expect(service.closedSessions(h.db, 'w').some((s) => s.id === child)).toBe(true)
    expect(h.controller.environment(h.parent.id)).toEqual({})
    expect(service.sessionQueue(child)).toEqual([])
  })

  it('rechecks access before queued assignments execute', async () => {
    const h = await fixture()
    const child = (await h.spawn()).body.session.id
    await vi.waitFor(() => expect(h.sent.get(child)).toHaveLength(1))
    await h.request({ operation: 'send', id: randomUUID(), to: child, text: 'Queued task' })
    h.revoke()
    h.finish(child)
    await vi.waitFor(() => expect(service.sessionActivity().bySession[child]).toBeUndefined())
    expect(h.sent.get(child)).toHaveLength(1)
    expect(service.sessionQueue(child)).toHaveLength(1)
  })

  it('seeds isolated work from current files without moving the parent HEAD or index', async () => {
    const h = await fixture()
    await writeFile(path.join(h.root, 'source.txt'), 'staged\n')
    await git(h.root, ['add', 'source.txt'])
    await writeFile(path.join(h.root, 'source.txt'), 'unstaged\n')
    await writeFile(path.join(h.root, 'new.bin'), Buffer.from([0, 1, 255]))
    await writeFile(path.join(h.root, '.gitignore'), 'ignored.txt\n.context/\nsecrets.enc\n')
    await writeFile(path.join(h.root, 'ignored.txt'), 'ignored')
    const head = await git(h.root, ['rev-parse', 'HEAD'])
    const index = await git(h.root, ['diff', '--cached'])
    const response = await h.spawn('isolated')
    expect(response.status, JSON.stringify(response.body)).toBe(200)
    const workspace = response.body.workspace
    expect(workspace.id).not.toBe('w')
    expect(await readFile(path.join(workspace.worktreePath, 'source.txt'), 'utf8')).toBe('unstaged\n')
    expect(await readFile(path.join(workspace.worktreePath, 'new.bin'))).toEqual(Buffer.from([0, 1, 255]))
    await expect(readFile(path.join(workspace.worktreePath, 'ignored.txt'))).rejects.toThrow()
    expect(await git(h.root, ['rev-parse', 'HEAD'])).toBe(head)
    expect(await git(h.root, ['diff', '--cached'])).toBe(index)
    await writeFile(path.join(workspace.worktreePath, 'source.txt'), 'child edit\n')
    expect(await readFile(path.join(h.root, 'source.txt'), 'utf8')).toBe('unstaged\n')
  })
})
