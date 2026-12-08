// Durable jobs with leases/heartbeats, deduplicated scans and a single scheduler lease.
import { randomUUID } from 'node:crypto'
import { type DB, tx, now } from './db.ts'

export const WORKER_ID = `${process.pid}-${randomUUID().slice(0, 8)}`
const iso = (ms: number) => new Date(ms).toISOString()

export function acquireLease(db: DB, name: string, holder: string, ttlMs: number) {
  return tx(db, () => {
    const cur = db.prepare('SELECT * FROM leases WHERE name=?').get(name) as any
    if (cur && cur.holder !== holder && cur.until > now()) return false
    db.prepare('INSERT INTO leases VALUES(?,?,?,?) ON CONFLICT(name) DO UPDATE SET holder=excluded.holder, until=excluded.until, heartbeat=excluded.heartbeat').run(name, holder, iso(Date.now() + ttlMs), now())
    return true
  })
}
export function releaseLease(db: DB, name: string, holder: string) { db.prepare('DELETE FROM leases WHERE name=? AND holder=?').run(name, holder) }

export function enqueue(db: DB, kind: string, payload: object, dedupe?: string, dueMs = Date.now()) {
  if (dedupe) {
    const existing = db.prepare("SELECT id FROM jobs WHERE dedupe=? AND state IN ('queued','running')").get(dedupe) as any
    if (existing) return { id: Number(existing.id), deduplicated: true }
  }
  const r = db.prepare("INSERT INTO jobs(kind,dedupe,payload,state,due_at,created_at) VALUES(?,?,?,'queued',?,?)").run(kind, dedupe ?? null, JSON.stringify(payload), iso(dueMs), now())
  return { id: Number(r.lastInsertRowid), deduplicated: false }
}

/** Claim one due job (or one whose lease expired). */
export function claim(db: DB, worker = WORKER_ID, leaseMs = 120_000) {
  return tx(db, () => {
    const j = db.prepare("SELECT * FROM jobs WHERE (state='queued' AND due_at<=?) OR (state='running' AND lease_until<?) ORDER BY due_at, id LIMIT 1").get(now(), now()) as any
    if (!j) return null
    db.prepare("UPDATE jobs SET state='running', attempt=attempt+1, lease_until=?, worker=? WHERE id=?").run(iso(Date.now() + leaseMs), worker, j.id)
    return { ...j, payload: JSON.parse(j.payload), attempt: j.attempt + 1 }
  })
}
export function heartbeat(db: DB, id: number, leaseMs = 120_000) { db.prepare('UPDATE jobs SET lease_until=? WHERE id=?').run(iso(Date.now() + leaseMs), id) }
export function finish(db: DB, id: number, receipt: object) { db.prepare("UPDATE jobs SET state='done', receipt=?, lease_until=NULL WHERE id=?").run(JSON.stringify(receipt), id) }
const RETRY = [10_000, 60_000, 300_000]
export function failOrRetry(db: DB, job: any, receipt: object) {
  if (job.kind === 'scan' && job.attempt <= RETRY.length) db.prepare("UPDATE jobs SET state='queued', due_at=?, receipt=?, lease_until=NULL WHERE id=?").run(iso(Date.now() + RETRY[job.attempt - 1]), JSON.stringify(receipt), job.id)
  else db.prepare("UPDATE jobs SET state='failed', receipt=?, lease_until=NULL WHERE id=?").run(JSON.stringify(receipt), job.id)
}
export function job(db: DB, id: number) { const j = db.prepare('SELECT * FROM jobs WHERE id=?').get(id) as any; return j && { ...j, payload: JSON.parse(j.payload), receipt: j.receipt ? JSON.parse(j.receipt) : null } }
export function workerHeartbeat(db: DB) { return (db.prepare("SELECT heartbeat, holder FROM leases WHERE name='scheduler'").get() as any) ?? null }
export function queueAge(db: DB) { const r = db.prepare("SELECT min(due_at) d FROM jobs WHERE state='queued' AND due_at<=?").get(now()) as any; return r?.d ? Date.now() - Date.parse(r.d) : 0 }
