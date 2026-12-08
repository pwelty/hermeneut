// hermeneut.conf: a project's own list of extra files to index (and ! patterns to leave out), read on every scan,
// and the copier's translation of the same file into rclone filter rules.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { makeFixture } from './fixtures.ts'
import { parseProjectConf, CONF_FILE } from '../src/projectconf.ts'
import { scanSource } from '../src/indexer.ts'

const write = (root: string, rel: string, text: string) => { mkdirSync(dirname(join(root, rel)), { recursive: true }); writeFileSync(join(root, rel), text) }

test('parses includes, ! excludes, comments and folder shorthand, and refuses traversal', () => {
  const c = parseProjectConf('# notes\n\n**/*.md\n  !website/public/  \n./books/**/*.txt\n/abs/*.md\n../up/*.md\n!a/../b\nx\\y\n')
  assert.deepEqual(c.include, ['**/*.md', 'books/**/*.txt', 'abs/*.md'])
  assert.deepEqual(c.exclude, ['website/public/**'])
  assert.equal(c.issues.length, 3)
})

test('a folder with hermeneut.conf indexes what it names; edits apply on the next scan; no conf keeps the default rule', async t => {
  const f = makeFixture(); t.after(f.cleanup)
  // The folder source as projects mode generates it: root and docs/ only, following hermeneut.conf.
  f.reconfigure(f.sourcesYaml().replace(`root: ${f.folder}\n        include: ['**/*.md']`, `root: ${f.folder}\n        project_conf: true\n        include: ['*.md', 'docs/**/*.md']`))
  write(f.folder, 'Vault/Notes/heron.md', '# Heron field notes\n')
  write(f.folder, 'site/public/index.md', '# Generated\n')
  write(f.folder, '.corpus/copy.md', '# Hidden copy\n')
  write(f.folder, 'secrets/key.md', '# Secret\n')
  const paths = () => (f.ctx.db.prepare("SELECT path FROM documents WHERE source='alpha-notes' ORDER BY path").all() as any[]).map(r => r.path)

  await scanSource(f.ctx, 'alpha-notes')
  assert.deepEqual(paths(), ['todo.md'], 'without a conf only the default rule applies')

  write(f.folder, CONF_FILE, '**/*.md\n!site/public/**\n')
  await scanSource(f.ctx, 'alpha-notes')
  assert.deepEqual(paths(), ['Vault/Notes/heron.md', 'nested/deep.md', 'todo.md'], 'hidden folders, secrets and ! patterns stay out')

  write(f.folder, CONF_FILE, '**/*.md\n!site/public/**\n!Vault/**\n')
  await scanSource(f.ctx, 'alpha-notes')
  assert.deepEqual(paths(), ['nested/deep.md', 'todo.md'], 'an edit removes documents on the next scan')

  write(f.folder, CONF_FILE, '!**\n')
  await scanSource(f.ctx, 'alpha-notes')
  assert.deepEqual(paths(), [], '!** drops the whole project, default rule included')

  rmSync(join(f.folder, CONF_FILE))
  await scanSource(f.ctx, 'alpha-notes')
  assert.deepEqual(paths(), ['todo.md'])
})

test('a source that does not opt in ignores hermeneut.conf', async t => {
  const f = makeFixture(); t.after(f.cleanup)
  write(f.folder, CONF_FILE, '!**\n')
  await scanSource(f.ctx, 'alpha-notes')
  assert.ok((f.ctx.db.prepare("SELECT count(*) n FROM documents WHERE source='alpha-notes'").get() as any).n > 0)
})

test('the copier turns the conf into rclone rules for that folder only, excludes first', t => {
  try { execFileSync('awk', ['BEGIN{}']) } catch { t.skip('awk not installed'); return }
  const rules = execFileSync('awk', ['-f', 'deploy/tailscale/mirror/conf-rules.awk'], {
    env: { ...process.env, P: 'poly\\[1\\]' },
    input: '# c\n**/*.md\nwork-log/ideas/*.html\nnotes/\n!website/public/**\n../x.md\n*.typ\n',
  }).toString().trim().split('\n')
  assert.deepEqual(rules, [
    '+ /poly\\[1\\]/hermeneut.conf',
    '- /poly\\[1\\]/website/public/**',
    '+ /poly\\[1\\]/**.md',
    '+ /poly\\[1\\]/work-log/ideas/*.html',
    ...['md', 'markdown', 'html', 'htm', 'txt'].map(e => `+ /poly\\[1\\]/notes/**.${e}`),
  ])
})
