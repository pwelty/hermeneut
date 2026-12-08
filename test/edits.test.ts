// A12 Git happy path, A13 competing writes, A14 unrelated work, A15 push/restart recovery, A16 protected branch,
// A19 revocation phases for asynchronous operations
import test from 'node:test'
import assert from 'node:assert/strict'
import { writeFileSync, chmodSync, renameSync, rmSync, readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { makeFixture, scanAll, git, write, readRemoteFile, remoteHead, type Fixture } from './fixtures.ts'
import { docId } from '../src/indexer.ts'
import { executeOperation, submitEdit } from '../src/edits.ts'
import { drain, recover } from '../src/worker.ts'
import { principalForIdentity, tokenRevoke, grantRemove } from '../src/auth.ts'

const E = 'editor@example.test'
const README = docId('alpha-git', 'README.md')
const SETUP = docId('alpha-git', 'docs/setup.md')
const commitsOn = (remote: string, ref = 'main') => Number(execFileSync('git', ['--git-dir', remote, 'rev-list', '--count', ref], { encoding: 'utf8' }).trim())
const changedFiles = (remote: string, rev: string) => execFileSync('git', ['--git-dir', remote, 'diff-tree', '--no-commit-id', '--name-only', '-r', rev], { encoding: 'utf8' }).trim().split('\n')

async function apiDoc(f: Fixture, id: string, who = f.tokens.agent) { return (await f.get(`/api/v1/documents/${id}`, who)).json() }
async function apiEdit(f: Fixture, id: string, body: any, who = f.tokens.agent) {
  return f.get(`/api/v1/documents/${id}/edits`, who, { method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } })
}
const editor = (f: Fixture) => principalForIdentity(f.ctx.db, 'test', E)!

test('A12 API and browser edits produce one intended file delta, verified remote content and immediate reindex; no-op makes no commit', async t => {
  const f = makeFixture(); t.after(f.cleanup)
  await scanAll(f.ctx)
  const n0 = commitsOn(f.remoteA)
  const doc = await apiDoc(f, SETUP)
  const content = doc.content.replace('Run the installer.', 'Run the installer with the capybara flag.')
  const r = await apiEdit(f, SETUP, { expected_version: doc.version, content, commit_message: 'Document capybara flag', idempotency_key: 'happy-0001' })
  assert.equal(r.status, 202)
  const { operation } = await r.json()
  await drain(f.ctx)
  const op = (await (await f.get(`/api/v1/operations/${operation.id}`, f.tokens.agent)).json()).operation
  assert.equal(op.state, 'indexed', JSON.stringify(op))
  assert.equal(commitsOn(f.remoteA), n0 + 1)
  assert.equal(remoteHead(f.remoteA), op.verified_commit)
  assert.deepEqual(changedFiles(f.remoteA, op.verified_commit), ['docs/setup.md'])
  assert.equal(readRemoteFile(f.remoteA, 'main', 'docs/setup.md').toString(), content)
  const msg = execFileSync('git', ['--git-dir', f.remoteA, 'log', '-1', '--format=%B%n%an <%ae>'], { encoding: 'utf8' })
  assert.match(msg, /Document capybara flag/); assert.match(msg, /Hermeneut-Operation: op_/); assert.match(msg, /Hermeneut-Actor: agent-bot/); assert.match(msg, /Hermeneut Test <hermeneut@example.invalid>/)
  assert.equal((await (await f.get('/api/v1/search?q=capybara', E)).json()).total, 1, 'index updated immediately')
  // no-op
  const fresh = await apiDoc(f, SETUP)
  const noop = await apiEdit(f, SETUP, { expected_version: fresh.version, content: fresh.content, commit_message: 'nothing', idempotency_key: 'noop-00001' })
  assert.equal(noop.status, 200); assert.equal((await noop.json()).unchanged, true)
  assert.equal(commitsOn(f.remoteA), n0 + 1)
  // browser form: CRLF document stays CRLF even though forms submit CRLF/LF
  const crlfId = docId('alpha-git', 'docs/crlf.md')
  const edit = await (await f.get(`/documents/${crlfId}/edit`, E)).text()
  const version = /name="expected_version" value="([^"]+)"/.exec(edit)![1]
  const res = await f.post(`/documents/${crlfId}/edit`, E, { expected_version: version, idempotency_key: 'browser-0001', commit_message: 'Browser edit', action: 'save', content: '# Windows notes\n\nLine endings are CRLF here\nand there is now an edit' })
  assert.equal(res.status, 303)
  await drain(f.ctx)
  assert.equal(readRemoteFile(f.remoteA, 'main', 'docs/crlf.md').toString(), '# Windows notes\r\n\r\nLine endings are CRLF here\r\nand there is now an edit')
  const receipt = await (await f.get(res.headers.get('location')!, E)).text()
  assert.match(receipt, /Saved to source and indexed/)
  // preview never saves and is sanitized
  const prev = await f.post(`/documents/${SETUP}/edit`, E, { expected_version: 'x', idempotency_key: 'preview-001', commit_message: 'p', action: 'preview', content: '# T\n\n<script>alert(1)</script>new' })
  const ptxt = await prev.text()
  assert.ok(!ptxt.slice(ptxt.indexOf('Sanitized preview')).includes('<script>alert'))
  assert.match(ptxt, /class="add">\+&lt;script&gt;/)
})

