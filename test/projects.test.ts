// Projects mode keeps adopting while it serves: a folder added under the root becomes a searchable project, and a
// removed one drops out, without a restart.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import { createServer } from 'node:net'

const freePort = () => new Promise<number>(r => { const s = createServer().listen(0, '127.0.0.1', () => { const p = (s.address() as any).port; s.close(() => r(p)) }) })
const until = async (f: () => Promise<boolean>, ms = 20000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await f()) return true; await new Promise(r => setTimeout(r, 300)) } return false }

test('a folder added under the projects root is adopted and searchable without a restart, and dropped when removed', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'hm-projects-')), root = join(dir, 'projects')
  mkdirSync(join(root, 'first'), { recursive: true }); writeFileSync(join(root, 'first', 'README.md'), '# First project\n')
  const port = await freePort()
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'scripts/projects.ts', '--root', root, '--port', String(port), '--identity', 'tester@localhost'],
    { env: { ...process.env, HERMENEUT_PROJECTS_DIR: join(dir, 'ws'), HERMENEUT_READOPT_SECONDS: '1' }, stdio: 'ignore' })
  t.after(() => { child.kill(); rmSync(dir, { recursive: true, force: true }) })
  const search = async (q: string) => { try { return await (await fetch(`http://127.0.0.1:${port}/search?q=${q}`)).text() } catch { return '' } }
  assert.ok(await until(async () => (await search('first')).includes('First project')), 'server came up with the first project')

  mkdirSync(join(root, 'weather-station', 'docs'), { recursive: true })
  writeFileSync(join(root, 'weather-station', 'docs', 'concept.md'), '# Weather station concept\n\nPressure and flow.\n')
  assert.ok(await until(async () => (await search('pressure')).includes('Weather station concept')), 'new folder adopted and indexed')

  // Docs in any subfolder are picked up; build output and dependencies are not.
  const nested = join(root, 'nested')
  mkdirSync(join(nested, 'notes', 'ideas'), { recursive: true }); mkdirSync(join(nested, 'node_modules', 'x'), { recursive: true }); mkdirSync(join(nested, 'build-mac'), { recursive: true })
  writeFileSync(join(nested, 'node_modules', 'x', 'README.md'), '# Dependency readme\n\nQuixotic turbine.\n')
  writeFileSync(join(nested, 'build-mac', 'LoremIpsum.txt'), 'Quixotic turbine lorem.\n')
  writeFileSync(join(nested, 'notes', 'ideas', 'valve.md'), '# Valve idea\n\nQuixotic turbine.\n')
  assert.ok(await until(async () => (await search('quixotic')).includes('Valve idea')), 'nested notes folder indexed')
  const hits = await search('quixotic')
  assert.ok(!hits.includes('Dependency readme') && !hits.includes('LoremIpsum'), 'node_modules and build output skipped')

  rmSync(join(root, 'weather-station'), { recursive: true })
  assert.ok(await until(async () => !(await search('pressure')).includes('Weather station concept')), 'removed folder dropped')
})

test('settings choose what is walked: two roots, an extra skipped folder, only Markdown, worktrees left out', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'hm-projects-')), a = join(dir, 'a'), b = join(dir, 'b')
  mkdirSync(join(a, 'alpha', 'scratch'), { recursive: true }); mkdirSync(join(b, 'beta'), { recursive: true }); mkdirSync(join(b, 'beta-wt'), { recursive: true })
  writeFileSync(join(a, 'alpha', 'README.md'), '# Alpha overview\n\nMarmalade.\n')
  writeFileSync(join(a, 'alpha', 'scratch', 'draft.md'), '# Scratch draft\n\nMarmalade.\n')
  writeFileSync(join(a, 'alpha', 'notes.txt'), 'Marmalade plain notes.\n')
  writeFileSync(join(b, 'beta', 'README.md'), '# Beta overview\n\nMarmalade.\n')
  writeFileSync(join(b, 'beta-wt', '.git'), 'gitdir: ../beta/.git/worktrees/beta-wt\n'); writeFileSync(join(b, 'beta-wt', 'README.md'), '# Worktree copy\n\nMarmalade.\n')
  const port = await freePort()
  const { delimiter } = await import('node:path')
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'scripts/projects.ts', '--port', String(port), '--identity', 'tester@localhost'],
    { env: { ...process.env, HERMENEUT_PROJECTS_DIR: join(dir, 'ws'), HERMENEUT_ROOTS: [a, b].join(delimiter), HERMENEUT_SKIP_DIRS: '+scratch', HERMENEUT_FILE_TYPES: 'md' }, stdio: 'ignore' })
  t.after(() => { child.kill(); rmSync(dir, { recursive: true, force: true }) })
  const search = async (q: string) => { try { return await (await fetch(`http://127.0.0.1:${port}/search?q=${q}`)).text() } catch { return '' } }
  assert.ok(await until(async () => { const h = await search('marmalade'); return h.includes('Alpha overview') && h.includes('Beta overview') }), 'both roots adopted')
  const hits = await search('marmalade')
  assert.ok(!hits.includes('Scratch draft'), 'extra skipped folder left out')
  assert.ok(!hits.includes('notes.txt') && !hits.includes('plain notes'), 'txt not read when only md is chosen')
  assert.ok(!hits.includes('Worktree copy'), 'worktree left out')
})

test('every option can come from the environment, as the Docker image runs it: Tailscale sign-in for the named admin', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'hm-projects-')), root = join(dir, 'projects')
  mkdirSync(join(root, 'solo'), { recursive: true }); writeFileSync(join(root, 'solo', 'README.md'), '# Solo project\n\nHeliotrope.\n')
  const port = await freePort()
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'scripts/projects.ts'],
    { env: { ...process.env, HERMENEUT_PROJECTS_DIR: join(dir, 'ws'), HERMENEUT_ROOTS: root, HERMENEUT_PORT: String(port), HERMENEUT_AUTH_MODE: 'tailscale', HERMENEUT_ADMIN: 'owner@example.com', HERMENEUT_ORIGIN: `http://127.0.0.1:${port}` }, stdio: 'ignore' })
  t.after(() => { child.kill(); rmSync(dir, { recursive: true, force: true }) })
  const get = async (login?: string) => { try { const r = await fetch(`http://127.0.0.1:${port}/search?q=heliotrope`, { headers: login ? { 'Tailscale-User-Login': login } : {} }); return { status: r.status, text: await r.text() } } catch { return { status: 0, text: '' } } }
  assert.ok(await until(async () => (await get('owner@example.com')).text.includes('Solo project')), 'the admin named in HERMENEUT_ADMIN is signed in by Tailscale identity')
  assert.equal((await get()).status, 401, 'no identity header: not signed in')
  assert.equal((await get('stranger@example.com')).status, 403, 'a tailnet user who is not a member is refused')
})
