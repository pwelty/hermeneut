// Online backup (SQLite backup API, not a raw WAL copy) plus config/theme files, with a verified
// manifest; restore into an isolated directory and rebuild the derived index there.
import { backup as sqliteBackup, DatabaseSync } from 'node:sqlite'
import { mkdirSync, readFileSync, writeFileSync, copyFileSync, readdirSync, statSync, existsSync, cpSync, openSync, readSync, closeSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join, relative } from 'node:path'
import type { DB } from './db.ts'

/** SHA-256 of a file read in 1 MiB chunks, so hashing a large database doesn't need it all in memory. */
function sha256File(p: string) {
  const h = createHash('sha256'), buf = Buffer.allocUnsafe(1 << 20), fd = openSync(p, 'r')
  try { for (let n; (n = readSync(fd, buf, 0, buf.length, null)) > 0;) h.update(buf.subarray(0, n)) } finally { closeSync(fd) }
  return h.digest('hex')
}

function listFiles(dir: string): string[] {
  const out: string[] = []
  const walk = (d: string) => { for (const n of readdirSync(d)) { const p = join(d, n); statSync(p).isDirectory() ? walk(p) : out.push(p) } }
  if (existsSync(dir)) walk(dir)
  return out
}

export async function createBackup(db: DB, opts: { out: string; configDir: string; themesDir: string; buildSha?: string }) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const dir = join(opts.out, `hermeneut-${stamp}`)
  mkdirSync(join(dir, 'config'), { recursive: true, mode: 0o700 })
  const dbFile = join(dir, 'hermeneut.sqlite')
  await sqliteBackup(db, dbFile)
  const check = new DatabaseSync(dbFile, { readOnly: true })
  const integrity = (check.prepare('PRAGMA integrity_check').get() as any).integrity_check
  const pending = Number((check.prepare("SELECT count(*) n FROM operations WHERE phase NOT IN ('indexed','review_required','abandoned','cancelled_before_publication','published_before_revocation','validation_failed')").get() as any).n)
  check.close()
  if (integrity !== 'ok') throw new Error(`backup integrity check failed: ${integrity}`)
  for (const f of ['sources.yaml', 'views.yaml']) if (existsSync(join(opts.configDir, f))) copyFileSync(join(opts.configDir, f), join(dir, 'config', f))
  cpSync(opts.themesDir, join(dir, 'themes'), { recursive: true })
  const files = listFiles(dir).map(p => ({ path: relative(dir, p), bytes: statSync(p).size, sha256: sha256File(p) }))
  const manifest = { created_at: new Date().toISOString(), build_sha: opts.buildSha ?? null, integrity, unresolved_operations: pending, files }
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2))
  return { dir, manifest }
}

export function verifyBackup(dir: string) {
  const m = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8'))
  for (const f of m.files) if (sha256File(join(dir, f.path)) !== f.sha256) throw new Error(`checksum mismatch: ${f.path}`)
  return m
}

/** Restore a verified backup into an empty isolated directory: data in <into>/var, config in <into>/config. */
export function restoreBackup(dir: string, into: string) {
  verifyBackup(dir)
  if (existsSync(into) && readdirSync(into).length) throw new Error('restore target must be empty')
  mkdirSync(join(into, 'var', 'tmp'), { recursive: true, mode: 0o700 })
  copyFileSync(join(dir, 'hermeneut.sqlite'), join(into, 'var', 'hermeneut.sqlite'))
  cpSync(join(dir, 'config'), join(into, 'config'), { recursive: true })
  cpSync(join(dir, 'themes'), join(into, 'themes'), { recursive: true })
  return { dataDir: join(into, 'var'), configDir: join(into, 'config') }
}