test('A13 competing writes: stale index 409, remote race conflict, unrelated commits preserved, repeated branch movement stops', async t => {
  const f = makeFixture(); t.after(f.cleanup)
  await scanAll(f.ctx)
  const doc = await apiDoc(f, SETUP)
  // 1) another writer changes the same file on the remote after the editor opened it
  write(f.cloneA, 'docs/setup.md', '# Setup guide\n\nSomeone else edited this.\n')
  git(f.cloneA, 'commit', '-qam', 'other writer'); git(f.cloneA, 'push', '-q', 'origin', 'HEAD:main')
  const theirs = remoteHead(f.remoteA)
  const r = await apiEdit(f, SETUP, { expected_version: doc.version, content: doc.content + '\nMine.\n', commit_message: 'mine', idempotency_key: 'race-00001' })
  assert.equal(r.status, 202)
  const opId = (await r.json()).operation.id
  await drain(f.ctx)
  const op = (await (await f.get(`/api/v1/operations/${opId}`, f.tokens.agent)).json()).operation
  assert.equal(op.state, 'conflict'); assert.equal(op.conflict.current, '# Setup guide\n\nSomeone else edited this.\n'); assert.equal(op.submitted, doc.content + '\nMine.\n')
  assert.equal(remoteHead(f.remoteA), theirs, 'nothing pushed')
  const page = await (await f.get(`/operations/${opId}`, f.tokens.agent)).text()
  assert.match(page, /Reload the current version and reapply/); assert.ok(!/force/i.test(page))
  // 2) once the index has seen the change, a stale version is rejected immediately with 409
  await scanAll(f.ctx)
  const stale = await apiEdit(f, SETUP, { expected_version: doc.version, content: 'x', commit_message: 'stale', idempotency_key: 'stale-0001' })
  assert.equal(stale.status, 409); assert.equal((await stale.json()).error.code, 'stale_version')
  // 3) human and agent race on the same version: one wins, the other conflicts
  const d2 = await apiDoc(f, README)
  const a = submitEdit(f.ctx, editor(f), README, { expected_version: d2.version, content: d2.content + '\nhuman\n', commit_message: 'human', idempotency_key: 'human-0001' }) as any
  const b = await apiEdit(f, README, { expected_version: d2.version, content: d2.content + '\nagent\n', commit_message: 'agent', idempotency_key: 'agent-0001' })
  await drain(f.ctx)
  const states = [(await (await f.get(`/api/v1/operations/${a.operation.id}`, f.tokens.admin)).json()).operation.state, (await (await f.get(`/api/v1/operations/${(await b.json()).operation.id}`, f.tokens.admin)).json()).operation.state]
  assert.deepEqual(states.sort(), ['conflict', 'indexed'])
  // 4) unrelated remote commit between open and save is preserved
  const d3 = await apiDoc(f, docId('alpha-git', 'docs/dup-a.md'))
  git(f.cloneA, 'pull', '-q', 'origin', 'main')
  write(f.cloneA, 'docs/unrelated.md', '# Unrelated\n'); git(f.cloneA, 'add', '-A'); git(f.cloneA, 'commit', '-qm', 'unrelated'); git(f.cloneA, 'push', '-q', 'origin', 'HEAD:main')
  const unrelated = remoteHead(f.remoteA)
  const r4 = submitEdit(f.ctx, editor(f), d3.id, { expected_version: d3.version, content: d3.content + 'edit\n', commit_message: 'dup edit', idempotency_key: 'unrel-0001' }) as any
  await drain(f.ctx)
  const op4 = (await (await f.get(`/api/v1/operations/${r4.operation.id}`, f.tokens.admin)).json()).operation
  assert.equal(op4.state, 'indexed')
  assert.equal(op4.parent_commit, unrelated, 'built on the new tip')
  assert.equal(readRemoteFile(f.remoteA, 'main', 'docs/unrelated.md').toString(), '# Unrelated\n')
  // 5) the branch keeps moving during push: rebuild once, then stop with a retryable conflict
  const d5 = await apiDoc(f, docId('alpha-git', 'docs/nometa.md'))
  const r5 = submitEdit(f.ctx, editor(f), d5.id, { expected_version: d5.version, content: 'moving\n', commit_message: 'moving', idempotency_key: 'move-00001' }) as any
  let n = 0
  const mover = () => { git(f.cloneA, 'pull', '-q', 'origin', 'main'); write(f.cloneA, `docs/mover-${n++}.md`, 'x\n'); git(f.cloneA, 'add', '-A'); git(f.cloneA, 'commit', '-qm', 'mover'); git(f.cloneA, 'push', '-q', 'origin', 'HEAD:main') }
  const phase = await executeOperation(f.ctx, r5.operation.id, { beforePush: mover })
  assert.equal(phase, 'conflict'); assert.equal(n, 2)
  assert.notEqual(readRemoteFile(f.remoteA, 'main', 'docs/nometa.md').toString(), 'moving\n')
})

