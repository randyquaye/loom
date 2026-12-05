import type { Migration } from './index'

export const m025: Migration = {
  name: '025_reviews',
  up(db) {
    // Prototype databases recorded 024_reviews; adopt their table and rows unchanged.
    db.exec(`
      CREATE TABLE IF NOT EXISTS reviews (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        started_at INTEGER NOT NULL,
        ended_at INTEGER,
        status TEXT NOT NULL CHECK(status IN ('recording','complete','interrupted','failed')),
        base_commit TEXT,
        base_tree TEXT,
        target_commit TEXT,
        target_tree TEXT,
        start_seq INTEGER NOT NULL,
        end_seq INTEGER,
        error TEXT
      );
      CREATE UNIQUE INDEX IF NOT EXISTS reviews_active_workspace ON reviews(workspace_id) WHERE status='recording';
      CREATE INDEX IF NOT EXISTS reviews_workspace ON reviews(workspace_id, started_at);
    `)
  }
}
