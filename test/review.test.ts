// Regression tests for the first-release review fixes and the projects-folder mode.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { makeFixture, scanAll, write, git } from './fixtures.ts'
import { docId, scanSource } from '../src/indexer.ts'
import { discoverCandidates, STOP_FILE } from '../src/discovery.ts'
import { enumerateFolder } from '../src/sources/folder.ts'
import { acquireLease, releaseLease, WORKER_ID } from '../src/jobs.ts'
import { minimatch } from 'minimatch'

const E = 'editor@example.test'

test('editor keeps a leading newline and refuses mixed line endings instead of rewriting them', async t => {
  const f = makeFixture(); t.after(f.cleanup)
  write(f.cloneA, 'docs/lead.md', '\n# Lead\n\nBody.\n'); write(f.cloneA, 'docs/mixed.md', '# Mixed\r\nline\nline\r\n')
  git(f.cloneA, 'add', '-A'); git(f.cloneA, 'commit', '-qm', 'fixtures'); git(f.cloneA, 'push', '-q', 'origin', 'HEAD:main')
  await scanAll(f.ctx)
  const editor = await (await f.get(`/documents/${docId('alpha-git', 'docs/lead.md')}/edit`, E)).text()
  assert.match(editor, /spellcheck="false">\n\n# Lead/, 'the parser-dropped newline is ours, not the document\'s')
  const r = await f.post(`/documents/${docId('alpha-git', 'docs/mixed.md')}/edit`, E, { action: 'preview', content: '# Mixed\r\nline\r\nline\r\n', commit_message: 'x', expected_version: 'x', idempotency_key: 'mixed-0001' })
  assert.equal(r.status, 422); assert.match(await r.text(), /mixes CRLF and LF/)
})

test('write leases exclude concurrent holders inside one process', () => {
  const f = makeFixture()
  try {
    const a = `${WORKER_ID}:a`, b = `${WORKER_ID}:b`
    assert.equal(acquireLease(f.ctx.db, 'write:x:main', a, 60_000), true)
    assert.equal(acquireLease(f.ctx.db, 'write:x:main', b, 60_000), false)
    releaseLease(f.ctx.db, 'write:x:main', b) // a non-holder cannot release it
    assert.equal(acquireLease(f.ctx.db, 'write:x:main', b, 60_000), false)
    releaseLease(f.ctx.db, 'write:x:main', a)
    assert.equal(acquireLease(f.ctx.db, 'write:x:main', b, 60_000), true)
  } finally { f.cleanup() }
})

test('projects mode: discovery honours the stop file and enumeration prunes unreachable directories', () => {
  const root = mkdtempSync(join(tmpdir(), 'hm-projects-'))
  try {
    write(join(root, 'alpha'), 'README.md', '# A\n'); write(join(root, 'alpha'), 'docs/x/guide.md', '# G\n'); write(join(root, 'alpha'), 'src/deep/notes.md', '# N\n')
    write(join(root, 'beta'), STOP_FILE, ''); write(join(root, 'beta'), 'README.md', '# B\n')
    write(join(root, '.hidden'), 'README.md', '# H\n')
    const c = discoverCandidates(root, 1)
    assert.deepEqual(c.map(x => [x.name, x.excluded]), [['alpha', false], ['beta', true]])
    const include = ['*.md', 'docs/**/*.md']
    const en = enumerateFolder(join(root, 'alpha'), 100, d => include.some(g => minimatch(d, g, { partial: true })))
    assert.deepEqual(en.entries.map(e => e.path), ['README.md', 'docs/x/guide.md'])
    assert.equal(en.complete, true)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('a stop file added to a folder source root removes its documents on the next scan', async t => {
  const f = makeFixture(); t.after(f.cleanup)
  await scanAll(f.ctx)
  const count = () => Number((f.ctx.db.prepare("SELECT count(*) n FROM documents WHERE source='alpha-notes'").get() as any).n)
  assert.ok(count() > 0)
  write(f.folder, STOP_FILE, '')
  const r: any = await scanSource(f.ctx, 'alpha-notes')
  assert.equal(r.status, 'fresh'); assert.equal(count(), 0)
  rmSync(join(f.folder, STOP_FILE)); await scanSource(f.ctx, 'alpha-notes')
  assert.ok(count() > 0, 'removing the stop file brings the documents back')
})

test('breadcrumbs and result origins skip the source level when a project has only one source', async t => {
  const f = makeFixture(); t.after(f.cleanup)
  await scanAll(f.ctx)
  const solo = await (await f.get(`/documents/${docId('beta-git', 'guide.md')}`, E)).text()
  assert.match(solo, /class="breadcrumbs"><a href="\/search\?projects=beta">Beta project<\/a> \/ guide\.md/)
  assert.doesNotMatch(solo.split('class="breadcrumbs"')[1].split('</p>')[0], /Beta docs/)
  const multi = await (await f.get(`/documents/${docId('alpha-git', 'docs/setup.md')}`, E)).text()
  assert.match(multi.split('class="breadcrumbs"')[1].split('</p>')[0], /Alpha docs \(Git\)/, 'projects with several sources keep the source level')
  const results = await (await f.get('/search?q=deploy', E)).text()
  assert.match(results, /class="origin">Beta project \/ <code>guide\.md/)
})