test('A14 unrelated developer work is never touched; the app uses its own bare cache', async t => {
  const f = makeFixture(); t.after(f.cleanup)
  await scanAll(f.ctx)
  write(f.cloneA, 'docs/setup.md', 'dirty working copy\n')
  write(f.cloneA, 'staged.md', 'staged\n'); git(f.cloneA, 'add', 'staged.md')
  write(f.cloneA, 'untracked.md', 'untracked\n')
  const status = git(f.cloneA, 'status', '--porcelain=v1')
  const doc = await apiDoc(f, README)
  await apiEdit(f, README, { expected_version: doc.version, content: doc.content + '\nedit\n', commit_message: 'edit', idempotency_key: 'a14-000001' })
  await drain(f.ctx)
  assert.equal(git(f.cloneA, 'status', '--porcelain=v1'), status)
  assert.equal(readFileSync(join(f.cloneA, 'docs/setup.md'), 'utf8'), 'dirty working copy\n')
  assert.equal(git(join(f.root, 'var/checkouts/alpha-git'), 'rev-parse', '--is-bare-repository'), 'true')
  assert.equal(readRemoteFile(f.remoteA, 'main', 'README.md').toString(), doc.content + '\nedit\n')
})

test('A15 push rejection, uncertain timeout, crash at each durable phase and idempotent retries never duplicate or lie', async t => {
  const f = makeFixture(); t.after(f.cleanup)
  await scanAll(f.ctx)
  const p = editor(f)
  const submit = async (id: string, suffix: string, key: string) => { const d = await apiDoc(f, id); return (submitEdit(f.ctx, p, id, { expected_version: d.version, content: d.content + suffix, commit_message: suffix.trim(), idempotency_key: key }) as any).operation.id as string }
  const state = (id: string) => (f.ctx.db.prepare('SELECT phase FROM operations WHERE id=?').get(id) as any).phase
  // (a) remote rejects the push (pre-receive hook): push_blocked, nothing published; retry after fix publishes once
  const hook = join(f.remoteA, 'hooks', 'pre-receive')
  writeFileSync(hook, '#!/bin/sh\necho "protected branch" >&2\nexit 1\n'); chmodSync(hook, 0o755)
  const n0 = commitsOn(f.remoteA)
  const a = await submit(README, '\nrejected\n', 'a15-reject-1')
  await drain(f.ctx)
  assert.equal(state(a), 'push_blocked'); assert.equal(commitsOn(f.remoteA), n0)
  rmSync(hook)
  assert.equal((await f.get(`/api/v1/operations/${a}/retry`, E, { method: 'POST', headers: { 'X-CSRF-Token': await f.csrf(E), Host: 'localhost' } })).status, 202)
  await drain(f.ctx)
  assert.equal(state(a), 'indexed'); assert.equal(commitsOn(f.remoteA), n0 + 1)
  // (b) remote unreachable at push time: verification_pending (not failure); recovery reconciles and publishes once
  const b = await submit(SETUP, '\ntimeout-before\n', 'a15-before-1')
  assert.equal(await executeOperation(f.ctx, b, { beforePush: () => renameSync(f.remoteA, f.remoteA + '.x') }), 'verification_pending')
  renameSync(f.remoteA + '.x', f.remoteA)
  assert.equal(commitsOn(f.remoteA), n0 + 1)
  recover(f.ctx); await drain(f.ctx)
  assert.equal(state(b), 'indexed'); assert.equal(commitsOn(f.remoteA), n0 + 2)
  // (c) crash after the remote accepted the push but before recording it: recovery proves arrival, no second commit
  const c = await submit(docId('alpha-git', 'docs/dup-a.md'), '\ncrash-after\n', 'a15-after-01')
  await assert.rejects(executeOperation(f.ctx, c, { afterPush: () => { throw new Error('killed') } }))
  assert.equal(state(c), 'committed'); assert.equal(commitsOn(f.remoteA), n0 + 3)
  f.ctx.db.prepare('DELETE FROM leases').run() // the killed process' lease is gone
  recover(f.ctx); await drain(f.ctx)
  assert.equal(state(c), 'indexed'); assert.equal(commitsOn(f.remoteA), n0 + 3, 'no duplicate publication')
  // (d) crash after commit, before push
  const d = await submit(docId('alpha-git', 'docs/dup-b.md'), '\ncrash-before\n', 'a15-cbefore1')
  await assert.rejects(executeOperation(f.ctx, d, { beforePush: () => { throw new Error('killed') } }))
  assert.equal(state(d), 'committed'); assert.equal(commitsOn(f.remoteA), n0 + 3)
  f.ctx.db.prepare('DELETE FROM leases').run()
  recover(f.ctx); await drain(f.ctx)
  assert.equal(state(d), 'indexed'); assert.equal(commitsOn(f.remoteA), n0 + 4)
  // (e) crash right after intent was persisted (prepared): recovery completes it
  const e = await submit(docId('alpha-git', 'docs/nometa.md'), '\nprepared\n', 'a15-prep-001')
  f.ctx.db.prepare("DELETE FROM jobs").run() // the queued job was lost with the process
  recover(f.ctx); await drain(f.ctx)
  assert.equal(state(e), 'indexed'); assert.equal(commitsOn(f.remoteA), n0 + 5)
  // (f) idempotency: same key + same payload returns the original operation; different payload is 409
  const doc = await apiDoc(f, docId('alpha-git', 'pages/about.html'))
  const body = { expected_version: doc.version, content: doc.content.replace('pelicans', 'pelicans and storks'), commit_message: 'storks', idempotency_key: 'idem-000001' }
  const r1 = await (await apiEdit(f, doc.id, body)).json()
  const r2 = await (await apiEdit(f, doc.id, body)).json()
  assert.equal(r1.operation.id, r2.operation.id); assert.equal(r2.replay, true)
  const r3 = await apiEdit(f, doc.id, { ...body, content: 'different' })
  assert.equal(r3.status, 409); assert.equal((await r3.json()).error.code, 'idempotency_mismatch')
  await drain(f.ctx)
  assert.equal(commitsOn(f.remoteA), n0 + 6)
  // the receipt never claims "saved" without verification
  const events = (f.ctx.db.prepare('SELECT phase FROM operation_events WHERE operation=? ORDER BY id').all(b) as any[]).map(r => r.phase)
  assert.ok(events.indexOf('verification_pending') < events.indexOf('published'))
})

