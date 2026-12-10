// Freshness: last-synced times per source and stale marking of documents not changed in HERMENEUT_STALE_DAYS.
import test from 'node:test'
import assert from 'node:assert/strict'
import { utimesSync } from 'node:fs'
import { join } from 'node:path'
import { makeFixture, scanAll } from './fixtures.ts'
import { createApp } from '../src/app.ts'
import { loadThemes } from '../src/ui/theme.ts'
import { docId } from '../src/indexer.ts'
import { ago, staleDays, staleBefore, spanLabel, isStale } from '../src/freshness.ts'

const E = 'editor@example.test'
const YEAR_AGO = new Date(Date.now() - 400 * 86_400_000)

test('freshness helpers: relative times, threshold parsing and the stale test', () => {
  const now = Date.parse('2026-12-10T12:00:00Z')
  assert.equal(ago('2026-12-10T11:59:50Z', now), 'just now')
  assert.equal(ago('2026-12-10T11:55:00Z', now), '5 minutes ago')
  assert.equal(ago('2026-12-10T09:00:00Z', now), '3 hours ago')
  assert.equal(ago('2026-12-09T10:00:00Z', now), 'yesterday')
  assert.equal(ago('2026-11-20T12:00:00Z', now), '20 days ago')
  assert.equal(ago('2026-06-01T12:00:00Z', now), '6 months ago')
  assert.equal(ago('2024-11-01T12:00:00Z', now), '2 years ago')
  assert.equal(ago(null, now), 'never')
  assert.equal(staleDays({}), 180)
  assert.equal(staleDays({ HERMENEUT_STALE_DAYS: ' 30 ' }), 30)
  assert.equal(staleDays({ HERMENEUT_STALE_DAYS: '0' }), 0)
  for (const bad of ['-1', 'six months', '1.5', '40000']) assert.throws(() => staleDays({ HERMENEUT_STALE_DAYS: bad }), /HERMENEUT_STALE_DAYS/)
  assert.equal(staleBefore(0), null)
  assert.equal(staleBefore(1, now), '2026-12-09T12:00:00.000Z')
  assert.equal(spanLabel(180), '6 months'); assert.equal(spanLabel(365), 'a year'); assert.equal(spanLabel(730), '2 years'); assert.equal(spanLabel(45), '45 days')
  assert.equal(isStale({ mtime: '2020-01-01T00:00:00Z' }, '2026-01-01T00:00:00Z'), true)
  assert.equal(isStale({ mtime: null }, '2026-01-01T00:00:00Z'), false) // Git documents: no per-file time, never stale
  assert.equal(isStale({ mtime: '2020-01-01T00:00:00Z' }, null), false)
})

test('stale documents are marked in results, filterable, counted per source, and the document page says when the folder last synced', async t => {
  const f = makeFixture(); t.after(f.cleanup)
  utimesSync(join(f.folder, 'nested/deep.md'), YEAR_AGO, YEAR_AGO)
  await scanAll(f.ctx)
  const deep = docId('alpha-notes', 'nested/deep.md'), todo = docId('alpha-notes', 'todo.md')

  // API: stale filter, fields on items, facet counts and per-source counts
  let r = await (await f.get('/api/v1/search?freshness=stale&page_size=100', f.tokens.agent)).json()
  assert.deepEqual(r.items.map((i: any) => i.id), [deep])
  assert.equal(r.items[0].stale, true); assert.ok(r.items[0].last_changed < staleBefore(180)!)
  assert.deepEqual(r.facets.freshness.find((x: any) => x.value === 'stale'), { value: 'stale', n: 1 })
  r = await (await f.get('/api/v1/search?sources=alpha-notes&freshness=fresh&page_size=100', f.tokens.agent)).json()
  assert.ok(r.items.some((i: any) => i.id === todo)); assert.ok(!r.items.some((i: any) => i.id === deep))
  r = await (await f.get('/api/v1/search?sources=alpha-notes&sort=changed_asc&page_size=100', f.tokens.agent)).json()
  assert.equal(r.items[0].id, deep)
  assert.equal((await f.get('/api/v1/search?freshness=old', f.tokens.agent)).status, 400)
  const sources = await (await f.get('/api/v1/sources', f.tokens.agent)).json()
  assert.equal(sources.items.find((s: any) => s.id === 'alpha-notes').stale_documents, 1)
  assert.equal(sources.items.find((s: any) => s.id === 'alpha-git').stale_documents, 0)
  const doc = await (await f.get(`/api/v1/documents/${deep}`, f.tokens.agent)).json()
  assert.equal(doc.freshness.stale, true); assert.equal(doc.freshness.stale_after_days, 180); assert.ok(doc.provenance.source_last_success)

  // Website: badge in results, a line under the heading for one project, counts and last-synced on Sources
  let page = await (await f.get('/search?projects=alpha', E)).text()
  assert.match(page, /class="freshness[^"]*">Last synced <time datetime="[^"]+" title="[^"]+">just now<\/time>/)
  assert.match(page, /1 stale document<\/a> \(unchanged for over 6 months\)/)
  assert.match(page, /class="badge stale" title="Not changed in over 6 months">stale</)
  assert.match(page, /title="Last synced \d{4}-/) // sidebar project rows say when they last synced
  page = await (await f.get('/sources', E)).text()
  assert.match(page, /<th>Last synced<\/th>/)
  assert.match(page, /href="\/search\?sources=alpha-notes&amp;freshness=stale&amp;sort=changed_asc">1 stale</)
  page = await (await f.get(`/documents/${deep}`, E)).text()
  assert.match(page, /<dt>Freshness<\/dt><dd>Changed <time[^>]*>1 year ago<\/time> <span class="badge stale"/)
  assert.match(page, /folder last synced <time[^>]*>just now<\/time>/)
  page = await (await f.get(`/documents/${todo}`, E)).text()
  assert.doesNotMatch(page, /badge stale/)
})

test('HERMENEUT_STALE_DAYS=0 turns stale marking off; a copier stamp shows when the share was last copied', async t => {
  const f = makeFixture(); t.after(f.cleanup)
  utimesSync(join(f.folder, 'nested/deep.md'), YEAR_AGO, YEAR_AGO)
  await scanAll(f.ctx)
  const prev = process.env.HERMENEUT_MIRROR_STAMP
  process.env.HERMENEUT_MIRROR_STAMP = join(f.folder, 'todo.md')
  t.after(() => { if (prev === undefined) delete process.env.HERMENEUT_MIRROR_STAMP; else process.env.HERMENEUT_MIRROR_STAMP = prev })
  const app = createApp(f.ctx, { authMode: 'test', csrfSecret: 'x'.repeat(32), themes: loadThemes(), buildSha: 'test', staleDays: 0 })
  const get = (path: string) => app.request(path, { headers: { 'X-Test-Identity': E } })
  const r = await (await get('/api/v1/search?freshness=stale')).json()
  assert.equal(r.total, 0); assert.deepEqual(r.facets.freshness, [])
  const page = await (await get('/search?projects=alpha')).text()
  assert.doesNotMatch(page, /badge stale/); assert.doesNotMatch(page, /stale document/)
  const sources = await (await get('/sources')).text()
  assert.match(sources, /Copy of the projects share last updated <time/)
})
