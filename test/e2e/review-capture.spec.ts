import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { expect, test, _electron, type ElectronApplication } from '@playwright/test'
import { openDb } from '../../src/main/db'
import type { AgentEvent } from '../../src/shared/events'
import type { LoomApi } from '../../src/shared/ipc-contract'

// Evaluation callbacks run in the renderer; this test otherwise uses Node's globals.
declare const window: { loom: LoomApi }

test('capture IPC retains its diff and session evidence after later work and application restart', async () => {
  const profile = mkdtempSync(path.join(tmpdir(), 'loom-review-profile-'))
  const worktree = mkdtempSync(path.join(tmpdir(), 'loom-review-worktree-'))
  const git = (...args: string[]) => execFileSync('git', ['-C', worktree, ...args], { stdio: 'pipe' })
  git('init', '-q', '-b', 'main')
  git('config', 'user.name', 'Review fixture')
  git('config', 'user.email', 'review@example.com')
  git('config', 'commit.gpgsign', 'false')
  writeFileSync(path.join(worktree, 'limit.ts'), 'export const limit = 1\n')
  git('add', '.')
  git('commit', '-qm', 'Fixture baseline')
  const database = path.join(profile, 'loom.db')
  const db = openDb(database)
  db.prepare('INSERT INTO projects(id,name,repo_path,created_at) VALUES (?,?,?,1)').run(
    'review-project',
    'Review fixture',
    worktree
  )
  db.prepare(
    `INSERT INTO workspaces(id,project_id,name,branch,worktree_path,created_at,state)
     VALUES ('review-workspace','review-project','Review proof','main',?,1,'ready')`
  ).run(worktree)
  db.prepare(
    `INSERT INTO sessions(id,workspace_id,backend,model,effort,title,created_at)
     VALUES ('review-session','review-workspace','qwen','qwen3-max','medium','Captured session',1)`
  ).run()
  db.close()
  const appendEvents = (records: Array<{ seq: number; event: AgentEvent }>) => {
    const connection = openDb(database)
    try {
      const insert = connection.prepare(
        'INSERT INTO events(session_id,seq,ts,type,payload) VALUES (?,?,?,?,?)'
      )
      for (const { seq, event } of records)
        insert.run('review-session', seq, Date.now(), event.type, JSON.stringify(event))
    } finally {
      connection.close()
    }
  }
  const launch = () =>
    _electron.launch({
      args: [path.join(__dirname, '../../out/main/index.js'), `--user-data-dir=${profile}`],
      env: { ...process.env, LOOM_DATA_DIR: profile }
    })
  let app: ElectronApplication | undefined
  try {
    app = await launch()
    let win = await app.firstWindow()
    const capture = await win.evaluate(() => window.loom.reviews.begin('review-workspace', 'review-session'))
    expect(capture.status).toBe('recording')

    // Capture remains an internal prototype; retain real DB/Git/IPC coverage without its UI.
    writeFileSync(path.join(worktree, 'limit.ts'), 'export const limit = 3\n')
    appendEvents([
      { seq: 1, event: { type: 'user.text', turnId: 'fixture-turn', text: 'Limit attempts to three.' } },
      { seq: 2, event: { type: 'turn.started', turnId: 'fixture-turn', at: Date.now() } },
      {
        seq: 3,
        event: {
          type: 'tool.result',
          turnId: 'fixture-turn',
          callId: 'fixture-call',
          ok: true,
          output: 'Recorded fixture check output.'
        }
      },
      {
        seq: 4,
        event: { type: 'text.done', turnId: 'fixture-turn', text: 'The limit was updated to three.' }
      },
      { seq: 5, event: { type: 'turn.done', turnId: 'fixture-turn', stopReason: 'end', at: Date.now() } }
    ])
    await win.evaluate((id) => window.loom.reviews.finish('review-workspace', id), capture.id)
    const detail = await win.evaluate((id) => window.loom.reviews.read('review-workspace', id), capture.id)
    expect(detail.capture.status).toBe('complete')
    expect(detail.capture.startSeq).toBe(0)
    expect(detail.capture.endSeq).toBe(5)
    expect(detail.diff).toContain('+export const limit = 3')
    expect(detail.events.map(({ event }) => event)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: 'user.text', text: 'Limit attempts to three.' }),
        expect.objectContaining({ type: 'text.done', text: 'The limit was updated to three.' })
      ])
    )

    writeFileSync(path.join(worktree, 'limit.ts'), 'export const limit = 99\n')
    appendEvents([
      {
        seq: 6,
        event: { type: 'user.text', turnId: 'later-turn', text: 'Later work outside the saved review.' }
      },
      { seq: 7, event: { type: 'turn.done', turnId: 'later-turn', stopReason: 'end', at: Date.now() } }
    ])
    await app.close()
    app = await launch()
    win = await app.firstWindow()
    const captures = await win.evaluate(() => window.loom.reviews.list('review-workspace'))
    expect(captures.map(({ id }) => id)).toContain(capture.id)
    const restored = await win.evaluate((id) => window.loom.reviews.read('review-workspace', id), capture.id)
    expect(restored.capture).toEqual(detail.capture)
    expect(restored.diff).toBe(detail.diff)
    expect(restored.diff).not.toContain('limit = 99')
    expect(restored.events).toEqual(detail.events)
  } finally {
    await app?.close()
    rmSync(profile, { recursive: true, force: true })
    rmSync(worktree, { recursive: true, force: true })
  }
})
