// A02 multi-source, A03 byte fidelity, A04 metadata, A05 scans, A06 rebuild, A07 reading, A17 eligibility, A18 folder read-only
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync, statSync, writeFileSync, renameSync, unlinkSync, rmSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { makeFixture, scanAll, git, write, sha, remoteHead, PNG } from './fixtures.ts'
import { scanSource, rebuild, docId } from '../src/indexer.ts'

const E = 'editor@example.test'
function treeHashes(dir: string): Record<string, string> {
  const out: Record<string, string> = {}
  const walk = (d: string) => { for (const n of readdirSync(d)) { const p = join(d, n); const st = statSync(p, { throwIfNoEntry: false }); if (!st) continue; if (st.isDirectory()) walk(p); else out[p] = sha(readFileSync(p)) } }
  walk(dir); return out
}

test('A02 one project with unlike sources keeps independent origins; discovery only previews', async t => {
  const f = makeFixture(); t.after(f.cleanup)
  await scanAll(f.ctx)
  const res = await (await f.get('/api/v1/sources', E)).json()
  const alpha = res.items.filter((s: any) => s.project === 'alpha')
  assert.deepEqual(alpha.map((s: any) => [s.id, s.observation.mode]).sort(), [['alpha-git', 'git-remote-branch'], ['alpha-notes', 'filesystem']])
  const html = await (await f.get('/sources', 'admin@example.test')).text()
  assert.match(html, /candidate-one/); assert.match(html, /Nothing here is indexed or enrolled/)
  assert.equal(f.ctx.db.prepare("SELECT count(*) n FROM documents WHERE path LIKE '%candidate%'").get()!.n, 0)
  assert.ok(readdirSync(join(f.root, 'discover')).includes('candidate-one'), 'candidate untouched')
})

