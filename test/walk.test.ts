// Projects mode's walk settings: defaults keep today's behaviour, env vars replace (or with + extend) each list.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { walkSettings, projectRules, skipProject, DEFAULTS } from '../src/walk.ts'

test('defaults: md, html and txt, build folders and tool-input files skipped, worktrees and .zip folders skipped', () => {
  const s = walkSettings({})
  assert.deepEqual(s.fileTypes, ['md', 'html', 'txt'])
  assert.deepEqual(s.skipDirs, DEFAULTS.HERMENEUT_SKIP_DIRS)
  assert.equal(s.skipWorktrees, true)
  const r = projectRules(s, '/nonexistent')
  assert.deepEqual(r.include, ['**/*.md', '**/*.html', '**/*.txt'])
  assert.deepEqual(r.formats, ['markdown', 'html', 'text'])
  for (const g of ['.env*', '**/node_modules/**', '**/build-*/**', 'hermeneut-exclude.txt', '**/requirements*.txt']) assert.ok(r.exclude.includes(g), g)
})

test('a list replaces the default, + adds to it, none empties it; empty means default', () => {
  assert.deepEqual(walkSettings({ HERMENEUT_FILE_TYPES: 'md, markdown' }).fileTypes, ['md', 'markdown'])
  assert.deepEqual(walkSettings({ HERMENEUT_SKIP_DIRS: 'dist,tmp' }).skipDirs, ['dist', 'tmp'])
  assert.deepEqual(walkSettings({ HERMENEUT_SKIP_DIRS: '+tmp' }).skipDirs, [...DEFAULTS.HERMENEUT_SKIP_DIRS, 'tmp'])
  assert.deepEqual(walkSettings({ HERMENEUT_SKIP_DIRS: 'none' }).skipDirs, [])
  assert.deepEqual(walkSettings({ HERMENEUT_EXCLUDE: '' }).exclude, DEFAULTS.HERMENEUT_EXCLUDE)
  assert.deepEqual(projectRules(walkSettings({ HERMENEUT_FILE_TYPES: 'htm,.html' }), '/x').formats, ['html'])
  assert.equal(walkSettings({ HERMENEUT_SKIP_WORKTREES: 'false' }).skipWorktrees, false)
})

test('bad values fail with a message naming the setting', () => {
  assert.throws(() => walkSettings({ HERMENEUT_FILE_TYPES: 'pdf' }), /HERMENEUT_FILE_TYPES: pdf/)
  assert.throws(() => walkSettings({ HERMENEUT_FILE_TYPES: 'none' }), /at least one/)
  assert.throws(() => walkSettings({ HERMENEUT_SKIP_DIRS: 'docs/old' }), /HERMENEUT_SKIP_DIRS/)
  assert.throws(() => walkSettings({ HERMENEUT_SKIP_WORKTREES: 'maybe' }), /HERMENEUT_SKIP_WORKTREES/)
})

test('git worktrees are skipped at the top level and one level down, unless turned off', t => {
  const root = mkdtempSync(join(tmpdir(), 'hm-walk-')); t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, 'wt')); writeFileSync(join(root, 'wt', '.git'), 'gitdir: ../main/.git/worktrees/wt\n')
  mkdirSync(join(root, 'main', '.git'), { recursive: true }); mkdirSync(join(root, 'main', 'feature-x')); writeFileSync(join(root, 'main', 'feature-x', '.git'), 'gitdir: x\n')
  mkdirSync(join(root, 'old.zip'))
  const on = walkSettings({}), off = walkSettings({ HERMENEUT_SKIP_WORKTREES: 'no', HERMENEUT_SKIP_PROJECTS: 'none' })
  assert.equal(skipProject(on, 'wt', join(root, 'wt')), true)
  assert.equal(skipProject(on, 'main', join(root, 'main')), false)
  assert.equal(skipProject(on, 'old.zip', join(root, 'old.zip')), true)
  assert.equal(skipProject(off, 'wt', join(root, 'wt')), false)
  assert.equal(skipProject(off, 'old.zip', join(root, 'old.zip')), false)
  assert.ok(projectRules(on, join(root, 'main')).exclude.includes('feature-x/**'))
  assert.ok(!projectRules(off, join(root, 'main')).exclude.includes('feature-x/**'))
})

test("the Docker copier's defaults match these (deploy/tailscale/mirror/mirror.sh)", () => {
  const sh = readFileSync('deploy/tailscale/mirror/mirror.sh', 'utf8')
  for (const name of ['HERMENEUT_FILE_TYPES', 'HERMENEUT_SKIP_DIRS', 'HERMENEUT_SKIP_PROJECTS'] as const) {
    const m = new RegExp(`setting ${name} '([^']*)'`).exec(sh)
    assert.ok(m, `${name} read by mirror.sh`)
    assert.deepEqual(m![1].split(','), DEFAULTS[name], name)
  }
  assert.match(sh, /HERMENEUT_SKIP_WORKTREES:-true/)
})
