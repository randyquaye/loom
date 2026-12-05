import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { migrate } from '../src/main/db/migrations'
import { m024 } from '../src/main/db/migrations/024_reviews'
import { createReviewService } from '../src/main/review/service'

const git = vi.hoisted(() => ({
  captureReviewSnapshot: vi.fn(),
  readReviewDiff: vi.fn(),
  deleteReviewSnapshots: vi.fn()
}))
vi.mock('../src/main/review/git', () => git)
const base = { commit: 'base-commit', tree: 'base-tree' }
const target = { commit: 'target-commit', tree: 'target-tree' }
let db: Database.Database
function event(session = 's', text = 'message') {
  const seq = (
    db.prepare('SELECT COALESCE(MAX(seq),0)+1 n FROM events WHERE session_id=?').get(session) as { n: number }
  ).n
  db.prepare('INSERT INTO events(session_id,seq,ts,type,payload) VALUES(?,?,?,?,?)').run(
    session,
    seq,
    1,
    'text.done',
    JSON.stringify({ type: 'text.done', turnId: 'provider-turn', text })
  )
  return seq
}
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((r) => {
    resolve = r
  })
  return { promise, resolve }
}
beforeEach(() => {
  vi.resetAllMocks()
  db = new Database(':memory:')
  db.pragma('foreign_keys = ON')
  migrate(db)
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='reviews'").get()) m024.up(db)
  db.prepare('INSERT INTO projects(id,name,repo_path,created_at) VALUES(?,?,?,?)').run(
    'p',
    'project',
    '/repo',
    1
  )
  for (const id of ['w', 'other']) {
    db.prepare(
      'INSERT INTO workspaces(id,project_id,name,branch,worktree_path,created_at) VALUES(?,?,?,?,?,?)'
    ).run(id, 'p', id, id, `/${id}`, 1)
    db.prepare(
      'INSERT INTO sessions(id,workspace_id,backend,model,effort,title,created_at) VALUES(?,?,?,?,?,?,?)'
    ).run(id === 'w' ? 's' : 'other-s', id, 'codex', 'model', 'high', 'title', 1)
  }
  git.captureReviewSnapshot.mockImplementation(async (_path, _id, side) => (side === 'base' ? base : target))
  git.readReviewDiff.mockResolvedValue('saved diff')
  git.deleteReviewSnapshots.mockResolvedValue(undefined)
})
afterEach(() => db.close())

