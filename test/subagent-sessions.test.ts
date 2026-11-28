import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { openDb } from '../src/main/db'
import { git } from '../src/main/git/run'
import { registerBackend } from '../src/main/agents/registry'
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

async function fixture() {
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
  const cancelled = new Set<string>()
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
        return {
          send: async (text) => {
            sent.get(sessionId)!.push(text)
          },
          steer: async (text) => {
            sent.get(sessionId)!.push(text)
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
      }
    })
  const parent = service.createSession(db, {
    workspaceId: 'w',
    backend: 'claude',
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
  const spawn = (workspace = 'shared', id = randomUUID()) =>
    request({
      operation: 'spawn',
      id,
      backend: 'codex',
      model: 'test',
      effort: 'high',
      title: 'Review',
      text: 'Review source.txt',
      workspace
    })
  const finish = (id: string, text = 'Review complete') => {
    streams.get(id)!.push({ type: 'turn.started', turnId: 'finish', at: Date.now() })
    streams.get(id)!.push({ type: 'text.done', turnId: 'finish', text })
    streams.get(id)!.push({ type: 'turn.done', turnId: 'finish', stopReason: 'end' })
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
    streams,
    cancelled,
    revoke: () => {
      admitted = false
    }
  }
}

describe('owned subagent sessions', () => {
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
