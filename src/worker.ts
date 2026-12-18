// Worker: scheduler lease, scan/edit/rebuild job execution and startup recovery.
import { type Ctx, scanSource, rebuild, purgeUnconfigured } from './indexer.ts'
import { executeOperation, pendingOperations, expireRetained } from './edits.ts'
import { ignoredSet } from './ignore.ts'
import { acquireLease, claim, enqueue, finish, failOrRetry, heartbeat, WORKER_ID } from './jobs.ts'

export function scheduleDueScans(ctx: Ctx) {
  const interval = ctx.config.sources.scan.interval_seconds * 1000
  const ignored = ignoredSet(ctx.db) // ignored projects are not rescanned; their last index is kept for a quick restore
  for (const s of ctx.config.sources.sources.filter(s => s.enabled && !ignored.has(s.project))) {
    const st = ctx.db.prepare('SELECT last_attempt FROM source_state WHERE source=?').get(s.id) as any
    if (!st?.last_attempt || Date.now() - Date.parse(st.last_attempt) >= interval) enqueue(ctx.db, 'scan', { source: s.id }, `scan:${s.id}`)
  }
}

export async function runJob(ctx: Ctx, j: any) {
  const hb = setInterval(() => heartbeat(ctx.db, j.id), 30_000)
  try {
    let receipt: any
    if (j.kind === 'scan') receipt = await scanSource(ctx, j.payload.source)
    else if (j.kind === 'rebuild') receipt = await rebuild(ctx, { scratch: !!j.payload.scratch })
    else if (j.kind === 'edit') receipt = { phase: await executeOperation(ctx, j.payload.operation) }
    else throw new Error(`unknown job kind ${j.kind}`)
    if (j.kind === 'scan' && receipt.status === 'failed') failOrRetry(ctx.db, j, receipt)
    else if (j.kind === 'edit' && receipt.phase === 'locked') ctx.db.prepare("UPDATE jobs SET state='queued', due_at=? WHERE id=?").run(new Date(Date.now() + 2000).toISOString(), j.id)
    else finish(ctx.db, j.id, receipt)
    return receipt
  } catch (e: any) {
    failOrRetry(ctx.db, j, { error: String(e?.message ?? e).slice(0, 300) })
  } finally { clearInterval(hb) }
}

// Folder scans do their file work synchronously, so a run of due scans would hold the event loop for their total
// duration. Yielding between jobs lets a web process that runs the worker (HERMENEUT_EMBEDDED_WORKER=1) answer
// requests between scans instead of after all of them.
const yieldToLoop = () => new Promise<void>(r => setImmediate(r))

/** Run every currently due job to completion (used by tests, CLI and the embedded worker). */
export async function drain(ctx: Ctx, max = 1000) {
  let n = 0
  for (let j = claim(ctx.db); j && n < max; j = claim(ctx.db), n++) { await runJob(ctx, j); await yieldToLoop() }
  return n
}

export function recover(ctx: Ctx) {
  for (const id of pendingOperations(ctx.db)) enqueue(ctx.db, 'edit', { operation: id }, `edit:${id}`)
}

export function startWorker(ctx: Ctx, opts: { tickMs?: number; concurrency?: number } = {}) {
  let stopped = false
  recover(ctx)
  const tick = async () => {
    if (stopped) return
    try {
      if (ctx.config.reload()) purgeUnconfigured(ctx)
      if (acquireLease(ctx.db, 'scheduler', WORKER_ID, 120_000)) scheduleDueScans(ctx)
      expireRetained(ctx.db)
      const workers = Array.from({ length: opts.concurrency ?? ctx.config.sources.scan.concurrency }, async () => { for (let j = claim(ctx.db); j && !stopped; j = claim(ctx.db)) { await runJob(ctx, j); await yieldToLoop() } })
      await Promise.all(workers)
    } catch (e: any) { console.error(JSON.stringify({ level: 'error', msg: 'worker tick failed', error: String(e?.message ?? e).slice(0, 200) })) }
    if (!stopped) timer = setTimeout(tick, opts.tickMs ?? 5000)
  }
  let timer = setTimeout(tick, 10)
  return () => { stopped = true; clearTimeout(timer) }
}
