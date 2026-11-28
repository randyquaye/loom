import type { Migration } from './index'

export const m023: Migration = {
  name: '023_subagent_sessions',
  up(db) {
    db.exec(`
      ALTER TABLE sessions ADD COLUMN parent_session_id TEXT REFERENCES sessions(id) ON DELETE CASCADE;
      ALTER TABLE sessions ADD COLUMN delegation_paused INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE sessions ADD COLUMN delegation_continuations INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE sessions ADD COLUMN runtime_instruction_snapshot TEXT;
      CREATE INDEX idx_sessions_parent ON sessions(parent_session_id);
      CREATE TABLE subagent_requests (
        id TEXT PRIMARY KEY,
        parent_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        child_id TEXT NOT NULL,
        operation TEXT NOT NULL,
        digest TEXT NOT NULL,
        root_id TEXT NOT NULL,
        state TEXT NOT NULL,
        response TEXT,
        result TEXT,
        notification_id TEXT,
        accepted_at INTEGER NOT NULL
      );
      CREATE INDEX idx_subagent_requests_child ON subagent_requests(child_id, accepted_at);
      CREATE TABLE subagent_outbox (
        id TEXT PRIMARY KEY,
        parent_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        payload TEXT NOT NULL
      );
    `)
  }
}
