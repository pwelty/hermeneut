// SQLite access: WAL, foreign keys, busy timeout and checksummed transactional migrations.
import { DatabaseSync } from 'node:sqlite'
import { readdirSync, readFileSync, mkdirSync, chmodSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { sha256 } from './config.ts'

const MIGRATIONS = join(dirname(fileURLToPath(import.meta.url)), '..', 'migrations')
export type DB = DatabaseSync

export function openDatabase(file: string): DB {
  if (file !== ':memory:') { mkdirSync(dirname(file), { recursive: true, mode: 0o700 }); try { chmodSync(dirname(file), 0o700) } catch { /* not owner */ } }
  const db = new DatabaseSync(file)
  db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000; PRAGMA synchronous=NORMAL;')
  migrate(db)
  return db
}

export function migrate(db: DB) {
  db.exec('CREATE TABLE IF NOT EXISTS schema_migrations(name TEXT PRIMARY KEY, checksum TEXT NOT NULL, applied_at TEXT NOT NULL)')
  const applied = new Map((db.prepare('SELECT name, checksum FROM schema_migrations').all() as any[]).map(r => [r.name, r.checksum]))
  for (const name of readdirSync(MIGRATIONS).filter(f => f.endsWith('.sql')).sort()) {
    const sql = readFileSync(join(MIGRATIONS, name), 'utf8')
    const sum = sha256(sql)
    if (applied.has(name)) {
      if (applied.get(name) !== sum) throw new Error(`Migration ${name} checksum changed after it was applied`)
      continue
    }
    tx(db, () => {
      db.exec(sql)
      db.prepare('INSERT INTO schema_migrations VALUES(?,?,?)').run(name, sum, new Date().toISOString())
    })
  }
}

export function tx<T>(db: DB, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE')
  try { const r = fn(); db.exec('COMMIT'); return r } catch (e) { try { db.exec('ROLLBACK') } catch { /* already rolled back */ } throw e }
}

export const now = () => new Date().toISOString()
