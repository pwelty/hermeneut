// A10 views, A11 themes, A19 agent/CLI parity, A20 security, health and OpenAPI coverage
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { makeFixture, scanAll, write, git } from './fixtures.ts'
import { ConfigStore } from '../src/config.ts'
import { createApp } from '../src/app.ts'
import { loadThemes } from '../src/ui/theme.ts'
import { bootstrap, memberAdd, memberRemove, tokenIssue, tokenList, AuthError } from '../src/auth.ts'
import { scanSource, docId } from '../src/indexer.ts'

const E = 'editor@example.test', A = 'admin@example.test', R = 'reader@example.test'

test('A10 views: create/update/delete write views.yaml, survive restart, update membership live, and conflict on stale edits', async t => {
  const f = makeFixture(); t.after(f.cleanup)
  await scanAll(f.ctx)
  const file = join(f.root, 'config', 'views.yaml')
  let r = await f.post('/views', E, { id: 'birds', label: 'Bird notes', query: 'herons OR pelicans OR kestrel', group_by: 'source', results: 'cards', config_hash: f.ctx.config.views.hash })
  assert.equal(r.status, 303)
  assert.match(readFileSync(file, 'utf8'), /id: birds/)
  const restarted = new ConfigStore(join(f.root, 'config'), ['library-light', 'reading-dark'], { testMode: true })
  assert.equal(restarted.views.views.find(v => v.id === 'birds')?.label, 'Bird notes')
  const before = await (await f.get('/api/v1/search?view=birds&page_size=100', E)).json()
  // a newly committed document with a new native tag joins the view and the dynamic tag navigation, no source mutation
  write(f.cloneB, 'birds.md', '---\ntags: [ornithology]\n---\n# Birds\n\nKestrel sightings.\n'); git(f.cloneB, 'add', '-A'); git(f.cloneB, 'commit', '-qm', 'birds'); git(f.cloneB, 'push', '-q', 'origin', 'HEAD:main')
  await scanSource(f.ctx, 'beta-git')
  const after = await (await f.get('/api/v1/search?view=birds&page_size=100', E)).json()
  assert.equal(after.total, before.total + 1)
  const page = await (await f.get('/search?view=birds', E)).text()
  assert.match(page, /ornithology/); assert.match(page, /class="results cards"/); assert.match(page, /class="group-heading"/)
  // stale config hash: conflict, proposed settings retained
  const stale = f.ctx.config.views.hash
  r = await f.post('/views/birds', E, { label: 'Birds v2', query: 'kestrel', config_hash: stale })
  assert.equal(r.status, 303)
  r = await f.post('/views/birds', E, { label: 'Birds v3 proposal', query: 'kestrel', config_hash: stale })
  assert.equal(r.status, 409); assert.match(await r.text(), /value="Birds v3 proposal"/)
  // API parity and delete
  const list = await (await f.get('/api/v1/views', f.tokens.agent)).json()
  const del = await f.get(`/api/v1/views/birds?config_hash=${list.config_hash}`, f.tokens.agent, { method: 'DELETE' })
  assert.equal(del.status, 200)
  assert.doesNotMatch(readFileSync(file, 'utf8'), /id: birds/)
  // readers cannot change shared views; configured empty views remain visible with an explanation
  assert.equal((await f.post('/views', R, { id: 'x', label: 'x', query: '', config_hash: f.ctx.config.views.hash })).status, 403)
  assert.match(await (await f.get('/search?view=empty-view', E)).text(), /No documents match/)
})

