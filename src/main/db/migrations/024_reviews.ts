import type { Migration } from './index'

export const m024: Migration = {
  name: '024_reviews',
  up(db) {
    db.exec(`
      CREATE TABLE reviews (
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
      CREATE UNIQUE INDEX reviews_active_workspace ON reviews(workspace_id) WHERE status='recording';
      CREATE INDEX reviews_workspace ON reviews(workspace_id, started_at);
    `)
  }
}
