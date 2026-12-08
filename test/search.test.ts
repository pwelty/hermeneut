// A08 search quality, A09 search isolation
import test from 'node:test'
import assert from 'node:assert/strict'
import { makeFixture, scanAll, write, git } from './fixtures.ts'
import { parseQuery, toFts, QuerySyntaxError } from '../src/search.ts'
import { memberRemove, tokenRevoke, grantRemove } from '../src/auth.ts'
import { scanSource } from '../src/indexer.ts'

const E = 'editor@example.test'

test('A08 query grammar: phrases, OR, minus, prefix, escapes; malformed syntax rejected', () => {
  assert.equal(toFts(parseQuery('deploy "how to" -beta')), '(("deploy" AND "how to") NOT "beta")')
  assert.equal(toFts(parseQuery('a OR b c')), '("a") OR ("b" AND "c")')
  assert.equal(toFts(parseQuery('instal*')), '("instal"*)')
  assert.equal(toFts(parseQuery('"say \\"hi\\""')), '("say ""hi""")')
  assert.equal(toFts(parseQuery('src/app.ts NEAR(x)'.replace(' NEAR(x)', ''))), '("src/app.ts")')
  for (const bad of ['(a OR b)', '"unclosed', 'OR a', 'a OR', '-only', 'a*b', 'x*', '- a', '***']) assert.throws(() => parseQuery(bad), QuerySyntaxError, bad)
  assert.deepEqual(parseQuery(''), [])
})

test('A08 known-answer relevance, highlighting, filters, stable pagination and totals', async t => {
  const f = makeFixture(); t.after(f.cleanup)
  await scanAll(f.ctx)
  const s = async (qs: string) => (await (await f.get('/api/v1/search?' + qs, E)).json())
  const paths = (r: any) => r.items.map((i: any) => i.path)
  // exact title first
  assert.equal(paths(await s('q=' + encodeURIComponent('Setup guide')))[0], 'docs/setup.md')
  // title beats body
  const deploy = await s('q=deploy')
  assert.ok(paths(deploy).slice(0, 3).includes('guide.md'))
  // path search with punctuation
  assert.equal(paths(await s('q=' + encodeURIComponent('docs/crlf.md')))[0], 'docs/crlf.md')
  // phrase vs words
  assert.deepEqual(paths(await s('q=' + encodeURIComponent('"how to deploy"'))).sort(), ['README.md', 'guide.md'])
  // OR and minus
  assert.deepEqual(paths(await s('q=' + encodeURIComponent('quokkas OR herons'))).sort(), ['docs/nometa.md', 'todo.md'])
  assert.deepEqual(paths(await s('q=' + encodeURIComponent('kestrel -second'))), ['docs/dup-a.md'])
  // AND semantics
  assert.equal((await s('q=' + encodeURIComponent('kestrel herons'))).total, 0)
  // prefix
  assert.ok(paths(await s('q=runbo*')).includes('docs/setup.md'))
  // unicode & diacritics
  assert.deepEqual(paths(await s('q=' + encodeURIComponent('strasse OR Straße'))), ['docs/ünïcödé.md'])
  assert.deepEqual(paths(await s('q=koln')), ['docs/ünïcödé.md'])
  // duplicate origins retained, not deduplicated
  assert.equal((await s('q=' + encodeURIComponent('"Duplicate title"'))).total, 2)
  // escaped snippets with highlights
  const hostile = await s('q=hostile')
  assert.ok(!hostile.items[0].snippet.includes('<script'), 'snippet escaped')
  assert.match((await s('q=wombats OR zebra')).items[0].snippet, /<mark>zebra<\/mark>/)
  // filters are separate structured parameters
  assert.ok((await s('q=deploy&projects=beta')).items.every((i: any) => i.project === 'beta'))
  assert.ok((await s('formats=html&page_size=50')).items.every((i: any) => i.media === 'html'))
  assert.ok((await s('path_prefix=docs&page_size=50')).items.every((i: any) => i.path.startsWith('docs/')))
  // exact pagination: union of pages equals the full set; beyond end is empty with same total
  const all = await s('page_size=100')
  const p1 = await s('page_size=10&page=1'), p2 = await s('page_size=10&page=2')
  assert.equal(p1.total, all.total); assert.equal(p1.has_more, all.total > 10)
  assert.deepEqual([...p1.items, ...p2.items].map((i: any) => i.id), all.items.slice(0, 20).map((i: any) => i.id))
  const beyond = await s('page_size=10&page=99')
  assert.equal(beyond.items.length, 0); assert.equal(beyond.total, all.total); assert.equal(beyond.has_more, false)
  // repeated query ordering is stable
  assert.deepEqual(paths(await s('q=kestrel')), paths(await s('q=kestrel')))
  // errors
  const err = await f.get('/api/v1/search?q=' + encodeURIComponent('(bad'), E)
  assert.equal(err.status, 422); assert.equal((await err.json()).error.code, 'query_syntax')
  assert.equal((await f.get('/api/v1/search?page_size=5', E)).status, 400)
  assert.equal((await f.get('/api/v1/search?q=' + 'a'.repeat(1001), E)).status, 400)
  const html = await (await f.get('/search?q=' + encodeURIComponent('"unclosed'), E)).text()
  assert.match(html, /Search syntax:<\/strong> Unclosed quotation mark/)
})

