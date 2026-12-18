// Responsiveness while scanning: the same scan and search workload against the same build, once with the embedded
// worker (HERMENEUT_EMBEDDED_WORKER=1) and once with a separate `npm run worker` (=0). One indexer per trial, a
// disposable database and a generated, clearly labeled non-private corpus each time; nothing live is touched.
//   npm run stall -- [--docs 9000] [--sources 60] [--bytes 3000] [--seconds 150] [--churn 0.01] [--mode both|embedded|separate]
// Probes /health/ready, /metrics and an API search every 250 ms and reports time to first byte (p50/p95/max),
// probes slower than the 5 s healthcheck timeout, the web process's event-loop stalls (from /metrics), scans
// completed, and system I/O pressure (/proc/pressure/io, when the kernel has it).
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir, cpus } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn, type ChildProcess } from 'node:child_process'
import { request } from 'node:http'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const arg = (k: string, d: string) => { const i = process.argv.indexOf('--' + k); return i > 0 ? process.argv[i + 1] : d }
const DOCS = Number(arg('docs', '9000')), SOURCES = Number(arg('sources', '60')), BYTES = Number(arg('bytes', '3000'))
const SECONDS = Number(arg('seconds', '150')), CHURN = Number(arg('churn', '0.01')), MODE = arg('mode', 'both')
const words = 'archive beacon cipher delta ember fjord glacier harbor island jungle kernel lantern meadow nebula orchard prairie quartz river summit tundra umbra valley willow xenon yonder zephyr deploy runbook install verify procedure backup restore migrate review incident'.split(' ')
let seed = 42; const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648
const para = (n: number) => { let s = ''; while (s.length < n) s += words[Math.floor(rnd() * words.length)] + (rnd() < 0.1 ? '. ' : ' '); return s }
const doc = (s: number, d: number, v = 0) => `---\ntitle: Fixture ${s}-${d} ${words[d % words.length]}\ntags: [${words[(s + d) % words.length]}, fixture]\n---\n# Fixture document ${s}-${d} v${v}\n\n${para(BYTES)}\n`
const pct = (a: number[], p: number) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); return +s[Math.min(s.length - 1, Math.floor(p * s.length))].toFixed(1) }
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
const psi = () => { try { return Number(/some avg10=\S+ avg60=\S+ avg300=\S+ total=(\d+)/.exec(readFileSync('/proc/pressure/io', 'utf8'))![1]) } catch { return null } }

/** GET with time to first byte; a probe that takes longer than `timeout` counts as a timeout. */
function probe(port: number, path: string, headers: Record<string, string>, timeout = 9500): Promise<{ ttfb: number; status: number; timedOut: boolean; body: string }> {
  return new Promise(resolve => {
    const t0 = performance.now(); let ttfb = 0
    const req = request({ host: '127.0.0.1', port, path, headers, timeout }, res => {
      ttfb = performance.now() - t0; let body = ''
      res.on('data', d => { body += d }); res.on('end', () => resolve({ ttfb, status: res.statusCode ?? 0, timedOut: false, body }))
    })
    req.on('timeout', () => { req.destroy(); resolve({ ttfb: performance.now() - t0, status: 0, timedOut: true, body: '' }) })
    req.on('error', () => resolve({ ttfb: performance.now() - t0, status: 0, timedOut: false, body: '' }))
    req.end()
  })
}

