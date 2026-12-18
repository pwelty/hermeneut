// Prometheus metrics for machines: GET /metrics with `Authorization: Bearer <token>`, the token read from
// HERMENEUT_METRICS_TOKEN_FILE on every request (so it can be rotated without a restart). No token file: 404.
// Labels are bounded: fixed status words and response classes, never people, paths, queries or document text.
import { readFileSync, statSync } from 'node:fs'
import { timingSafeEqual, createHash } from 'node:crypto'
import { type Ctx, sourceStatus } from './indexer.ts'
import { workerHeartbeat, queueAge } from './jobs.ts'

const STATUSES = ['fresh', 'stale', 'degraded', 'unavailable', 'never_scanned', 'disabled'] as const
const requests = new Map<string, number>()
// How long this process's event loop was blocked: while it is, no request (readiness, metrics, search) is answered.
// A 50 ms tick notes how late it fires; the gauge is the worst lateness in the last minute, so a scrape after the stall
// still sees it.
const STALL_TICK = 50, STALL_WINDOW = 60_000
const stalls: [number, number][] = []
let lastTick = performance.now()
setInterval(() => {
  const t = performance.now(), late = t - lastTick - STALL_TICK
  lastTick = t
  if (late > STALL_TICK) stalls.push([Date.now(), late])
  while (stalls.length && stalls[0][0] < Date.now() - STALL_WINDOW) stalls.shift()
}, STALL_TICK).unref()
/** Worst event-loop stall in the last minute, in milliseconds. */
export function worstStallMs() { const since = Date.now() - STALL_WINDOW; return stalls.reduce((m, [at, ms]) => (at >= since ? Math.max(m, ms) : m), 0) }

/** Count one HTTP response by class (2xx…5xx). */
export function countResponse(status: number) {
  const k = `${Math.floor(status / 100)}xx`
  requests.set(k, (requests.get(k) ?? 0) + 1)
}

/** 'ok' when the bearer matches the configured token, 'disabled' when no token file is configured. */
export function metricsAccess(authorization: string | undefined): 'ok' | 'denied' | 'disabled' {
  const file = process.env.HERMENEUT_METRICS_TOKEN_FILE
  if (!file) return 'disabled'
  let want = ''
  try { want = readFileSync(file, 'utf8').trim() } catch { return 'denied' }
  const got = /^Bearer (\S+)$/.exec(authorization ?? '')?.[1] ?? ''
  if (!want || !got) return 'denied'
  const h = (s: string) => createHash('sha256').update(s).digest()
  return timingSafeEqual(h(want), h(got)) ? 'ok' : 'denied'
}

const age = (iso: string | null | undefined, nowMs: number) => (iso ? Math.max(0, (nowMs - Date.parse(iso)) / 1000) : -1)

export function renderMetrics(ctx: Ctx, buildSha: string): string {
  const nowMs = Date.now()
  const lines: string[] = []
  const metric = (name: string, type: string, help: string, samples: [string, number][]) => {
    lines.push(`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`)
    for (const [labels, v] of samples) lines.push(`${name}${labels} ${Number.isFinite(v) ? v : -1}`)
  }
  metric('hermeneut_build_info', 'gauge', 'Build revision of the running image.', [[`{sha="${(buildSha || 'unknown').replace(/[^0-9a-zA-Z._-]/g, '')}"}`, 1]])
  let dbOk = 1
  try { ctx.db.prepare('SELECT 1 FROM schema_migrations LIMIT 1').get() } catch { dbOk = 0 }
  metric('hermeneut_database_up', 'gauge', '1 when the SQLite database answers and is migrated.', [['', dbOk]])
  if (dbOk) {
    const hb = workerHeartbeat(ctx.db)
    metric('hermeneut_worker_heartbeat_age_seconds', 'gauge', 'Seconds since the scan scheduler last renewed its lease (-1: never).', [['', age(hb?.heartbeat, nowMs)]])
    metric('hermeneut_queue_oldest_age_seconds', 'gauge', 'Age of the oldest due job still queued (0: none waiting).', [['', queueAge(ctx.db) / 1000]])
    const counts = Object.fromEntries(STATUSES.map(s => [s, 0])) as Record<string, number>
    let oldestSuccess = 0, neverSucceeded = 0
    for (const s of ctx.config.sources.sources) {
      const st = sourceStatus(ctx, s.id)
      counts[st.status in counts ? st.status : 'unavailable']++
      if (!s.enabled || st.status === 'disabled') continue // includes admin-ignored projects
      const a = age(st.state?.last_success, nowMs)
      if (a < 0) neverSucceeded++; else oldestSuccess = Math.max(oldestSuccess, a)
    }
    metric('hermeneut_sources', 'gauge', 'Configured sources by scan status.', STATUSES.map(s => [`{status="${s}"}`, counts[s]]))
    metric('hermeneut_sources_never_succeeded', 'gauge', 'Enabled sources with no successful scan yet.', [['', neverSucceeded]])
    metric('hermeneut_scan_success_oldest_age_seconds', 'gauge', 'Seconds since the least recently successful enabled source last scanned.', [['', oldestSuccess]])
    metric('hermeneut_documents', 'gauge', 'Documents in the search index.', [['', Number((ctx.db.prepare('SELECT count(*) n FROM documents').get() as any).n)]])
  }
  const stamp = process.env.HERMENEUT_MIRROR_STAMP
  if (stamp) {
    let a = -1
    try { a = Math.max(0, (nowMs - statSync(stamp).mtimeMs) / 1000) } catch { }
    metric('hermeneut_mirror_last_sync_age_seconds', 'gauge', 'Seconds since the copier last finished a full copy of the projects share (-1: never).', [['', a]])
  }
  metric('hermeneut_event_loop_stall_seconds', 'gauge', 'Longest time in the last minute that the web process could not answer requests.', [['', +(worstStallMs() / 1000).toFixed(3)]])
  metric('hermeneut_http_responses_total', 'counter', 'HTTP responses by status class since start.', ['2xx', '3xx', '4xx', '5xx'].map(k => [`{class="${k}"}`, requests.get(k) ?? 0]))
  return lines.join('\n') + '\n'
}