test('A09 search isolation: no hidden names, snippets, counts, facets or assets; revocation is immediate', async t => {
  const f = makeFixture(); t.after(f.cleanup)
  await scanAll(f.ctx)
  const O = 'outsider@example.test' // read grant on beta-git only
  const r = await (await f.get('/api/v1/search?page_size=100', O)).json()
  assert.ok(r.items.every((i: any) => i.source === 'beta-git'))
  assert.equal(r.total, 2)
  assert.deepEqual(r.facets.projects.map((p: any) => p.value), ['beta'])
  assert.ok(!JSON.stringify(r).includes('alpha'), 'no alpha names, counts or facets leak')
  const html = await (await f.get('/search?q=deploy', O)).text()
  assert.ok(!/Alpha|alpha-git|README/.test(html.replace(/coverage[^<]*/g, '')))
  const srcs = await (await f.get('/api/v1/sources', O)).json()
  assert.deepEqual(srcs.items.map((s: any) => s.id), ['beta-git']); assert.equal(srcs.inaccessible_sources, 2)
  // token restricted to one source
  const tb = await (await f.get('/api/v1/search?page_size=100', f.tokens.agentBeta)).json()
  assert.ok(tb.items.every((i: any) => i.source === 'beta-git'))
  // revocations take effect on the next request
  assert.equal((await f.get('/api/v1/search?q=x', f.tokens.agentRead)).status, 200)
  const id = (f.ctx.db.prepare("SELECT id FROM api_tokens ORDER BY created_at, rowid LIMIT 1 OFFSET 1").get() as any).id
  tokenRevoke(f.ctx.db, 'break-glass', id)
  assert.equal((await f.get('/api/v1/search?q=x', f.tokens.agentRead)).status, 401)
  grantRemove(f.ctx.db, 'break-glass', 'test', O, 'beta-git')
  assert.equal((await (await f.get('/api/v1/search?page_size=100', O)).json()).total, 0)
  memberRemove(f.ctx.db, 'break-glass', 'test', O)
  assert.equal((await f.get('/api/v1/search', O)).status, 403)
  // a source removed from config disappears immediately even before cleanup
  f.reconfigure(f.sourcesYaml().replace('id: beta-git\n        label: Beta docs\n        kind: git', 'id: beta-git\n        label: Beta docs\n        kind: git\n        enabled: false'))
  assert.equal((await (await f.get('/api/v1/search?q=otters', E)).json()).total, 0)
})

test('A22-lite scan picks up committed remote changes on the next successful scan (R09)', async t => {
  const f = makeFixture(); t.after(f.cleanup)
  await scanAll(f.ctx)
  write(f.cloneB, 'later.md', '# Later\n\nNarwhal migration notes.\n')
  assert.equal((await (await f.get('/api/v1/search?q=narwhal', E)).json()).total, 0, 'unpushed laptop work is not visible')
  git(f.cloneB, 'add', '-A'); git(f.cloneB, 'commit', '-qm', 'later')
  assert.equal((await (await f.get('/api/v1/search?q=narwhal', E)).json()).total, 0)
  git(f.cloneB, 'push', '-q', 'origin', 'HEAD:main')
  await scanSource(f.ctx, 'beta-git')
  assert.equal((await (await f.get('/api/v1/search?q=narwhal', E)).json()).total, 1)
})
