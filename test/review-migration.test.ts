import Database from 'better-sqlite3'
import { expect, it } from 'vitest'
import { m001 } from '../src/main/db/migrations/001_init'
import { m002 } from '../src/main/db/migrations/002_cascade'
import { m003 } from '../src/main/db/migrations/003_workspace_runtime'
import { m004 } from '../src/main/db/migrations/004_project_prompts'
import { m005 } from '../src/main/db/migrations/005_diff_comments'
import { m006 } from '../src/main/db/migrations/006_workspace_auto_named'
import { m007 } from '../src/main/db/migrations/007_session_instructions'
import { m008 } from '../src/main/db/migrations/008_session_read'
import { m009 } from '../src/main/db/migrations/009_workspace_placement'
import { m010 } from '../src/main/db/migrations/010_session_durability'
import { m011 } from '../src/main/db/migrations/011_owners'
import { m012 } from '../src/main/db/migrations/012_sign_in'
import { m013 } from '../src/main/db/migrations/013_pending_deliveries'
import { m014 } from '../src/main/db/migrations/014_workspace_power'
import { m015 } from '../src/main/db/migrations/015_notifications'
import { m016 } from '../src/main/db/migrations/016_agent_modes'
import { m017 } from '../src/main/db/migrations/017_organization'
import { m018 } from '../src/main/db/migrations/018_bots'
import { m019 } from '../src/main/db/migrations/019_mobile_sign_ins'
import { m020 } from '../src/main/db/migrations/020_subscriptions'
import { m021 } from '../src/main/db/migrations/021_workspace_branches'
import { m022 } from '../src/main/db/migrations/022_peer_messages'
import { m023 } from '../src/main/db/migrations/023_subagent_sessions'
import { m024 as coordinator } from '../src/main/db/migrations/024_coordinator_sessions'
import { m025 as captures } from '../src/main/db/migrations/025_reviews'

function existingDatabase(prototype: boolean) {
  const db = new Database(':memory:')
  db.pragma('foreign_keys = ON')
  db.exec('CREATE TABLE _migrations(name TEXT PRIMARY KEY, applied_at INTEGER NOT NULL)')
  const previous = [
    m001,
    m002,
    m003,
    m004,
    m005,
    m006,
    m007,
    m008,
    m009,
    m010,
    m011,
    m012,
    m013,
    m014,
    m015,
    m016,
    m017,
    m018,
    m019,
    m020,
    m021,
    m022,
    m023
  ]
  for (const migration of [...previous, prototype ? captures : coordinator]) {
    migration.up(db)
    db.prepare('INSERT INTO _migrations VALUES (?,1)').run(
      prototype && migration === captures ? '024_reviews' : migration.name
    )
  }
  db.exec(`
    INSERT INTO projects(id,name,repo_path,created_at) VALUES('p','Existing project','/repo',1);
    INSERT INTO workspaces(id,project_id,name,branch,worktree_path,created_at)
      VALUES('w','p','Existing workspace','feature','/workspace',2);
    INSERT INTO sessions(id,workspace_id,backend,model,effort,title,created_at)
      VALUES('s','w','codex','model','high','Existing session',3);
    INSERT INTO events(session_id,seq,ts,type,payload) VALUES('s',1,4,'text.done','{"text":"saved"}');
  `)
  return db
}
function saveCapture(db: Database.Database) {
  db.exec(`INSERT INTO reviews(id,workspace_id,session_id,started_at,ended_at,status,base_commit,base_tree,target_commit,target_tree,start_seq,end_seq)
    VALUES('capture','w','s',5,6,'complete','base','base-tree','target','target-tree',0,1)`)
}
it('preserves saved prototype captures and existing sessions across repeated startup migration', async () => {
  const db = existingDatabase(true)
  try {
    saveCapture(db)
    const capturesBefore = db.prepare('SELECT * FROM reviews').all()
    const sessionsBefore = db.prepare('SELECT * FROM sessions').all()
    const eventsBefore = db.prepare('SELECT * FROM events').all()
    // The renumbered migration must adopt the prototype table without recreating it.
    expect(() => captures.up(db)).not.toThrow()
    const { migrate } = await import('../src/main/db/migrations')
    migrate(db)
    migrate(db)
    expect(db.prepare('SELECT * FROM reviews').all()).toEqual(capturesBefore)
    expect(db.prepare('SELECT * FROM sessions').all()).toEqual(sessionsBefore)
    expect(db.prepare('SELECT * FROM events').all()).toEqual(eventsBefore)
    expect(db.prepare('SELECT coordinator_sessions FROM workspaces').get()).toEqual({
      coordinator_sessions: 0
    })
    expect(
      db
        .prepare(
          "SELECT name FROM _migrations WHERE name IN ('024_reviews','024_coordinator_sessions','025_reviews') ORDER BY name"
        )
        .all()
    ).toEqual([{ name: '024_coordinator_sessions' }, { name: '024_reviews' }, { name: '025_reviews' }])
  } finally {
    db.close()
  }
})
it('preserves released coordinator settings and session evidence while adding capture storage', async () => {
  const db = existingDatabase(false)
  try {
    db.exec("UPDATE workspaces SET coordinator_sessions=1 WHERE id='w'")
    const sessionsBefore = db.prepare('SELECT * FROM sessions').all()
    const eventsBefore = db.prepare('SELECT * FROM events').all()
    const { migrate } = await import('../src/main/db/migrations')
    migrate(db)
    saveCapture(db)
    const capturesBefore = db.prepare('SELECT * FROM reviews').all()
    migrate(db)
    migrate(db)
    expect(db.prepare('SELECT * FROM reviews').all()).toEqual(capturesBefore)
    expect(db.prepare('SELECT * FROM sessions').all()).toEqual(sessionsBefore)
    expect(db.prepare('SELECT * FROM events').all()).toEqual(eventsBefore)
    expect(db.prepare('SELECT coordinator_sessions FROM workspaces').get()).toEqual({
      coordinator_sessions: 1
    })
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
  } finally {
    db.close()
  }
})
