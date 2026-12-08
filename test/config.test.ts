// A01 Configuration
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseSourcesConfig, parseViewsConfig, ConfigError } from '../src/config.ts'
import { makeFixture } from './fixtures.ts'

const THEMES = ['library-light', 'reading-dark']
const base = readFileSync(new URL('../examples/sources.yaml', import.meta.url), 'utf8')
const views = readFileSync(new URL('../examples/views.yaml', import.meta.url), 'utf8')
const rejects = (yaml: string, pattern: RegExp, viewsFile = false) => assert.throws(() => viewsFile ? parseViewsConfig(yaml, 'views.yaml', THEMES) : parseSourcesConfig(yaml), (e: any) => e instanceof ConfigError && pattern.test(e.message))

test('A01 bundled examples validate', () => {
  const s = parseSourcesConfig(base)
  assert.equal(s.sources.length, 2)
  assert.ok(s.sources[0].exclude.includes('**/.env*'), 'secret-bearing patterns are always excluded')
  const v = parseViewsConfig(views, 'views.yaml', THEMES)
  assert.equal(v.views.length, 2)
})

test('A01 rejects unknown keys, duplicates, bad versions, types and traversal with line numbers', () => {
  rejects(base.replace('workspace: personal', 'workspace: personal\nsurprise: 1'), /surprise: unknown key \(line 3\)/)
  rejects(base.replace('workspace: personal', 'workspace: personal\nworkspace: again'), /unique|duplicate/i)
  rejects(base.replace('schema_version: 1', 'schema_version: 2'), /unsupported schema_version/)
  rejects(base.replace('interval_seconds: 300', 'interval_seconds: "300"'), /interval_seconds: must be an integer/)
  rejects(base.replace('interval_seconds: 300', 'interval_seconds: 5'), /interval_seconds/)
  rejects(base.replace("subdir: ''", 'subdir: ../escape'), /subdir: must be a normalized relative path/)
  rejects(base.replace("include: ['**/*.md', '**/*.markdown', '**/*.html']", "include: ['../**/*.md']"), /relative glob without traversal/)
  rejects(base.replace('root: /srv/projects/example-project/game-notes', 'root: relative/path'), /normalized absolute path/)
  rejects(base.replace('id: example-git', 'id: Example Git'), /invalid value/)
  rejects(base.replace('id: example-folder', 'id: example-git'), /duplicate source id/)
})

test('A01 rejects aliases, alias bombs and custom tags', () => {
  rejects(`a: &x [1,2]\nb: *x\n${base}`, /alias|anchor/i)
  const bomb = 'x0: &a0 [lol,lol]\n' + Array.from({ length: 8 }, (_, i) => `x${i + 1}: &a${i + 1} [*a${i},*a${i}]`).join('\n') + '\n'
  rejects(bomb + base, /alias|anchor/i)
  rejects(base.replace('workspace: personal', 'workspace: !secret personal'), /tag/i)
})

test('A01 rejects unsafe source policies', () => {
  rejects(base.replace('remote: ssh://git@example.invalid/owner/project.git', 'remote: /tmp/local.git'), /local-path remotes are only permitted in isolated test mode/)
  rejects(base.replace('remote: ssh://git@example.invalid/owner/project.git', 'remote: https://user:pw@example.invalid/x.git'), /credentials must not be embedded/)
  rejects(base.replace(/write:\n          enabled: false\n          mode: disabled\n      - id: example-folder/, 'write:\n          enabled: true\n          mode: direct\n      - id: example-folder'), /push_effects: required/)
  // folder writes need the cooperative contract and are not offered in this release
  const folderWrite = base.trimEnd().replace(/write:\n          enabled: false\n          mode: disabled$/, 'write:\n          enabled: true\n          mode: folder-cooperative\n          folder_lock_contract: true')
  rejects(folderWrite, /cooperative folder editing is not implemented/)
  rejects(base.replace('kind: folder', 'kind: folder\n        remote: ssh://x/y.git'), /not allowed for folder sources/)
})

test('A01 views: navigation targets, cycles and appearance tokens validated', () => {
  rejects(views.replace('view: procedures', 'view: nope'), /unknown view nope/, true)
  rejects(views.replace('view: procedures', 'view: procedures\n    dynamic_group: tag'), /exactly one of view or dynamic_group/, true)
  rejects(views.replace('accent: "#7c3aed"', 'accent: "red; background:url(x)"'), /accent: invalid value/, true)
  rejects(views.replace('default_theme: library-light', 'default_theme: unknown-theme'), /must be listed in themes/, true)
  rejects(views + '  - id: child\n    label: Child\n    dynamic_group: source\n    parent: native-tags\n  - id: native-tags\n    label: dup\n    dynamic_group: tag\n', /duplicate navigation id/, true)
})

test('A01 invalid reload keeps the previous valid configuration and reports the error', t => {
  const f = makeFixture(); t.after(f.cleanup)
  const file = join(f.root, 'config', 'sources.yaml')
  const good = readFileSync(file, 'utf8')
  const before = f.ctx.config.sources.hash
  writeFileSync(file, good.replace('schema_version: 1', 'schema_version: 9'))
  f.ctx.config.reload()
  assert.equal(f.ctx.config.sources.hash, before)
  assert.match(f.ctx.config.errors[0].message, /unsupported schema_version/)
  writeFileSync(file, good.replace('Alpha project', 'Alpha project renamed'))
  assert.equal(f.ctx.config.reload(), true)
  assert.equal(f.ctx.config.sources.projects[0].label, 'Alpha project renamed')
  assert.equal(f.ctx.config.errors.length, 0)
})