describe('manual review intervals', () => {
  it.each(['begin', 'finish', 'remove'] as const)(
    'reserves teardown before waiting for delayed %s',
    async (operation) => {
      const service = createReviewService(db)
      const existing = operation === 'begin' ? null : await service.begin('w', 's')
      const snapshot = deferred<typeof base>()
      const deletion = deferred<void>()
      if (operation === 'remove') git.deleteReviewSnapshots.mockReturnValueOnce(deletion.promise)
      else git.captureReviewSnapshot.mockReturnValueOnce(snapshot.promise)
      const active = operation === 'begin' ? service.begin('w', 's') : service[operation]('w', existing!.id)
      const id = service.list('w')[0]!.id
      let prepared = false
      const preparing = service.prepareWorkspaceRemoval('w').then((release) => {
        prepared = true
        return release
      })
      await Promise.resolve()
      expect(prepared).toBe(false)
      await expect(createReviewService(db).begin('w', 's')).rejects.toThrow(/remov/i)
      await expect(service.finish('w', id)).rejects.toThrow(/remov/i)
      await expect(service.remove('w', id)).rejects.toThrow(/remov/i)
      await expect(service.prepareWorkspaceRemoval('w')).rejects.toThrow(/remov/i)
      if (operation === 'remove') deletion.resolve()
      else snapshot.resolve(base)
      await active
      const release = await preparing
      expect(git.deleteReviewSnapshots).toHaveBeenCalledWith('/w', id)
      // Teardown retains its reservation until the caller finishes deleting the workspace.
      await expect(service.begin('w', 's')).rejects.toThrow(/remov/i)
      db.prepare('DELETE FROM workspaces WHERE id=?').run('w')
      release()
      release()
    }
  )
  it('preserves sibling ownership and retry metadata after partially successful cleanup', async () => {
    const service = createReviewService(db)
    const first = await service.begin('w', 's')
    await service.finish('w', first.id)
    const second = await service.begin('w', 's')
    await service.finish('w', second.id)
    const sibling = await service.begin('other', 'other-s')
    git.deleteReviewSnapshots.mockImplementation(async (_path, id) => {
      if (id === second.id) throw new Error('cleanup unavailable')
    })
    await expect(service.prepareWorkspaceRemoval('w')).rejects.toThrow(/cleanup unavailable/)
    expect(
      service
        .list('w')
        .map((c) => c.id)
        .sort()
    ).toEqual([first.id, second.id].sort())
    expect(service.list('w').every((c) => c.status !== 'complete' && c.error?.includes('cleanup'))).toBe(true)
    expect(service.list('other')[0]).toEqual(sibling)
    expect((await service.read('w', second.id)).unavailable).toMatch(/cleanup/i)
    expect(
      git.deleteReviewSnapshots.mock.calls.every(([path, id]) => path === '/w' && id !== sibling.id)
    ).toBe(true)
    // Failure releases the reservation; another cleanup can retry every owned ID.
    git.deleteReviewSnapshots.mockResolvedValue(undefined)
    const release = await service.prepareWorkspaceRemoval('w')
    expect(service.list('w').every((c) => c.base === null && c.target === null)).toBe(true)
    release()
    const next = await service.begin('w', 's')
    expect(next.status).toBe('recording')
  })
  it('cleans a failed delayed begin before permitting workspace teardown', async () => {
    const service = createReviewService(db)
    const gate = deferred<typeof base>()
    git.captureReviewSnapshot.mockReturnValueOnce(gate.promise)
    const active = service.begin('w', 's')
    const id = service.list('w')[0]!.id
    const preparing = service.prepareWorkspaceRemoval('w')
    event()
    gate.resolve(base)
    expect((await active).status).toBe('failed')
    const release = await preparing
    expect(git.deleteReviewSnapshots).toHaveBeenCalledWith('/w', id)
    release()
  })
  it('permits unsupported workspaces with no captures and rejects unknown cleanup targets', async () => {
    const service = createReviewService(db)
    db.exec(
      "UPDATE workspaces SET runtime='container',checkout='clone',archived=1,state='error' WHERE id='w'"
    )
    const release = await service.prepareWorkspaceRemoval('w')
    expect(git.deleteReviewSnapshots).not.toHaveBeenCalled()
    release()
    await expect(service.prepareWorkspaceRemoval('missing')).rejects.toThrow(/unknown workspace/i)
  })
  it('cleans snapshots if the owning session disappears during a boundary', async () => {
    const service = createReviewService(db)
    const gate = deferred<typeof base>()
    git.captureReviewSnapshot.mockReturnValueOnce(gate.promise)
    const pending = service.begin('w', 's')
    const id = service.list('w')[0]!.id
    db.prepare('DELETE FROM sessions WHERE id=?').run('s')
    gate.resolve(base)
    await expect(pending).rejects.toThrow()
    expect(git.deleteReviewSnapshots).toHaveBeenCalledWith('/w', id)
  })
  it('waits for baseline, freezes finish evidence, and leaves ordinary sessions unchanged', async () => {
    event()
    const sessions = db.prepare('SELECT * FROM sessions').all()
    const gate = deferred<typeof base>()
    git.captureReviewSnapshot.mockReturnValueOnce(gate.promise)
    const service = createReviewService(db)
    const pending = service.begin('w', 's')
    expect(service.list('w')[0]?.base).toBeNull()
    gate.resolve(base)
    const capture = await pending
    expect(capture).toMatchObject({ base, startSeq: 1, status: 'recording' })
    event('s', 'inside')
    const finished = await service.finish('w', capture.id)
    event('s', 'later')
    const detail = await service.read('w', capture.id)
    expect(finished).toMatchObject({ target, endSeq: 2, status: 'complete' })
    expect(detail.events.map((e) => e.seq)).toEqual([2])
    expect(detail.diff).toBe('saved diff')
    expect(git.readReviewDiff).toHaveBeenCalledWith('/w', base, target)
    expect(db.prepare('SELECT * FROM sessions').all()).toEqual(sessions)
    expect((db.prepare('SELECT COUNT(*) n FROM events').get() as { n: number }).n).toBe(3)
  })
  it('rejects cross-workspace operations and invalid local workspace states', async () => {
    const service = createReviewService(db)
    await expect(service.begin('w', 'other-s')).rejects.toThrow()
    const capture = await service.begin('w', 's')
    for (const operation of ['read', 'finish', 'remove'] as const)
      await expect(service[operation]('other', capture.id)).rejects.toThrow()
    await service.remove('w', capture.id)
    for (const assignment of ["runtime='container'", "checkout='clone'", "state='creating'", 'archived=1']) {
      db.exec(
        `UPDATE workspaces SET runtime='machine',checkout='worktree',state='ready',archived=0 WHERE id='w'`
      )
      db.exec(`UPDATE workspaces SET ${assignment} WHERE id='w'`)
      await expect(service.begin('w', 's')).rejects.toThrow()
    }
    expect(() => service.list('missing')).toThrow()
  })
  it('rejects duplicate pending boundaries and removal during a boundary', async () => {
    const service = createReviewService(db)
    const gate = deferred<typeof base>()
    git.captureReviewSnapshot.mockReturnValueOnce(gate.promise)
    const pending = service.begin('w', 's')
    const id = service.list('w')[0]!.id
    await expect(service.begin('w', 's')).rejects.toThrow()
    await expect(service.finish('w', id)).rejects.toThrow()
    await expect(service.remove('w', id)).rejects.toThrow()
    expect(createReviewService(db)).toBe(service)
    gate.resolve(base)
    await pending
    const endGate = deferred<typeof target>()
    git.captureReviewSnapshot.mockReturnValueOnce(endGate.promise)
    const finishing = service.finish('w', id)
    await expect(service.finish('w', id)).rejects.toThrow()
    await expect(service.remove('w', id)).rejects.toThrow()
    endGate.resolve(target)
    await finishing
    await expect(service.finish('w', id)).rejects.toThrow()
  })
  it('fails crossed baselines including another session, and cleans orphan snapshots', async () => {
    const service = createReviewService(db)
    const gate = deferred<typeof base>()
    git.captureReviewSnapshot.mockReturnValueOnce(gate.promise)
    const pending = service.begin('w', 's')
    db.prepare(
      'INSERT INTO sessions(id,workspace_id,backend,model,effort,title,created_at) VALUES(?,?,?,?,?,?,?)'
    ).run('second', 'w', 'codex', 'm', 'high', 'second', 1)
    event('second')
    gate.resolve(base)
    const failed = await pending
    expect(failed.status).toBe('failed')
    expect(failed.error).toMatch(/activity/i)
    expect(git.deleteReviewSnapshots).toHaveBeenCalledWith('/w', failed.id)
    event()
    expect((await service.read('w', failed.id)).events).toEqual([])
  })
  it('rejects busy boundaries and honestly records snapshot failures and absent objects', async () => {
    let busy = true
    const service = createReviewService(db, { isWorkspaceBusy: () => busy })
    await expect(service.begin('w', 's')).rejects.toThrow(/busy/i)
    busy = false
    const capture = await service.begin('w', 's')
    busy = true
    await expect(service.finish('w', capture.id)).rejects.toThrow(/busy/i)
    busy = false
    git.captureReviewSnapshot.mockRejectedValueOnce(new Error('snapshot failed'))
    const failed = await service.finish('w', capture.id)
    expect(failed).toMatchObject({ status: 'failed', target: null })
    const partial = await service.read('w', capture.id)
    expect(partial.diff).toBeNull()
    expect(partial.unavailable).toBeTruthy()
    const second = await service.begin('w', 's')
    await service.finish('w', second.id)
    git.readReviewDiff.mockRejectedValueOnce(new Error('missing object'))
    expect(await service.read('w', second.id)).toMatchObject({
      diff: null,
      unavailable: expect.stringContaining('missing object')
    })
  })
  it('recovers persisted open recordings once per fresh database lifecycle and freezes evidence', async () => {
    const service = createReviewService(db)
    const capture = await service.begin('w', 's')
    event()
    // SQLite serialization provides a fresh connection containing the persisted capture.
    const fresh = new Database(db.serialize())
    try {
      const recovered = createReviewService(fresh)
      expect(recovered.list('w')[0]).toMatchObject({ id: capture.id, status: 'interrupted', endSeq: 1 })
      fresh
        .prepare('INSERT INTO events(session_id,seq,ts,type,payload) VALUES(?,?,?,?,?)')
        .run('s', 2, 2, 'text.done', JSON.stringify({ type: 'text.done', turnId: 't', text: 'later' }))
      expect((await recovered.read('w', capture.id)).events.map((e) => e.seq)).toEqual([1])
      expect(createReviewService(fresh)).toBe(recovered)
    } finally {
      fresh.close()
    }
  })
  it('reports corrupt or deleted evidence instead of treating partial records as complete', async () => {
    const service = createReviewService(db)
    const capture = await service.begin('w', 's')
    event()
    event()
    await service.finish('w', capture.id)
    db.prepare("UPDATE events SET payload='{}' WHERE session_id='s' AND seq=1").run()
    db.prepare("DELETE FROM events WHERE session_id='s' AND seq=2").run()
    const detail = await service.read('w', capture.id)
    expect(detail.events).toEqual([])
    expect(detail.unavailable).toMatch(/evidence/i)
  })
  it('records baseline failure and rejects activity crossing the final boundary', async () => {
    const service = createReviewService(db)
    git.captureReviewSnapshot.mockRejectedValueOnce(new Error('baseline unavailable'))
    const failed = await service.begin('w', 's')
    expect(failed).toMatchObject({ status: 'failed', base: null, endSeq: 0 })
    expect(git.deleteReviewSnapshots).toHaveBeenCalledWith('/w', failed.id)
    const capture = await service.begin('w', 's')
    const gate = deferred<typeof target>()
    git.captureReviewSnapshot.mockReturnValueOnce(gate.promise)
    const pending = service.finish('w', capture.id)
    event()
    gate.resolve(target)
    expect(await pending).toMatchObject({ status: 'failed', target: null, endSeq: 1 })
  })
})
