import type { Migration } from './index'

export const m029: Migration = {
  name: '029_project_retirement',
  up(db) {
    db.exec('ALTER TABLE delivery_projects ADD COLUMN retired_at INTEGER')
  }
}
