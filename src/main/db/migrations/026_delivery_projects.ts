import type { Migration } from './index'

export const m026: Migration = {
  name: '026_delivery_projects',
  up(db) {
    db.exec(`
      CREATE TABLE delivery_projects (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL CHECK (length(trim(name)) > 0),
        created_at INTEGER NOT NULL,
        coordinator_workspace_id TEXT UNIQUE REFERENCES workspaces(id) ON DELETE SET NULL
      );

      CREATE TABLE delivery_project_workspaces (
        project_id TEXT NOT NULL REFERENCES delivery_projects(id) ON DELETE CASCADE,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        linked_at INTEGER NOT NULL,
        PRIMARY KEY (project_id, workspace_id)
      );
      CREATE INDEX idx_delivery_project_workspaces_workspace ON delivery_project_workspaces(workspace_id);
    `)
  }
}