test('A16 review-branch mode pushes an operation branch and leaves the target branch and index unchanged', async t => {
  const f = makeFixture(); t.after(f.cleanup)
  await scanAll(f.ctx)
  const id = docId('beta-git', 'guide.md')
  const head = remoteHead(f.remoteB)
  const doc = await apiDoc(f, id)
  const r = await (await apiEdit(f, id, { expected_version: doc.version, content: doc.content + '\nReviewed change.\n', commit_message: 'needs review', idempotency_key: 'branch-0001' })).json()
  await drain(f.ctx)
  const op = (await (await f.get(`/api/v1/operations/${r.operation.id}`, f.tokens.agent)).json()).operation
  assert.equal(op.state, 'review_required'); assert.equal(op.target_ref, `hermeneut/${op.id}`)
  assert.equal(remoteHead(f.remoteB), head, 'target branch unchanged')
  assert.equal(readRemoteFile(f.remoteB, op.target_ref, 'guide.md').toString(), doc.content + '\nReviewed change.\n')
  assert.equal((await (await f.get('/api/v1/search?q=reviewed', E)).json()).total, 0, 'index still reflects the target branch')
})

test('A19 revocation at queued, pre-dispatch and post-dispatch/restart phases', async t => {
  const f = makeFixture(); t.after(f.cleanup)
  await scanAll(f.ctx)
  const state = (id: string) => (f.ctx.db.prepare('SELECT phase FROM operations WHERE id=?').get(id) as any).phase
  const tokenId = (f.ctx.db.prepare("SELECT id FROM api_tokens ORDER BY created_at, rowid LIMIT 1").get() as any).id // tokens.agent
  const n0 = commitsOn(f.remoteA)
  // queued then revoked
  let d = await apiDoc(f, README)
  const q = (await (await apiEdit(f, README, { expected_version: d.version, content: d.content + '\nq\n', commit_message: 'q', idempotency_key: 'rev-queued1' })).json()).operation.id
  grantRemove(f.ctx.db, 'break-glass', 'test', 'agent-bot', 'alpha-git')
  await drain(f.ctx)
  assert.equal(state(q), 'cancelled_before_publication'); assert.equal(commitsOn(f.remoteA), n0)
  assert.equal((await f.get(`/api/v1/operations/${q}`, f.tokens.agent)).status, 404, 'revoked actor cannot read the retained buffer')
  // pre-dispatch revocation (after commit, before push)
  const p = principalForIdentity(f.ctx.db, 'test', E)!
  d = await apiDoc(f, README, f.tokens.admin)
  const pre = (submitEdit(f.ctx, p, README, { expected_version: d.version, content: d.content + '\npre\n', commit_message: 'pre', idempotency_key: 'rev-pre0001' }) as any).operation.id
  assert.equal(await executeOperation(f.ctx, pre, { beforePush: () => grantRemove(f.ctx.db, 'break-glass', 'test', E, 'alpha-git') }), 'cancelled_before_publication')
  assert.equal(commitsOn(f.remoteA), n0)
  // post-dispatch revocation followed by restart: reconciliation records publication before revocation
  d = await apiDoc(f, SETUP, f.tokens.admin)
  const ap = principalForIdentity(f.ctx.db, 'test', 'admin@example.test')!
  const post = (submitEdit(f.ctx, ap, SETUP, { expected_version: d.version, content: d.content + '\npost\n', commit_message: 'post', idempotency_key: 'rev-post001' }) as any).operation.id
  await assert.rejects(executeOperation(f.ctx, post, { afterPush: () => { grantRemove(f.ctx.db, 'break-glass', 'test', 'admin@example.test', 'alpha-git'); throw new Error('killed') } }))
  f.ctx.db.prepare('DELETE FROM leases').run()
  recover(f.ctx); await drain(f.ctx)
  assert.equal(state(post), 'published_before_revocation'); assert.equal(commitsOn(f.remoteA), n0 + 1)
  void tokenId; void tokenRevoke
})
