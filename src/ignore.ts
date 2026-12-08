// Ignored projects: an admin can hide a whole project from search, navigation and scheduled scans without
// writing anything into the project (sources are read-only). The choice lives in Hermeneut's own database,
// is audited, and is reversed by restoring the project. Documents already indexed are kept, so a restore is instant.
import { type DB, now } from './db.ts'

export interface IgnoredProject { project: string; ignored_by: string; ignored_at: string }

export function ignoredProjects(db: DB): IgnoredProject[] {
  return db.prepare('SELECT project, ignored_by, ignored_at FROM ignored_projects ORDER BY project').all() as any[]
}
export function ignoredSet(db: DB): Set<string> {
  return new Set((db.prepare('SELECT project FROM ignored_projects').all() as any[]).map(r => r.project))
}
export function isIgnored(db: DB, project: string) {
  return !!db.prepare('SELECT 1 FROM ignored_projects WHERE project=?').get(project)
}
const audit = (db: DB, by: string, action: string, detail: object) =>
  db.prepare('INSERT INTO audit(at,administrator,action,detail) VALUES(?,?,?,?)').run(now(), by, action, JSON.stringify(detail))

/** Returns false when the project was already ignored. */
export function ignoreProject(db: DB, by: string, project: string) {
  const r = db.prepare('INSERT OR IGNORE INTO ignored_projects VALUES(?,?,?)').run(project, by, now())
  if (Number(r.changes)) audit(db, by, 'project.ignore', { project })
  return Number(r.changes) > 0
}
/** Returns false when the project was not ignored. */
export function restoreProject(db: DB, by: string, project: string) {
  const r = db.prepare('DELETE FROM ignored_projects WHERE project=?').run(project)
  if (Number(r.changes)) audit(db, by, 'project.restore', { project })
  return Number(r.changes) > 0
}
