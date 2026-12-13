import type { Migration } from './index'

export const m028: Migration = {
  name: '028_project_ticket_plans',
  up(db) {
    db.exec(`
      ALTER TABLE delivery_project_tickets RENAME TO delivery_project_tickets_old;
      CREATE TABLE delivery_project_tickets (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES delivery_projects(id) ON DELETE CASCADE,
        workspace_id TEXT REFERENCES workspaces(id) ON DELETE SET NULL,
        session_id TEXT UNIQUE REFERENCES sessions(id) ON DELETE SET NULL,
        after_id TEXT REFERENCES delivery_project_tickets(id) ON DELETE SET NULL,
        digest TEXT NOT NULL,
        text TEXT NOT NULL,
        criteria TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('backlog','todo','queued','running','returned','failed','accepted')),
        prompt_id TEXT,
        turn_id TEXT,
        result TEXT,
        evidence TEXT,
        notified INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );
      INSERT INTO delivery_project_tickets SELECT * FROM delivery_project_tickets_old;
      DROP TABLE delivery_project_tickets_old;
      CREATE INDEX idx_delivery_project_tickets_project ON delivery_project_tickets(project_id, created_at);
      CREATE UNIQUE INDEX delivery_project_workspace_writer ON delivery_project_tickets(workspace_id)
        WHERE state IN ('queued','running');
    `)
  }
}