async function trial(mode: 'embedded' | 'separate', port: number) {
  seed = 42
  const root = realpathSync(mkdtempSync(join(tmpdir(), `hermeneut-stall-${mode}-`)))
  const projects: string[] = [], files: [number, number, string][] = []
  const perSource = Math.ceil(DOCS / SOURCES)
  for (let s = 0; s < SOURCES; s++) {
    const dir = join(root, 'corpus', `s${s}`)
    for (let d = 0; d < perSource && s * perSource + d < DOCS; d++) {
      const sub = join(dir, `d${d % 20}`); mkdirSync(sub, { recursive: true })
      const f = join(sub, `doc-${d}.md`); writeFileSync(f, doc(s, d)); files.push([s, d, f])
    }
    projects.push(`  - id: p${s}\n    label: Fixture project ${s}\n    sources:\n      - id: s${s}\n        label: Fixture source ${s}\n        kind: folder\n        root: ${dir}\n        include: ['**/*.md']\n        formats: [markdown]\n`)
  }
  const cfg = join(root, 'config'), data = join(root, 'var'); mkdirSync(cfg); mkdirSync(data)
  // The shortest allowed interval, so a short trial sees several full scan cycles.
  writeFileSync(join(cfg, 'sources.yaml'), `schema_version: 1\nworkspace: stall\nscan:\n  interval_seconds: 30\nprojects:\n${projects.join('')}`)
  writeFileSync(join(cfg, 'views.yaml'), 'schema_version: 1\nworkspace: stall\ndefault_theme: library-light\nthemes: [library-light]\n')
  writeFileSync(join(root, 'metrics.token'), 'stall-metrics-token\n')
  const identity = 'fixture@example.invalid'
  const env = { ...process.env, HERMENEUT_CONFIG_DIR: cfg, HERMENEUT_DATA_DIR: data, HERMENEUT_AUTH_MODE: 'dev', HERMENEUT_DEV_IDENTITY: identity, HERMENEUT_HOST: '127.0.0.1', HERMENEUT_PORT: String(port), HERMENEUT_BUILD_SHA: 'stall-trial', HERMENEUT_METRICS_TOKEN_FILE: join(root, 'metrics.token'), NODE_NO_WARNINGS: '1' }
  // Grant the dev identity read access, then index once so the trial measures steady-state rescans like a running install.
  const setup = `
    const { runtime } = await import(${JSON.stringify(join(ROOT, 'src/runtime.ts'))})
    const { bootstrap, grantSet, principalForIdentity } = await import(${JSON.stringify(join(ROOT, 'src/auth.ts'))})
    const { scanSource } = await import(${JSON.stringify(join(ROOT, 'src/indexer.ts'))})
    const { ctx } = runtime()
    bootstrap(ctx.db, 'stall', ${JSON.stringify(identity)}, 'stall trial')
    const a = principalForIdentity(ctx.db, 'stall', ${JSON.stringify(identity)})
    for (const s of ctx.config.sources.sources) { grantSet(ctx.db, a, 'stall', ${JSON.stringify(identity)}, s.id, 'read'); await scanSource(ctx, s.id) }
    console.log(ctx.db.prepare('SELECT count(*) n FROM documents').get().n)`
  const c0 = Date.now()
  const indexed = await new Promise<string>((res, rej) => { const p = spawn(process.execPath, ['--input-type=module', '-e', setup], { env, stdio: ['ignore', 'pipe', 'inherit'] }); let o = ''; p.stdout.on('data', d => { o += d }); p.on('exit', c => c === 0 ? res(o.trim()) : rej(new Error('setup failed'))) })
  const coldMs = Date.now() - c0

  const kids: ChildProcess[] = []
  kids.push(spawn(process.execPath, ['--disable-warning=ExperimentalWarning', join(ROOT, 'src/server.ts')], { env: { ...env, HERMENEUT_EMBEDDED_WORKER: mode === 'embedded' ? '1' : '0' }, stdio: ['ignore', 'ignore', 'inherit'] }))
  if (mode === 'separate') kids.push(spawn(process.execPath, ['--disable-warning=ExperimentalWarning', join(ROOT, 'src/cli.ts'), 'worker'], { env, stdio: ['ignore', 'ignore', 'inherit'] }))
  for (let i = 0; i < 100 && (await probe(port, '/health/live', {}, 1000)).status !== 200; i++) await sleep(100)

  const auth = { Authorization: 'Bearer stall-metrics-token' }
  const queries = ['deploy', 'glacier summit', 'harbor -island', 'migr*', 'incident review']
  const lat: Record<string, number[]> = { ready: [], metrics: [], search: [] }
  const timeouts: Record<string, number> = { ready: 0, metrics: 0, search: 0 }
  const over5s: Record<string, number> = { ready: 0, metrics: 0, search: 0 }
  const stalls: number[] = [], slow: string[] = []; let searchResults = ''
  const psi0 = psi(), t0 = Date.now()
  let stop = false, churned = 0
  // Churn: rewrite a share of the corpus every 10 s, so rescans also parse and publish changed documents.
  const churn = (async () => { let v = 1; while (!stop) { await sleep(10_000); if (stop) break; for (let i = 0; i < files.length * CHURN; i++) { const [s, d, f] = files[Math.floor(rnd() * files.length)]; writeFileSync(f, doc(s, d, v)); churned++ } v++ } })()
  const loop = async (name: string, path: () => string, h: Record<string, string>, after?: (b: string) => void) => {
    while (Date.now() - t0 < SECONDS * 1000) {
      const r = await probe(port, path(), h)
      if (r.timedOut) timeouts[name]++; else lat[name].push(r.ttfb)
      if (r.ttfb > 5000) over5s[name]++
      if (r.ttfb > 1000) slow.push(`${((Date.now() - t0) / 1000).toFixed(1)}s ${name} ${Math.round(r.ttfb)}ms`)
      if (r.status === 200 && after) after(r.body)
      await sleep(250)
    }
  }
  let qi = 0
  await Promise.all([
    loop('ready', () => '/health/ready', {}),
    loop('metrics', () => '/metrics', auth, b => { const m = /^hermeneut_event_loop_stall_seconds (\S+)/m.exec(b); if (m) { const v = Number(m[1]) * 1000; if (v > 1000 && v !== stalls.at(-1)) slow.push(`${((Date.now() - t0) / 1000).toFixed(1)}s web loop stalled ${Math.round(v)}ms`); stalls.push(v) } }),
    loop('search', () => `/api/v1/search?q=${encodeURIComponent(queries[qi++ % queries.length])}`, {}, b => { if (!searchResults) searchResults = b }),
  ])
  stop = true; await churn
  const psi1 = psi()
  // Freshness and backlog at the end, read from the trial's own database.
  const end = await probe(port, '/metrics', auth)
  const g = (n: string) => Number(new RegExp(`^${n}(?:\\{[^}]*\\})? (\\S+)`, 'm').exec(end.body)?.[1] ?? NaN)
  const scans = await new Promise<string>(res => { const p = spawn(process.execPath, ['--input-type=module', '-e', `const { DatabaseSync } = await import('node:sqlite'); const db = new DatabaseSync(${JSON.stringify(join(data, 'hermeneut.sqlite'))}, { readOnly: true }); const r = db.prepare("SELECT count(*) n, sum(indexed) i, avg((julianday(finished_at)-julianday(started_at))*86400000) ms, max((julianday(finished_at)-julianday(started_at))*86400000) mx FROM scan_runs WHERE started_at >= ?").get(${JSON.stringify(new Date(t0).toISOString())}); console.log(JSON.stringify(r))`], { stdio: ['ignore', 'pipe', 'inherit'] }); let o = ''; p.stdout.on('data', d => { o += d }); p.on('exit', () => res(o.trim())) })
  for (const k of kids) k.kill('SIGTERM')
  await sleep(500)
  rmSync(root, { recursive: true, force: true })
  const summary = (n: string) => ({ probes: lat[n].length + timeouts[n], p50_ms: pct(lat[n], 0.5), p95_ms: pct(lat[n], 0.95), max_ms: pct(lat[n], 1), over_5s: over5s[n], timeouts_9_5s: timeouts[n] })
  const sc = JSON.parse(scans || '{}')
  return {
    mode, corpus: { documents: Number(indexed), sources: SOURCES, cold_index_ms: coldMs }, seconds: SECONDS, churned_writes: churned,
    ready: summary('ready'), metrics: summary('metrics'), search: summary('search'),
    web_worst_event_loop_stall_ms: pct(stalls, 1),
    scans: { completed: sc.n, documents_reindexed: sc.i, avg_ms: Math.round(sc.ms), max_ms: Math.round(sc.mx) },
    end_state: { queue_oldest_age_s: g('hermeneut_queue_oldest_age_seconds'), oldest_success_age_s: g('hermeneut_scan_success_oldest_age_seconds') },
    sources_by_status: Object.fromEntries([...end.body.matchAll(/^hermeneut_sources\{status="(\w+)"\} (\d+)/gm)].map(m => [m[1], Number(m[2])])),
    io_pressure_some_ms: psi0 !== null && psi1 !== null ? Math.round((psi1 - psi0) / 1000) : null,
    slow_probes: slow.slice(0, 30),
    search_sample_hits: (() => { try { return JSON.parse(searchResults).total ?? JSON.parse(searchResults).results?.length ?? null } catch { return null } })(),
  }
}

if (!existsSync(join(ROOT, 'node_modules'))) throw new Error('Run npm ci first')
const out: any[] = []
if (MODE !== 'separate') out.push(await trial('embedded', 3901))
if (MODE !== 'embedded') out.push(await trial('separate', 3902))
console.log(JSON.stringify({ label: 'generated non-private fixture corpus', cpus: cpus().length, node: process.version, trials: out }, null, 2))