test('A11 two materially different shells, all result templates, appearance overrides round-trip, reset and personal preference', async t => {
  const f = makeFixture(); t.after(f.cleanup)
  await scanAll(f.ctx)
  const lib = await (await f.get('/search?q=deploy', E)).text()
  assert.match(lib, /class="shell-library/); assert.match(lib, /<nav id="sidenav" class="sidenav"/); assert.doesNotMatch(lib, /details class="navwrap"/)
  for (const tpl of ['list', 'cards', 'table']) assert.match(await (await f.get(`/search?q=deploy&results=${tpl}`, E)).text(), tpl === 'table' ? /<table class="results-table">/ : new RegExp(`class="results ${tpl}"`))
  // personal preference cookie switches to the reading shell without changing shared config
  const sharedBefore = readFileSync(join(f.root, 'config', 'views.yaml'), 'utf8')
  const pref = await f.post('/preferences', E, { theme: 'reading-dark', density: 'compact' })
  const cookie = pref.headers.getSetCookie().map(c => c.split(';')[0]).join('; ')
  const reading = await (await f.get('/search?q=deploy', E, { headers: { Cookie: cookie } })).text()
  assert.match(reading, /class="shell-reading density-compact"/); assert.match(reading, /<details class="navwrap">/)
  assert.equal(readFileSync(join(f.root, 'config', 'views.yaml'), 'utf8'), sharedBefore)
  const css = await (await f.get('/theme.css', E, { headers: { Cookie: cookie } })).text()
  assert.match(css, /--background:#11161d/); assert.match(css, /--font-size:18px/)
  // shared override round-trips through views.yaml and survives restart
  await f.post('/appearance', E, { theme: 'library-light', config_hash: f.ctx.config.views.hash, accent: '#aa3300', font_size: '17', results: 'table' })
  assert.match(readFileSync(join(f.root, 'config', 'views.yaml'), 'utf8'), /accent: "?#aa3300/)
  const restarted = new ConfigStore(join(f.root, 'config'), ['library-light', 'reading-dark'], { testMode: true })
  assert.equal(restarted.views.appearance['library-light'].tokens!.accent, '#aa3300')
  assert.match(await (await f.get('/theme.css', E)).text(), /--accent:#aa3300.*--font-size:17px/s)
  assert.match(await (await f.get('/search?q=deploy', E)).text(), /results-table/, 'shared default results template applied')
  // invalid tokens rejected by the schema
  const bad = await f.get('/api/v1/appearance', f.tokens.agent, { method: 'PUT', body: JSON.stringify({ config_hash: f.ctx.config.views.hash, theme: 'library-light', tokens: { accent: 'url(javascript:x)' } }), headers: { 'Content-Type': 'application/json' } })
  assert.equal(bad.status, 422)
  // reset removes only that theme's shared override
  await f.post('/appearance/reset', E, { theme: 'library-light', config_hash: f.ctx.config.views.hash })
  assert.equal(f.ctx.config.views.appearance['library-light'], undefined)
  assert.ok(f.ctx.config.views.views.length >= 2, 'views untouched by reset')
  assert.match(await (await f.get('/theme.css', E)).text(), /--accent:#1d4ed8/)
})

test('A19 CLI/admin contract: bootstrap once, last-admin protection, token hashing, scopes, expiry and membership checks', async t => {
  const f = makeFixture(); t.after(f.cleanup)
  await scanAll(f.ctx)
  const db = f.ctx.db
  assert.throws(() => bootstrap(db, 'test', 'someone@example.test', 'again'), (e: any) => e instanceof AuthError && e.code === 'already_bootstrapped')
  assert.throws(() => memberRemove(db, 'break-glass', 'test', A), (e: any) => e.code === 'last_admin')
  assert.throws(() => memberAdd(db, 'break-glass', 'test', A, 'editor'), (e: any) => e.code === 'last_admin')
  const editorP = { actor: 'x', identity: E, kind: 'human' as const, display: E, workspace: 'test', role: 'editor' as const }
  assert.throws(() => tokenIssue(db, editorP, 'test', E, ['read']), (e: any) => e.code === 'forbidden', 'non-admin cannot issue tokens')
  assert.throws(() => tokenIssue(db, 'break-glass', 'test', E, ['read'], { days: 90 }), (e: any) => e.code === 'invalid_expiry')
  const listed = JSON.stringify(tokenList(db, 'break-glass', 'test'))
  for (const s of Object.values(f.tokens)) assert.ok(!listed.includes(s), 'plaintext tokens never listed')
  assert.ok(!JSON.stringify(db.prepare('SELECT * FROM api_tokens').all()).includes(f.tokens.agent), 'only hashes stored')
  // read-only token cannot edit even though the actor can
  await scanAll(f.ctx)
  const doc = await (await f.get(`/api/v1/documents/${docId('alpha-git', 'README.md')}`, f.tokens.agentRead)).json()
  assert.equal(doc.capability.editable, false)
  const r = await f.get(`/api/v1/documents/${doc.id}/edits`, f.tokens.agentRead, { method: 'POST', body: JSON.stringify({ expected_version: doc.version, content: 'x', commit_message: 'x', idempotency_key: 'ro-token-01' }), headers: { 'Content-Type': 'application/json' } })
  assert.equal(r.status, 403)
  // reader role caps a write grant at read
  assert.equal((await (await f.get(`/api/v1/documents/${doc.id}`, R)).json()).capability.editable, false)
  // admin-only endpoints
  assert.equal((await f.get('/api/v1/rebuilds', f.tokens.agent, { method: 'POST' })).status, 403)
  assert.equal((await f.get('/api/v1/sources/alpha-git/scans', f.tokens.admin, { method: 'POST' })).status, 202)
  // expired token
  db.prepare("UPDATE api_tokens SET expires_at='2000-01-01T00:00:00Z' WHERE hash=(SELECT hash FROM api_tokens ORDER BY created_at, rowid LIMIT 1)").run()
  assert.equal((await f.get('/api/v1/sources', f.tokens.agent)).status, 401)
  // removed membership invalidates still-unexpired tokens
  memberRemove(db, 'break-glass', 'test', 'agent-bot')
  assert.equal((await f.get('/api/v1/sources', f.tokens.agentBeta)).status, 401)
  // full pagination of sources works for agents
  const pages = await (await f.get('/api/v1/sources?page_size=10', f.tokens.admin)).json()
  assert.equal(pages.total, 3); assert.equal(pages.has_more, false)
})

test('A19 the operator CLI runs end-to-end against an isolated data directory', async t => {
  const f = makeFixture(); t.after(f.cleanup)
  const env = { ...process.env, HERMENEUT_CONFIG_DIR: join(f.root, 'config'), HERMENEUT_DATA_DIR: join(f.root, 'cli-var'), HERMENEUT_TEST_MODE: '1', NODE_NO_WARNINGS: '1' }
  const cli = (...a: string[]) => execFileSync(process.execPath, ['src/cli.ts', ...a], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  assert.match(cli('config:validate'), /ok .*sources.yaml/)
  cli('admin', 'bootstrap', '--identity', 'ops@example.test')
  assert.throws(() => cli('admin', 'bootstrap', '--identity', 'ops@example.test'))
  cli('admin', 'member', 'add', '--as', 'ops@example.test', '--identity', 'bot', '--role', 'editor', '--agent')
  cli('admin', 'source-grant', 'set', '--as', 'ops@example.test', '--identity', 'bot', '--source', 'beta-git', '--access', 'read')
  const out = execFileSync(process.execPath, ['src/cli.ts', 'admin', 'token', 'issue', '--as', 'ops@example.test', '--identity', 'bot', '--scopes', 'read', '--days', '7'], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  assert.doesNotMatch(out, /hmn_/, 'secret is not on stdout')
  assert.match(cli('admin', 'token', 'list', '--as', 'ops@example.test'), /"scopes": \[\s*"read"/)
  assert.throws(() => cli('admin', 'member', 'remove', '--as', 'ops@example.test', '--identity', 'ops@example.test'))
  const scan = JSON.parse(cli('scan', '--source', 'beta-git'))
  assert.equal(scan.status, 'fresh')
})

test('A20 security probes: anonymous, spoofed identity, CSRF, cross-site, traversal and error hygiene', async t => {
  const f = makeFixture(); t.after(f.cleanup)
  await scanAll(f.ctx)
  assert.equal((await f.get('/')).status, 401)
  assert.equal((await f.get('/api/v1/sources')).status, 401)
  assert.equal((await f.get('/', 'stranger@example.test')).status, 403, 'network/identity alone is not membership')
  assert.equal((await f.get('/api/v1/sources', 'hmn_forged')).status, 401)
  // tailscale mode only trusts the identity header from the loopback proxy path
  const ts = createApp(f.ctx, { authMode: 'tailscale', csrfSecret: 'y'.repeat(64), themes: loadThemes(), buildSha: 'x' })
  assert.equal((await ts.request('/', { headers: { 'Tailscale-User-Login': A } })).status, 401, 'spoofed header without the proxy path is refused')
  // CSRF and cross-site
  const noToken = await f.app.request('/views', { method: 'POST', body: new URLSearchParams({ id: 'x', label: 'x', query: '' }), headers: { 'X-Test-Identity': E, 'Content-Type': 'application/x-www-form-urlencoded' } })
  assert.equal(noToken.status, 403)
  const cross = await f.app.request('/views', { method: 'POST', body: new URLSearchParams({ _csrf: await f.csrf(E), id: 'x', label: 'x', query: '' }), headers: { 'X-Test-Identity': E, 'Content-Type': 'application/x-www-form-urlencoded', 'Sec-Fetch-Site': 'cross-site' } })
  assert.equal(cross.status, 403)
  const otherOrigin = await f.app.request('/views', { method: 'POST', body: new URLSearchParams({ _csrf: await f.csrf(E), id: 'x', label: 'x', query: '' }), headers: { 'X-Test-Identity': E, 'Content-Type': 'application/x-www-form-urlencoded', Origin: 'https://evil.example', Host: 'localhost' } })
  assert.equal(otherOrigin.status, 403)
  // another actor's CSRF token does not work
  const wrong = await f.app.request('/views', { method: 'POST', body: new URLSearchParams({ _csrf: await f.csrf(A), id: 'x', label: 'x', query: '' }), headers: { 'X-Test-Identity': E, 'Content-Type': 'application/x-www-form-urlencoded' } })
  assert.equal(wrong.status, 403)
  // traversal and nonexistent ids reveal nothing
  for (const p of ['/assets/alpha-git/%2e%2e/%2e%2e/etc/passwd', '/assets/alpha-git/images/../../.env', '/documents/' + 'f'.repeat(64), '/assets/nope/x.png']) assert.equal((await f.get(p, E)).status, 404, p)
  // secret files were never indexed
  assert.equal((await (await f.get('/api/v1/search?q=hunter2', A)).json()).total, 0)
  assert.equal(f.ctx.db.prepare("SELECT 1 FROM documents WHERE path LIKE 'secrets/%' OR path LIKE '.env%'").get(), undefined)
  // headers
  const h = await f.get('/search', E)
  assert.match(h.headers.get('content-security-policy')!, /script-src 'self'/); assert.equal(h.headers.get('x-frame-options'), 'DENY'); assert.match(h.headers.get('cache-control')!, /no-store/)
  // errors carry stable code/request id and no secrets
  const err = await f.get('/api/v1/documents/nope', f.tokens.agent)
  const body = await err.json()
  assert.equal(body.error.code, 'not_found'); assert.match(body.request_id, /^req_/)
  assert.ok(!JSON.stringify(body).includes(f.tokens.agent))
  // health endpoints are unauthenticated but contain no private data; detail requires auth
  const ready = await (await f.get('/health/ready')).json()
  assert.equal(ready.status, 'ready'); assert.ok(!JSON.stringify(ready).includes('alpha'))
  assert.equal((await f.get('/health/detail')).status, 401)
  assert.equal((await f.get('/health/detail', A)).status, 200)
})

test('OpenAPI document lists every implemented /api/v1 route', async t => {
  const spec = JSON.parse(readFileSync(new URL('../public/openapi.json', import.meta.url), 'utf8'))
  const src = readFileSync(new URL('../src/app.ts', import.meta.url), 'utf8')
  const routes = [...src.matchAll(/api\.(get|post|put|delete)\('([^']+)'/g)].map(m => [m[1], m[2].replace(/:(\w+)/g, '{$1}')])
  for (const [method, path] of routes) assert.ok(spec.paths[path]?.[method], `openapi missing ${method.toUpperCase()} ${path}`)
  assert.equal(spec.info.version, '1')
})

test('A24 (local) online backup, verified manifest, isolated restore, rebuild and pending-operation preservation', async t => {
  const f = makeFixture(); t.after(f.cleanup)
  await scanAll(f.ctx)
  const { createBackup, restoreBackup, verifyBackup } = await import('../src/backup.ts')
  const { THEMES_DIR } = await import('../src/ui/theme.ts')
  const { openDatabase } = await import('../src/db.ts')
  const { rebuild } = await import('../src/indexer.ts')
  await f.post('/views', E, { id: 'kept', label: 'Kept view', query: 'deploy', config_hash: f.ctx.config.views.hash })
  f.ctx.db.prepare("INSERT INTO operations(id,actor,workspace,source,path,document,base_version,payload_hash,idempotency_key,commit_message,policy_hash,phase,mode,created_at,updated_at) VALUES('op_pending',(SELECT id FROM actors LIMIT 1),'test','alpha-git','README.md','d','v','h','k1234567','m','p','verification_pending','direct','t','t')").run()
  const { dir, manifest } = await createBackup(f.ctx.db, { out: join(f.root, 'backups'), configDir: join(f.root, 'config'), themesDir: THEMES_DIR, buildSha: 'test' })
  assert.equal(manifest.integrity, 'ok'); assert.equal(manifest.unresolved_operations, 1)
  verifyBackup(dir)
  const r = restoreBackup(dir, join(f.root, 'restored'))
  const db = openDatabase(join(r.dataDir, 'hermeneut.sqlite'))
  t.after(() => db.close())
  const config = new ConfigStore(r.configDir, ['library-light', 'reading-dark'], { testMode: true })
  assert.ok(config.views.views.some(v => v.id === 'kept'))
  assert.equal(Number((db.prepare('SELECT count(*) n FROM api_tokens').get() as any).n), 4)
  assert.equal((db.prepare("SELECT phase FROM operations WHERE id='op_pending'").get() as any).phase, 'verification_pending', 'not replayed or cleared')
  // isolated rebuild into the restored target uses its own managed checkouts dir
  const ctx = { db, config, dataDir: r.dataDir, testMode: true }
  config.sources.sources.forEach(s => { if (s.checkout) s.checkout = join(r.dataDir, 'checkouts', s.id) })
  await rebuild(ctx as any, { scratch: true })
  assert.equal(Number((db.prepare('SELECT count(*) n FROM documents').get() as any).n), Number((f.ctx.db.prepare('SELECT count(*) n FROM documents').get() as any).n))
})
