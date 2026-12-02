import type { Migration } from './index'

export const m024: Migration = {
  name: '024_coordinator_sessions',
  up(db) {
    db.exec('ALTER TABLE workspaces ADD COLUMN coordinator_sessions INTEGER NOT NULL DEFAULT 0')
  }
}
