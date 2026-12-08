// Builds a disposable local demonstration workspace (no private data, no real remotes):
//   npm run demo            -> creates var/demo with two projects and starts the site on 127.0.0.1:3000
//   npm run demo -- --setup -> only creates/refreshes the workspace
// It indexes a bare copy of this repository's documentation plus a small notes project, and enrolls
// demo@localhost as admin with write access to the disposable copies only.
import { execFileSync, spawn } from 'node:child_process'
import { mkdirSync, writeFileSync, existsSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'

const root = resolve(process.env.HERMENEUT_DEMO_DIR ?? 'var/demo')
const repo = resolve('.')
const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 'Demo', GIT_AUTHOR_EMAIL: 'demo@example.invalid', GIT_COMMITTER_NAME: 'Demo', GIT_COMMITTER_EMAIL: 'demo@example.invalid' }
const git = (cwd: string, ...a: string[]) => execFileSync('git', ['-c', 'init.defaultBranch=main', ...a], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim()
const put = (dir: string, rel: string, text: string) => { mkdirSync(join(dir, rel, '..'), { recursive: true }); writeFileSync(join(dir, rel), text) }

if (process.argv.includes('--reset') && existsSync(root)) rmSync(root, { recursive: true, force: true })
if (!existsSync(join(root, 'config', 'sources.yaml'))) {
  mkdirSync(join(root, 'remotes'), { recursive: true })
  git(root, 'clone', '-q', '--bare', '--no-hardlinks', repo, join(root, 'remotes', 'hermeneut.git'))
  const head = git(repo, 'rev-parse', '--abbrev-ref', 'HEAD')
  git(join(root, 'remotes', 'hermeneut.git'), 'symbolic-ref', 'HEAD', `refs/heads/${head}`)
  if (head !== 'main') git(join(root, 'remotes', 'hermeneut.git'), 'branch', '-f', 'main', head)
  const garden = join(root, 'work', 'garden')
  mkdirSync(garden, { recursive: true }); git(garden, 'init', '-q')
  put(garden, 'README.md', '---\ntitle: Garden notebook\ntags: [garden, procedure]\ndate: 2026-04-02\n---\n# Garden\n\nHow to prepare beds in spring. See [watering](care/watering.md).\n')
  put(garden, 'care/watering.md', '---\ntags: [garden]\ncategories: [Care]\n---\n# Watering runbook\n\nWater deeply twice a week. Check soil moisture first.\n\n| Bed | Days |\n|---|---|\n| Tomatoes | Mon, Thu |\n| Herbs | Sat |\n')
  put(garden, 'care/pests.md', '# Pests\n\nAphids: spray with soapy water. Slugs: copper tape.\n')
  git(garden, 'add', '-A'); git(garden, 'commit', '-qm', 'garden notes')
  mkdirSync(join(root, 'remotes', 'garden.git')); git(join(root, 'remotes', 'garden.git'), 'init', '-q', '--bare')
  git(garden, 'push', '-q', join(root, 'remotes', 'garden.git'), 'HEAD:main')
  put(join(root, 'notes'), 'ideas.md', '# Loose ideas\n\nUncommitted working notes live in a folder source.\n')
  mkdirSync(join(root, 'config'), { recursive: true })
  writeFileSync(join(root, 'config', 'sources.yaml'), `schema_version: 1
workspace: demo
scan:
  interval_seconds: 300
  concurrency: 2
  max_text_bytes: 2097152
  max_asset_bytes: 10485760
  max_documents_per_source: 50000
projects:
  - id: hermeneut
    label: Hermeneut
    sources:
      - id: hermeneut-docs
        label: Hermeneut specification (demo copy)
        kind: git
        remote: ${root}/remotes/hermeneut.git
        branch: main
        checkout: ${root}/var/checkouts/hermeneut-docs
        include: ['**/*.md']
        exclude: ['node_modules/**']
        formats: [markdown]
        write:
          enabled: true
          mode: direct
          push_effects: Disposable demo remote only.
  - id: garden
    label: Garden
    sources:
      - id: garden-git
        label: Garden notebook
        kind: git
        remote: ${root}/remotes/garden.git
        branch: main
        checkout: ${root}/var/checkouts/garden-git
        include: ['**/*.md']
        formats: [markdown]
        metadata:
          date_keys: [date]
        write:
          enabled: true
          mode: branch
          push_effects: Disposable demo remote; edits go to review branches.
      - id: garden-notes
        label: Garden loose notes (filesystem)
        kind: folder
        root: ${root}/notes
        include: ['**/*.md']
        formats: [markdown]
`)
  writeFileSync(join(root, 'config', 'views.yaml'), `schema_version: 1
workspace: demo
default_theme: library-light
themes: [library-light, reading-dark]
appearance: {}
defaults:
  layout: library
  results: list
  density: comfortable
  sort: relevance
views:
  - id: procedures
    label: Procedures across projects
    query: '"how to" OR runbook'
    filters: {}
    group_by: project
  - id: decisions
    label: Decisions and requirements
    query: decision OR requirement
    filters: {projects: [hermeneut]}
    results: table
    group_by: none
navigation:
  - id: procedures-link
    label: Procedures
    view: procedures
  - id: decisions-link
    label: Decisions
    view: decisions
  - id: projects
    label: Projects
    dynamic_group: project
  - id: tags
    label: Source tags
    dynamic_group: tag
`)
}
const demoEnv = { ...process.env, HERMENEUT_CONFIG_DIR: join(root, 'config'), HERMENEUT_DATA_DIR: join(root, 'var'), HERMENEUT_TEST_MODE: '1', HERMENEUT_AUTH_MODE: 'dev', HERMENEUT_DEV_IDENTITY: 'demo@localhost', HERMENEUT_EMBEDDED_WORKER: '1', HERMENEUT_BUILD_SHA: git(repo, 'rev-parse', 'HEAD'), NODE_NO_WARNINGS: '1' }
const cli = (...a: string[]) => execFileSync(process.execPath, ['src/cli.ts', ...a], { env: demoEnv, stdio: ['ignore', 'pipe', 'pipe'] }).toString()
try { cli('admin', 'bootstrap', '--identity', 'demo@localhost', '--reason', 'demo') } catch { /* already bootstrapped */ }
for (const s of ['hermeneut-docs', 'garden-git', 'garden-notes']) cli('admin', 'source-grant', 'set', '--as', 'demo@localhost', '--identity', 'demo@localhost', '--source', s, '--access', 'write')
console.log(cli('scan'))
if (process.argv.includes('--setup')) process.exit(0)
console.log(`Demo ready: http://127.0.0.1:${process.env.HERMENEUT_PORT ?? 3000} (identity demo@localhost, dev auth, loopback only)`)
spawn(process.execPath, ['src/server.ts'], { env: demoEnv, stdio: 'inherit' })