test('A03 scanning, rendering, searching and view/theme operations never change source bytes', async t => {
  const f = makeFixture(); t.after(f.cleanup)
  const before = { remote: treeHashes(f.remoteA), folder: treeHashes(f.folder), clone: treeHashes(f.cloneA) }
  await scanAll(f.ctx)
  const ids = f.ctx.db.prepare('SELECT id FROM documents').all() as any[]
  for (const { id } of ids) { await f.get(`/documents/${id}`, E); await f.get(`/api/v1/documents/${id}?rendered=true`, E) }
  await f.get('/search?q=deploy&group_by=tag&results=table', E)
  await f.post('/appearance', E, { theme: 'library-light', config_hash: f.ctx.config.views.hash, accent: '#112233' })
  await f.post('/views', E, { id: 'v1', label: 'V1', query: 'deploy', config_hash: f.ctx.config.views.hash })
  await rebuild(f.ctx, { scratch: true })
  assert.deepEqual(treeHashes(f.remoteA), before.remote)
  assert.deepEqual(treeHashes(f.folder), before.folder)
  assert.deepEqual(treeHashes(f.cloneA), before.clone)
  // stored original bytes equal the committed blobs exactly (frontmatter comments, CRLF, no final newline)
  const crlf = f.ctx.db.prepare("SELECT original FROM documents WHERE path='docs/crlf.md'").get() as any
  assert.equal(Buffer.from(crlf.original).toString(), readFileSync(join(f.cloneA, 'docs/crlf.md'), 'utf8'))
  const api = await (await f.get(`/api/v1/documents/${docId('alpha-git', 'README.md')}`, E)).json()
  assert.match(api.content, /# a YAML comment that must survive/)
  assert.equal((await (await f.get(`/api/v1/documents/${docId('alpha-git', 'docs/crlf.md')}`, E)).json()).final_newline, false)
})

test('A04 metadata is source-native only, with honest fallbacks and diagnostics', async t => {
  const f = makeFixture(); t.after(f.cleanup)
  await scanAll(f.ctx)
  const doc = async (p: string, s = 'alpha-git') => (await (await f.get(`/api/v1/documents/${docId(s, p)}`, E)).json())
  const readme = await doc('README.md')
  assert.equal(readme.title, 'Alpha handbook'); assert.equal(readme.title_origin, 'frontmatter')
  assert.deepEqual(readme.native.tags, ['procedure', 'onboarding'])
  assert.deepEqual(readme.native.categories, ['Guides'], 'single string becomes one value')
  assert.deepEqual(readme.native.dates, [{ key: 'date', raw: '2025-03-14', iso: '2025-03-14' }])
  assert.ok(readme.provenance.commit_time && readme.provenance.observed_at, 'observation times are separate provenance fields')
  const nometa = await doc('docs/nometa.md')
  assert.equal(nometa.title, 'nometa.md'); assert.equal(nometa.title_origin, 'filename'); assert.deepEqual(nometa.native.tags, [])
  const bad = await doc('docs/bad-meta.md')
  assert.equal(bad.title_origin, 'filename')
  assert.deepEqual(bad.native.tags, [])
  assert.ok(bad.native.diagnostics.some((d: string) => /tags has unsupported shape/.test(d)))
  assert.ok(bad.native.diagnostics.some((d: string) => /title is not a string/.test(d)))
  assert.deepEqual(bad.native.dates, [{ key: 'date', raw: 'not-a-date', iso: null }])
  const html = await doc('pages/about.html')
  assert.equal(html.title, 'About page'); assert.deepEqual(html.native.tags, ['html-tag'])
  // filters: missing values form an "unspecified" filter, not a fabricated tag
  const missing = await (await f.get('/api/v1/search?missing=tags&sources=alpha-git&page_size=100', E)).json()
  assert.ok(missing.items.every((i: any) => i.tags.length === 0))
  const tagged = await (await f.get('/api/v1/search?tags=PROCEDURE&page_size=100', E)).json()
  assert.deepEqual(tagged.items.map((i: any) => i.path).sort(), ['README.md', 'guide.md', 'nested/deep.md'], 'case-folded tag filter, source spelling kept')
  const dated = await (await f.get('/api/v1/search?date_field=date&date_from=2025-01-01&date_to=2025-12-31', E)).json()
  assert.deepEqual(dated.items.map((i: any) => i.path), ['README.md'])
})

test('A05 scans discover add/edit/move/delete, skip unchanged, and treat failures as non-deletion', async t => {
  const f = makeFixture(); t.after(f.cleanup)
  await scanAll(f.ctx)
  const count = () => Number((f.ctx.db.prepare("SELECT count(*) n FROM documents WHERE source='alpha-git'").get() as any).n)
  const n0 = count()
  write(f.cloneA, 'docs/new.md', '# Brand new\n')
  write(f.cloneA, 'docs/setup.md', '# Setup guide\n\nChanged body with wombats.\n')
  git(f.cloneA, 'mv', 'docs/dup-b.md', 'docs/moved.md')
  git(f.cloneA, 'rm', '-q', 'docs/nometa.md')
  git(f.cloneA, 'add', '-A'); git(f.cloneA, 'commit', '-qm', 'changes'); git(f.cloneA, 'push', '-q', 'origin', 'HEAD:main')
  const r: any = await scanSource(f.ctx, 'alpha-git')
  assert.equal(r.counts.indexed, 3, 'new + edited + moved parsed'); assert.equal(r.counts.deleted, 2, 'old move path + deleted file')
  assert.ok(r.counts.unchanged >= 8, 'unchanged files skip parsing')
  assert.equal(count(), n0)
  assert.equal(r.revision, remoteHead(f.remoteA))
  assert.equal((await f.get(`/documents/${docId('alpha-git', 'docs/nometa.md')}`, E)).status, 404)
  assert.match(await (await f.get(`/documents/${docId('alpha-git', 'docs/nometa.md')}`, E)).text(), /removed from its source/)
  // remote unavailable: retained last-good content, degraded status, no deletions
  renameSync(f.remoteA, f.remoteA + '.gone')
  const failed: any = await scanSource(f.ctx, 'alpha-git')
  assert.equal(failed.status, 'failed'); assert.equal(count(), n0)
  const src = await (await f.get('/api/v1/sources', E)).json()
  assert.equal(src.items.find((s: any) => s.id === 'alpha-git').status, 'degraded')
  renameSync(f.remoteA + '.gone', f.remoteA)
  // folder: inaccessible root retains scope
  write(f.folder, 'added.md', '# Added later\n')
  await scanSource(f.ctx, 'alpha-notes')
  assert.ok(f.ctx.db.prepare("SELECT 1 FROM documents WHERE source='alpha-notes' AND path='added.md'").get())
  renameSync(f.folder, f.folder + '.off')
  const off: any = await scanSource(f.ctx, 'alpha-notes')
  assert.equal(off.status, 'failed'); assert.equal(Number((f.ctx.db.prepare("SELECT count(*) n FROM documents WHERE source='alpha-notes'").get() as any).n), 3)
  renameSync(f.folder + '.off', f.folder)
  // policy change invalidates cache (all re-parsed) and limits are visible, not silent truncation
  f.reconfigure(f.sourcesYaml({ max_text_bytes: '100000' }))
  const again: any = await scanSource(f.ctx, 'alpha-git')
  assert.equal(again.counts.unchanged, 0, 'policy change re-parses everything')
  assert.ok(f.ctx.db.prepare("SELECT 1 FROM documents WHERE path='notes/big.md'").get(), 'raised limit admits the large file')
})

test('A05 a delayed old scan cannot publish over a newer save refresh or superseded config', async t => {
  const f = makeFixture(); t.after(f.cleanup)
  await scanAll(f.ctx)
  // Simulate: a scan captures epoch, then a save/refresh advances the epoch before it publishes.
  const slow = scanSource(f.ctx, 'beta-git')
  f.ctx.db.prepare("UPDATE source_state SET content_epoch=content_epoch+1 WHERE source='beta-git'").run()
  const r: any = await slow
  assert.equal(r.status, 'superseded')
  const runs = f.ctx.db.prepare("SELECT status FROM scan_runs WHERE source='beta-git' ORDER BY id DESC LIMIT 1").get() as any
  assert.equal(runs.status, 'superseded')
  // disabling a source hides it immediately and a stale scan cannot reactivate it
  const pending = scanSource(f.ctx, 'beta-git')
  f.reconfigure(f.sourcesYaml().replace('id: beta-git\n        label: Beta docs\n        kind: git', 'id: beta-git\n        label: Beta docs\n        kind: git\n        enabled: false'))
  assert.equal((await pending as any).status, 'superseded')
  const s = await (await f.get('/api/v1/search?q=otters', E)).json()
  assert.equal(s.total, 0)
})

test('A06 rebuild deletes only derived data; grants, tokens, views and receipts survive', async t => {
  const f = makeFixture(); t.after(f.cleanup)
  await scanAll(f.ctx)
  const snapshot = () => f.ctx.db.prepare('SELECT source, path, hash, title, tags FROM documents ORDER BY source, path').all()
  const before = snapshot()
  const searchBefore = await (await f.get('/api/v1/search?q=deploy', E)).json()
  f.ctx.db.prepare("INSERT INTO operations(id,actor,workspace,source,path,document,base_version,payload_hash,idempotency_key,commit_message,policy_hash,phase,mode,created_at,updated_at) VALUES('op_x',(SELECT id FROM actors LIMIT 1),'test','alpha-git','README.md','d','v','h','k1234567','m','p','verification_pending','direct','t','t')").run()
  const durable = () => ['memberships', 'source_grants', 'api_tokens', 'operations'].map(t => (f.ctx.db.prepare(`SELECT count(*) n FROM ${t}`).get() as any).n)
  const d0 = durable()
  await rebuild(f.ctx, { scratch: true })
  assert.deepEqual(snapshot(), before)
  const searchAfter = await (await f.get('/api/v1/search?q=deploy', E)).json()
  assert.deepEqual(searchAfter.items.map((i: any) => i.id), searchBefore.items.map((i: any) => i.id))
  assert.deepEqual(durable(), d0)
  assert.equal((await f.get('/api/v1/search?q=x', f.tokens.agent)).status, 200, 'tokens still valid')
})

test('A07 actual reading: sanitized render, protected assets, internal links, provenance', async t => {
  const f = makeFixture(); t.after(f.cleanup)
  await scanAll(f.ctx)
  const html = await (await f.get(`/documents/${docId('alpha-git', 'README.md')}`, E)).text()
  assert.match(html, new RegExp(`href="/documents/${docId('alpha-git', 'docs/setup.md')}#install"`))
  assert.match(html, /class="unavailable-link"[^>]*>missing/)
  assert.match(html, /src="\/assets\/alpha-git\/images\/pixel.png"/)
  assert.match(html, /external image blocked: remote/)
  assert.match(html, /Alpha project.*Alpha docs \(Git\)/s)
  assert.match(html, /commit <code>[0-9a-f]{12}<\/code>/)
  const img = await f.get('/assets/alpha-git/images/pixel.png', E)
  assert.equal(img.status, 200); assert.equal(img.headers.get('content-type'), 'image/png'); assert.equal(img.headers.get('x-content-type-options'), 'nosniff')
  assert.deepEqual(Buffer.from(await img.arrayBuffer()), PNG)
  assert.equal((await f.get('/assets/alpha-git/images/evil.svg', E)).status, 404, 'SVG is never served')
  assert.equal((await f.get('/assets/alpha-git/../.env', E)).status, 404)
  assert.equal((await f.get('/assets/alpha-git/images/pixel.png', 'outsider@example.test')).status, 404)
  const hostile = await (await f.get(`/documents/${docId('alpha-git', 'docs/hostile.md')}`, E)).text()
  const main = hostile.slice(hostile.indexOf('class="rendered"'))
  for (const bad of ['<script>alert', 'onerror', 'javascript:', 'hx-get="/x"', 'onclick', '<iframe', '<svg', '<style>']) assert.ok(!main.includes(bad), `rendered output must not contain ${bad}`)
  assert.match(main, /href="https:\/\/example.org" class="external" rel="noopener noreferrer nofollow external"/)
  const toc = await (await f.get(`/documents/${docId('alpha-git', 'docs/setup.md')}`, E)).text()
  assert.match(toc, /<h2 id="install">Install<\/h2>/)
  const gen = await (await f.get(`/documents/${docId('alpha-git', 'dist/about.html')}`, E)).text()
  assert.match(gen, /Generated HTML is read-only/); assert.match(gen, new RegExp(`/documents/${docId('alpha-git', 'pages/about.html')}`))
  const src = await (await f.get(`/documents/${docId('alpha-git', 'docs/hostile.md')}?view=source`, E)).text()
  assert.match(src, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/)
})

test('A17 format eligibility: markdown and declared source HTML editable; generated/unknown HTML read-only, forged saves denied', async t => {
  const f = makeFixture(); t.after(f.cleanup)
  await scanAll(f.ctx)
  const ed = (p: string) => (f.ctx.db.prepare('SELECT editable FROM documents WHERE path=?').get(p) as any).editable
  assert.equal(ed('README.md'), 'yes'); assert.equal(ed('pages/about.html'), 'yes'); assert.match(ed('dist/about.html'), /Generated/)
  const doc = await (await f.get(`/api/v1/documents/${docId('alpha-git', 'dist/about.html')}`, f.tokens.agent)).json()
  const r = await f.get(`/api/v1/documents/${doc.id}/edits`, f.tokens.agent, { method: 'POST', body: JSON.stringify({ expected_version: doc.version, content: 'x', commit_message: 'forged', idempotency_key: 'forged-0001' }), headers: { 'Content-Type': 'application/json' } })
  assert.equal(r.status, 422)
  assert.equal((await f.get(`/documents/${doc.id}/edit`, E)).status, 422)
})

test('A18 folder sources are read-only: no edit control, forged save denied, no Git receipt', async t => {
  const f = makeFixture(); t.after(f.cleanup)
  await scanAll(f.ctx)
  const id = docId('alpha-notes', 'todo.md')
  const page = await (await f.get(`/documents/${id}`, E)).text()
  assert.match(page, /Folder sources are read-only in this release/); assert.match(page, /filesystem version/)
  const doc = await (await f.get(`/api/v1/documents/${id}`, f.tokens.agent)).json()
  assert.equal(doc.capability.editable, false)
  const r = await f.get(`/api/v1/documents/${id}/edits`, f.tokens.agent, { method: 'POST', body: JSON.stringify({ expected_version: doc.version, content: 'changed', commit_message: 'x', idempotency_key: 'folder-0001' }), headers: { 'Content-Type': 'application/json' } })
  assert.equal(r.status, 422)
  assert.equal(readFileSync(join(f.folder, 'todo.md'), 'utf8'), '# Working notes\n\nUncommitted thoughts about herons.\n')
  assert.equal(Number((f.ctx.db.prepare('SELECT count(*) n FROM operations').get() as any).n), 0)
  assert.equal(f.ctx.db.prepare("SELECT 1 FROM documents WHERE path='escape.md'").get(), undefined, 'symlink escape not indexed')
})
