import { randomUUID } from 'node:crypto'
import type Database from 'better-sqlite3'
import { agentEvent } from '../../shared/events'
import type { ReviewCapture, ReviewDetail } from '../../shared/review'
import { captureReviewSnapshot, deleteReviewSnapshots, readReviewDiff } from './git'

interface Options {
  isWorkspaceBusy?: (workspaceId: string) => boolean
}
interface Workspace {
  worktree_path: string
  state: string
  archived: number
  checkout: string
  runtime: string
  owner_id: string | null
}
interface Row {
  id: string
  workspace_id: string
  session_id: string
  started_at: number
  ended_at: number | null
  status: ReviewCapture['status']
  base_commit: string | null
  base_tree: string | null
  target_commit: string | null
  target_tree: string | null
  start_seq: number
  end_seq: number | null
  error: string | null
}
function capture(row: Row): ReviewCapture {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    sessionId: row.session_id,
    startedAt: row.started_at,
    endedAt: row.ended_at,
    status: row.status,
    base: row.base_commit && row.base_tree ? { commit: row.base_commit, tree: row.base_tree } : null,
    target:
      row.target_commit && row.target_tree ? { commit: row.target_commit, tree: row.target_tree } : null,
    startSeq: row.start_seq,
    endSeq: row.end_seq,
    error: row.error
  }
}
const instances = new WeakMap<Database.Database, { service: ReviewService; options: Options }>()
type ReviewService = ReturnType<typeof buildService>

/** One recovery pass per database connection/application lifetime. */
export function createReviewService(db: Database.Database, options: Options = {}): ReviewService {
  const existing = instances.get(db)
  if (existing) {
    if (options.isWorkspaceBusy) existing.options.isWorkspaceBusy = options.isWorkspaceBusy
    return existing.service
  }
  const settings = { ...options }
  const service = buildService(db, settings)
  instances.set(db, { service, options: settings })
  return service
}

