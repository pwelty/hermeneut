// A22 benchmark on generated, clearly labeled non-private fixture documents.
//   npm run bench -- [--docs 50000] [--sources 100] [--bytes 2000]
// Reports hardware, corpus size, cold scan duration, peak RSS and warm search latency percentiles.
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync } from 'node:fs'
import { tmpdir, cpus, totalmem, platform, arch } from 'node:os'
import { join } from 'node:path'
import { ConfigStore } from '../src/config.ts'
import { openDatabase } from '../src/db.ts'
import { scanSource } from '../src/indexer.ts'
import { search } from '../src/search.ts'

const arg = (k: string, d: number) => { const i = process.argv.indexOf('--' + k); return i > 0 ? Number(process.argv[i + 1]) : d }
const DOCS = arg('docs', 50000), SOURCES = arg('sources', 100), BYTES = arg('bytes', 2000)
const root = realpathSync(mkdtempSync(join(tmpdir(), 'hermeneut-bench-')))
const words = 'archive beacon cipher delta ember fjord glacier harbor island jungle kernel lantern meadow nebula orchard prairie quartz river summit tundra umbra valley willow xenon yonder zephyr deploy runbook install verify procedure backup restore migrate review incident'.split(' ')
let seed = 42; const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648
const para = (n: number) => { let s = ''; while (s.length < n) s += words[Math.floor(rnd() * words.length)] + (rnd() < 0.1 ? '. ' : ' '); return s }
let totalBytes = 0
const t0 = Date.now()
const perSource = Math.ceil(DOCS / SOURCES)
const projects: string[] = []
for (let s = 0; s < SOURCES; s++) {
  const dir = join(root, 'src', `s${s}`)
  for (let d = 0; d < perSource && s * perSource + d < DOCS; d++) {
    const sub = join(dir, `d${d % 20}`); mkdirSync(sub, { recursive: true })
    const text = `---\ntitle: Fixture ${s}-${d} ${words[d % words.length]}\ntags: [${words[(s + d) % words.length]}, fixture]\n---\n# Fixture document ${s}-${d}\n\n${para(BYTES)}\n`
    writeFileSync(join(sub, `doc-${d}.md`), text); totalBytes += text.length
  }
  projects.push(`  - id: p${s}\n    label: Fixture project ${s}\n    sources:\n      - id: s${s}\n        label: Fixture source ${s}\n        kind: folder\n        root: ${dir}\n        include: ['**/*.md']\n        formats: [markdown]\n`)
}
mkdirSync(join(root, 'config'))
writeFileSync(join(root, 'config', 'sources.yaml'), `schema_version: 1\nworkspace: bench\nprojects:\n${projects.join('')}`)
writeFileSync(join(root, 'config', 'views.yaml'), 'schema_version: 1\nworkspace: bench\ndefault_theme: library-light\nthemes: [library-light]\n')
const genMs = Date.now() - t0
const config = new ConfigStore(join(root, 'config'), ['library-light'], { testMode: true })
const db = openDatabase(join(root, 'bench.sqlite'))
const ctx = { db, config, dataDir: root, testMode: true }
const sample = setInterval(() => {}, 1000)
const s0 = Date.now()
for (const s of config.sources.sources) await scanSource(ctx, s.id)
const scanMs = Date.now() - s0
const r0 = Date.now(); for (const s of config.sources.sources) await scanSource(ctx, s.id); const rescanMs = Date.now() - r0
const sources = config.sources.sources.map(s => s.id)
const queries = ['deploy', '"deploy runbook"', 'glacier OR summit', 'harbor -island', 'migr*', 'Fixture 42-7', 'backup restore verify', 'incident review', 'nonexistentword', 'doc-17.md']
const lat: number[] = []
const one = (q: string, page = 1) => search(db, { q, filters: {}, sort: 'relevance', page, page_size: 25, sources })
for (const q of queries) one(q) // warm-up
for (let round = 0; round < 20; round++) for (const q of queries) { const t = performance.now(); one(q, 1 + (round % 3)); lat.push(performance.now() - t) }
const filtered: number[] = []
for (let i = 0; i < 50; i++) { const t = performance.now(); search(db, { q: 'deploy', filters: { tags: ['summit'], projects: ['p3', 'p7', 'p11'] }, sort: 'relevance', page: 1, page_size: 25, sources }); filtered.push(performance.now() - t) }
clearInterval(sample)
const pct = (a: number[], p: number) => { const s = [...a].sort((x, y) => x - y); return +s[Math.min(s.length - 1, Math.floor(p * s.length))].toFixed(1) }
const docs = Number((db.prepare('SELECT count(*) n FROM documents').get() as any).n)
console.log(JSON.stringify({
  label: 'generated non-private fixture corpus', hardware: { platform: platform(), arch: arch(), cpus: cpus().length, cpu_model: cpus()[0]?.model, memory_gib: +(totalmem() / 2 ** 30).toFixed(1) }, node: process.version,
  corpus: { sources: SOURCES, documents_indexed: docs, text_mib: +(totalBytes / 2 ** 20).toFixed(1), generate_ms: genMs },
  scan: { cold_full_ms: scanMs, warm_unchanged_rescan_ms: rescanMs, peak_rss_mib: +(process.resourceUsage().maxRSS / 1024).toFixed(0) },
  search_ms: { queries: lat.length, p50: pct(lat, 0.5), p95: pct(lat, 0.95), max: pct(lat, 1), filtered_p95: pct(filtered, 0.95) },
}, null, 2))
db.close(); rmSync(root, { recursive: true, force: true })
