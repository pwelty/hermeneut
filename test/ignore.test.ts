// Ignoring a project from the UI: admin only, stored in Hermeneut's database (never in the project folder),
// hides the project everywhere a reader looks, skips scheduled scans, and is fully reversible.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync } from 'node:fs'
import { makeFixture, scanAll } from './fixtures.ts'
import { scheduleDueScans } from '../src/worker.ts'
import { docId, sourceStatus } from '../src/indexer.ts'

const A = 'admin@example.test', E = 'editor@example.test'

test('ignore a project from the sidebar menu, see it listed on Sources, and restore it', async t => {
  const f = makeFixture(); t.after(f.cleanup)
  await scanAll(f.ctx)
  const folderBefore = readdirSync(f.folder).sort()
  // Admins get the menu hooks on project rows; editors do not.
  const adminPage = await (await f.get('/search', A)).text()
  assert.match(adminPage, /<li class="has-menu" data-project="beta" data-project-label="Beta project">/)
  assert.match(adminPage, /data-project-menu aria-haspopup="menu" aria-label="More actions for Beta project"/)
  assert.doesNotMatch(await (await f.get('/search', E)).text(), /data-project=/)
  // Editors cannot ignore; CSRF is required.
  assert.equal((await f.post('/projects/beta/ignore', E, {})).status, 403)
  assert.equal((await f.app.request('/projects/beta/ignore', { method: 'POST', headers: { 'X-Test-Identity': A } })).status, 403)
  assert.equal((await f.post('/projects/nope/ignore', A, {})).status, 404)

  const before = await (await f.get('/api/v1/search?q=deploy&page_size=100', E)).json()
  assert.ok(before.items.some((i: any) => i.project === 'beta'))
  const r = await f.post('/projects/beta/ignore', A, {})
  assert.equal(r.status, 303)
  const flash = r.headers.getSetCookie().find(c => c.startsWith('hm_flash='))!
  assert.match(flash, /ignored%3Abeta|ignored:beta/)

  // Hidden for everyone: search, navigation, documents, coverage and the sources API.
  const after = await (await f.get('/api/v1/search?q=deploy&page_size=100', E)).json()
  assert.ok(!after.items.some((i: any) => i.project === 'beta'))
  assert.doesNotMatch(await (await f.get('/search', E)).text(), /Beta project/)
  assert.equal((await f.get(`/documents/${docId('beta-git', 'guide.md')}`, E)).status, 404)
  const srcs = await (await f.get('/api/v1/sources', f.tokens.agent)).json()
  assert.ok(!srcs.items.some((s: any) => s.id === 'beta-git'))

  // The flash offers Undo once; Sources lists the ignored project with a Restore button.
  const next = await (await f.get('/search', A, { headers: { Cookie: flash.split(';')[0] } })).text()
  assert.match(next, /<strong>Beta project<\/strong> is now ignored/)
  assert.match(next, /action="\/projects\/beta\/restore"/)
  const sources = await (await f.get('/sources', A)).text()
  assert.match(sources, /id="ignored">Ignored projects/)
  assert.match(sources, /Beta project<br><span class="small muted">beta<\/span>/)

  // Monitoring treats it as disabled, so the skipped scans never look stale.
  assert.equal(sourceStatus(f.ctx, 'beta-git').status, 'disabled')
  // Not rescanned while ignored.
  f.ctx.db.exec('UPDATE source_state SET last_attempt=NULL'); f.ctx.db.exec('DELETE FROM jobs')
  scheduleDueScans(f.ctx)
  const queued = (f.ctx.db.prepare("SELECT payload FROM jobs WHERE kind='scan'").all() as any[]).map(j => JSON.parse(j.payload).source)
  assert.ok(queued.includes('alpha-git') && !queued.includes('beta-git'))

  // Restore: back immediately (index was kept), a rescan is queued, and the project folder never changed.
  assert.equal((await f.post('/projects/beta/restore', A, {})).status, 303)
  const back = await (await f.get('/api/v1/search?q=deploy&page_size=100', E)).json()
  assert.equal(back.total, before.total)
  assert.ok(f.ctx.db.prepare("SELECT 1 FROM jobs WHERE dedupe='scan:beta-git' AND state='queued'").get())
  assert.deepEqual(readdirSync(f.folder).sort(), folderBefore)
  const audit = (f.ctx.db.prepare("SELECT action FROM audit WHERE action LIKE 'project.%' ORDER BY id").all() as any[]).map(a => a.action)
  assert.deepEqual(audit, ['project.ignore', 'project.restore'])
})

test('agent API parity: list, ignore and restore projects with a manage-scoped token', async t => {
  const f = makeFixture(); t.after(f.cleanup)
  await scanAll(f.ctx)
  assert.equal((await f.get('/api/v1/projects/beta/ignore', f.tokens.agent, { method: 'PUT' })).status, 403)
  let r = await (await f.get('/api/v1/projects/beta/ignore', f.tokens.admin, { method: 'PUT' })).json()
  assert.deepEqual([r.ignored, r.changed], [true, true])
  r = await (await f.get('/api/v1/projects/beta/ignore', f.tokens.admin, { method: 'PUT' })).json()
  assert.equal(r.changed, false)
  const list = await (await f.get('/api/v1/projects/ignored', f.tokens.admin)).json()
  assert.deepEqual(list.items.map((i: any) => [i.project, i.label]), [['beta', 'Beta project']])
  r = await (await f.get('/api/v1/projects/beta/ignore', f.tokens.admin, { method: 'DELETE' })).json()
  assert.deepEqual([r.ignored, r.changed], [false, true])
  assert.equal((await (await f.get('/api/v1/projects/ignored', f.tokens.admin)).json()).total, 0)
})