function buildService(db: Database.Database, options: Options) {
  const pending = new Map<string, Promise<void>>()
  const removing = new Set<string>()
  const highWater = (sessionId: string) =>
    (
      db.prepare('SELECT COALESCE(MAX(seq),0) n FROM events WHERE session_id=?').get(sessionId) as {
        n: number
      }
    ).n
  // Event IDs form a workspace-wide receipt watermark, not a mutation clock.
  const workspaceWater = (workspaceId: string) =>
    (
      db
        .prepare(
          `SELECT COALESCE(MAX(e.id),0) n FROM events e JOIN sessions s ON s.id=e.session_id WHERE s.workspace_id=?`
        )
        .get(workspaceId) as { n: number }
    ).n
  db.transaction(() => {
    const open = db.prepare("SELECT * FROM reviews WHERE status='recording'").all() as Row[]
    for (const row of open)
      db.prepare(`UPDATE reviews SET status='interrupted', ended_at=?, end_seq=?, error=? WHERE id=?`).run(
        Date.now(),
        highWater(row.session_id),
        'Capture interrupted by application restart; interval evidence may be incomplete.',
        row.id
      )
  })()

  function workspace(workspaceId: string): Workspace {
    const row = db.prepare('SELECT * FROM workspaces WHERE id=?').get(workspaceId) as Workspace | undefined
    if (!row) throw new Error('Unknown workspace')
    if (
      row.archived ||
      row.state !== 'ready' ||
      row.runtime !== 'machine' ||
      row.checkout !== 'worktree' ||
      row.owner_id !== null
    )
      throw new Error('Review capture requires a ready local machine workspace with its own worktree')
    return row
  }
  function session(workspaceId: string, sessionId: string, requireOpen = false) {
    const row = db.prepare('SELECT workspace_id, closed_at FROM sessions WHERE id=?').get(sessionId) as
      { workspace_id: string; closed_at: number | null } | undefined
    if (!row || row.workspace_id !== workspaceId || (requireOpen && row.closed_at !== null))
      throw new Error('Session does not belong to this workspace or is closed')
  }
  function get(workspaceId: string, id: string): ReviewCapture {
    const row = db.prepare('SELECT * FROM reviews WHERE id=? AND workspace_id=?').get(id, workspaceId) as
      Row | undefined
    if (!row) throw new Error('Unknown review capture for this workspace')
    session(workspaceId, row.session_id)
    return capture(row)
  }
  function idle(workspaceId: string) {
    if (options.isWorkspaceBusy?.(workspaceId))
      throw new Error('Workspace is busy; review boundaries require idle agent sessions')
  }
  async function boundary<T>(workspaceId: string, action: () => Promise<T>): Promise<T> {
    if (removing.has(workspaceId)) throw new Error('Workspace removal is reserved')
    if (pending.has(workspaceId)) throw new Error('Review boundary operation already pending')
    let settled!: () => void
    pending.set(
      workspaceId,
      new Promise<void>((resolve) => {
        settled = resolve
      })
    )
    try {
      return await action()
    } finally {
      pending.delete(workspaceId)
      settled()
    }
  }
  async function fail(workspaceId: string, id: string, path: string, error: unknown) {
    // A concurrent session/workspace deletion may already have cascaded this row.
    const current = db.prepare('SELECT * FROM reviews WHERE id=? AND workspace_id=?').get(id, workspaceId) as
      Row | undefined
    if (current)
      db.prepare("UPDATE reviews SET status='failed', ended_at=?, end_seq=?, error=? WHERE id=?").run(
        Date.now(),
        highWater(current.session_id),
        String(error),
        id
      )
    try {
      await deleteReviewSnapshots(path, id)
    } catch (cleanupError) {
      db.prepare('UPDATE reviews SET error=error || ? WHERE id=?').run(
        `; snapshot cleanup failed: ${String(cleanupError)}`,
        id
      )
    }
    return get(workspaceId, id)
  }
  return {
    async prepareWorkspaceRemoval(workspaceId: string): Promise<() => void> {
      if (removing.has(workspaceId)) throw new Error('Workspace removal is already reserved')
      // Cleanup must also work for archived, remote, and unready workspaces with no captures.
      if (!db.prepare('SELECT 1 FROM workspaces WHERE id=?').get(workspaceId))
        throw new Error('Unknown workspace')
      removing.add(workspaceId)
      let released = false
      const release = () => {
        if (released) return
        released = true
        removing.delete(workspaceId)
      }
      try {
        // This signal always resolves, including failed boundaries and their cleanup attempts.
        await pending.get(workspaceId)
        const ws = db.prepare('SELECT worktree_path FROM workspaces WHERE id=?').get(workspaceId) as
          { worktree_path: string } | undefined
        if (!ws) throw new Error('Unknown workspace')
        const rows = db
          .prepare('SELECT * FROM reviews WHERE workspace_id=? ORDER BY started_at,id')
          .all(workspaceId) as Row[]
        // Retain every ownership row until the caller's actual workspace deletion succeeds.
        db.transaction(() => {
          for (const row of rows)
            db.prepare(
              `UPDATE reviews SET status='failed',
            ended_at=COALESCE(ended_at,?),end_seq=COALESCE(end_seq,?),error=? WHERE id=? AND workspace_id=?`
            ).run(
              Date.now(),
              highWater(row.session_id),
              'Workspace removal cleanup pending; retained snapshots may be unavailable.',
              row.id,
              workspaceId
            )
        })()
        for (const row of rows) {
          try {
            await deleteReviewSnapshots(ws.worktree_path, row.id)
            db.prepare(
              `UPDATE reviews SET base_commit=NULL,base_tree=NULL,target_commit=NULL,target_tree=NULL,
              error=? WHERE id=? AND workspace_id=?`
            ).run('Snapshots unavailable: workspace removal cleanup completed.', row.id, workspaceId)
          } catch (error) {
            db.prepare('UPDATE reviews SET error=? WHERE id=? AND workspace_id=?').run(
              `Workspace removal snapshot cleanup failed; snapshots may be partially unavailable: ${String(error)}`,
              row.id,
              workspaceId
            )
            throw error
          }
        }
        return release
      } catch (error) {
        release()
        throw error
      }
    },
    async begin(workspaceId: string, sessionId: string): Promise<ReviewCapture> {
      return boundary(workspaceId, async () => {
        const ws = workspace(workspaceId)
        session(workspaceId, sessionId, true)
        idle(workspaceId)
        if (db.prepare("SELECT 1 FROM reviews WHERE workspace_id=? AND status='recording'").get(workspaceId))
          throw new Error('Workspace already has an active review capture')
        const id = randomUUID()
        const startSeq = highWater(sessionId)
        const water = workspaceWater(workspaceId)
        db.prepare(
          `INSERT INTO reviews(id,workspace_id,session_id,started_at,status,start_seq)
          VALUES(?,?,?,?,'recording',?)`
        ).run(id, workspaceId, sessionId, Date.now(), startSeq)
        try {
          const base = await captureReviewSnapshot(ws.worktree_path, id, 'base')
          workspace(workspaceId)
          session(workspaceId, sessionId, true)
          idle(workspaceId)
          if (water !== workspaceWater(workspaceId) || startSeq !== highWater(sessionId))
            throw new Error('Workspace activity crossed the baseline capture boundary')
          db.prepare('UPDATE reviews SET base_commit=?,base_tree=? WHERE id=?').run(
            base.commit,
            base.tree,
            id
          )
          return get(workspaceId, id)
        } catch (error) {
          return fail(workspaceId, id, ws.worktree_path, error)
        }
      })
    },
    async finish(workspaceId: string, id: string): Promise<ReviewCapture> {
      return boundary(workspaceId, async () => {
        const ws = workspace(workspaceId)
        const current = get(workspaceId, id)
        if (current.status !== 'recording' || !current.base)
          throw new Error('Review is not an active recording with a baseline')
        idle(workspaceId)
        const endSeq = highWater(current.sessionId)
        const water = workspaceWater(workspaceId)
        try {
          const target = await captureReviewSnapshot(ws.worktree_path, id, 'target')
          workspace(workspaceId)
          idle(workspaceId)
          if (water !== workspaceWater(workspaceId))
            throw new Error('Workspace activity crossed the final capture boundary')
          db.prepare(
            `UPDATE reviews SET target_commit=?,target_tree=?,status='complete',ended_at=?,end_seq=? WHERE id=?`
          ).run(target.commit, target.tree, Date.now(), endSeq, id)
          return get(workspaceId, id)
        } catch (error) {
          return fail(workspaceId, id, ws.worktree_path, error)
        }
      })
    },
    list(workspaceId: string): ReviewCapture[] {
      workspace(workspaceId)
      return (
        db
          .prepare('SELECT * FROM reviews WHERE workspace_id=? ORDER BY started_at DESC,id')
          .all(workspaceId) as Row[]
      ).map(capture)
    },
    async read(workspaceId: string, id: string): Promise<ReviewDetail> {
      const ws = workspace(workspaceId)
      const current = get(workspaceId, id)
      // Open captures have no frozen end; do not manufacture a moving evidence window.
      const rows = db
        .prepare('SELECT seq,payload FROM events WHERE session_id=? AND seq>? AND seq<=? ORDER BY seq')
        .all(current.sessionId, current.startSeq, current.endSeq ?? current.startSeq) as {
        seq: number
        payload: string
      }[]
      const events: ReviewDetail['events'] = []
      let unavailable: string | null =
        rows.length !== (current.endSeq ?? current.startSeq) - current.startSeq
          ? 'Some stored event evidence is missing'
          : current.error
      for (const row of rows) {
        try {
          events.push({ seq: row.seq, event: agentEvent.parse(JSON.parse(row.payload)) })
        } catch {
          unavailable = 'Some stored event evidence is corrupt or unavailable'
        }
      }
      let diff: string | null = null
      if (!current.base || !current.target)
        unavailable = current.error ?? 'Capture endpoints unavailable; interval is incomplete'
      else {
        try {
          diff = await readReviewDiff(ws.worktree_path, current.base, current.target)
        } catch (error) {
          unavailable = `Saved diff unavailable: ${String(error)}`
        }
      }
      return { capture: current, diff, events, unavailable }
    },
    async remove(workspaceId: string, id: string): Promise<void> {
      return boundary(workspaceId, async () => {
        const ws = workspace(workspaceId)
        get(workspaceId, id)
        await deleteReviewSnapshots(ws.worktree_path, id)
        db.prepare('DELETE FROM reviews WHERE id=? AND workspace_id=?').run(id, workspaceId)
      })
    }
  }
}
