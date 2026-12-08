// Disposable, isolated fixture workspace: two bare Git remotes, working clones that act as
// competing writers, a folder source, hostile/edge-case documents and test identities.
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, symlinkSync, readFileSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { ConfigStore } from '../src/config.ts'
import { openDatabase } from '../src/db.ts'
import { loadThemes } from '../src/ui/theme.ts'
import { createApp } from '../src/app.ts'
import { bootstrap, memberAdd, grantSet, tokenIssue } from '../src/auth.ts'
import type { Ctx } from '../src/indexer.ts'

export const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64')
const GITENV = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid', GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid' }
export const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'init.defaultBranch=main', '-c', 'protocol.file.allow=always', ...args], { cwd, env: GITENV, encoding: 'utf8' }).trim()

export function write(root: string, rel: string, content: string | Buffer) { mkdirSync(dirname(join(root, rel)), { recursive: true }); writeFileSync(join(root, rel), content) }

export const DOCS: Record<string, string | Buffer> = {
  'README.md': '---\ntitle: Alpha handbook\ntags: [procedure, onboarding]\ncategories: Guides\ndate: 2025-03-14\n# a YAML comment that must survive\n---\n# Ignored H1\n\nHow to deploy the alpha service safely. See [setup](docs/setup.md#install) and [missing](docs/nope.md).\n\n![diagram](images/pixel.png) ![remote](https://tracker.example/x.png)\n',
  'docs/setup.md': '# Setup guide\n\n## Install\n\nRun the installer. This runbook covers bootstrap steps.\n\n## Verify\n\nCheck the zebra-stripe output.\n',
  'docs/crlf.md': '# Windows notes\r\n\r\nLine endings are CRLF here\r\nand there is no final newline',
  'docs/nometa.md': 'Plain text without any heading or metadata about quokkas.\n',
  'docs/bad-meta.md': '---\ntags: {nested: oops}\ntitle: 42\ndate: not-a-date\n---\nBody about malformed metadata.\n',
  'docs/dup-a.md': '# Duplicate title\n\nFirst copy mentions kestrel.\n',
  'docs/dup-b.md': '# Duplicate title\n\nSecond copy mentions kestrel too.\n',
  'docs/ünïcödé.md': '# Grüße aus Köln\n\nÜbersetzung und Straße; 日本語のテキスト.\n',
  'docs/empty.md': '',
  'docs/hostile.md': '# Hostile\n\n<script>alert(1)</script><img src=x onerror=alert(2)><a href="javascript:alert(3)">js</a><div hx-get="/x" onclick="y()">htmx</div><iframe src="https://evil"></iframe><svg><script>1</script></svg><style>body{display:none}</style>\n\n[ok](https://example.org)\n',
  'pages/about.html': '<!doctype html><html><head><title>About page</title><meta name="keywords" content="html-tag"><script>evil()</script></head><body><h1>About</h1><p>Source HTML about pelicans.</p><a href="../docs/setup.md">setup</a></body></html>',
  'dist/about.html': '<!doctype html><html><head><title>Built about</title></head><body><p>Generated pelicans.</p></body></html>',
  'images/pixel.png': PNG,
  'images/evil.svg': '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
  '.env': 'SECRET=hunter2\n',
  'secrets/key.md': '# secret notes\n',
  'node_modules/pkg/readme.md': '# vendored\n',
  'notes/big.md': '# Big\n\n' + 'x'.repeat(5000) + '\n',
}

export interface Fixture {
  root: string; ctx: Ctx; app: ReturnType<typeof createApp>; remoteA: string; remoteB: string; cloneA: string; cloneB: string; folder: string
  tokens: Record<string, string>; get: (path: string, who?: string, init?: RequestInit) => Promise<Response>; post: (path: string, who: string, form: Record<string, string>) => Promise<Response>
  csrf: (who: string) => Promise<string>; cleanup: () => void; reconfigure: (sources: string) => void; sourcesYaml: (over?: Partial<Record<string, string>>) => string
}

export function sourcesYaml(f: { root: string; remoteA: string; remoteB: string; folder: string }, over: Record<string, string> = {}) {
  return `schema_version: 1
workspace: test
scan:
  interval_seconds: 300
  concurrency: 2
  max_text_bytes: ${over.max_text_bytes ?? 4096}
  max_asset_bytes: 10485760
  max_documents_per_source: 50000
discovery:
  enabled: true
  roots: [${f.root}/discover]
  max_depth: 2
projects:
  - id: alpha
    label: Alpha project
    sources:
      - id: alpha-git
        label: Alpha docs (Git)
        kind: git
        remote: ${f.remoteA}
        branch: main
        checkout: ${f.root}/var/checkouts/alpha-git
        include: ['**/*.md', '**/*.html', '**/*.htm']
        exclude: ['node_modules/**']
        formats: [markdown, html]
        metadata:
          date_keys: [date]
          html_meta: {tags: keywords}
        html:
          source_patterns: ['pages/**/*.html']
          generated_patterns: ['dist/**/*.html']
          source_links: {dist/about.html: pages/about.html}
        assets:
          include: ['images/**']
        write:
          enabled: ${over.alphaWrite ?? 'true'}
          mode: ${over.alphaMode ?? 'direct'}
          push_effects: Fixture remote only; no deployment.
      - id: alpha-notes
        label: Alpha working notes
        kind: folder
        root: ${f.folder}
        include: ['**/*.md']
        formats: [markdown]
  - id: beta
    label: Beta project
    sources:
      - id: beta-git
        label: Beta docs
        kind: git
        remote: ${f.remoteB}
        branch: main
        checkout: ${f.root}/var/checkouts/beta-git
        include: ['**/*.md']
        formats: [markdown]
        write:
          enabled: true
          mode: ${over.betaMode ?? 'branch'}
          push_effects: Fixture remote only.
${over.extra ?? ''}`
}

export const VIEWS = `schema_version: 1
workspace: test
default_theme: library-light
themes: [library-light, reading-dark]
appearance:
  library-light:
    tokens:
      accent: "#7c3aed"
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
  - id: empty-view
    label: Nothing here
    query: nonexistentwordzz
    filters: {}
    group_by: none
navigation:
  - id: procedures-link
    label: Procedures
    view: procedures
  - id: projects
    label: Projects
    dynamic_group: project
  - id: native-tags
    label: Source tags
    dynamic_group: tag
`

export function makeFixture(opts: { alphaMode?: string; betaMode?: string } = {}): Fixture {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'hermeneut-fx-')))
  const remoteA = join(root, 'remotes', 'alpha.git'), remoteB = join(root, 'remotes', 'beta.git')
  const cloneA = join(root, 'clones', 'alpha'), cloneB = join(root, 'clones', 'beta'), folder = join(root, 'folder')
  for (const r of [remoteA, remoteB]) { mkdirSync(r, { recursive: true }); git(r, 'init', '-q', '--bare') }
  mkdirSync(cloneA, { recursive: true }); git(cloneA, 'init', '-q'); git(cloneA, 'remote', 'add', 'origin', remoteA)
  for (const [k, v] of Object.entries(DOCS)) write(cloneA, k, v)
  git(cloneA, 'add', '-A'); git(cloneA, 'commit', '-qm', 'fixture'); git(cloneA, 'push', '-q', 'origin', 'HEAD:main')
  mkdirSync(cloneB, { recursive: true }); git(cloneB, 'init', '-q'); git(cloneB, 'remote', 'add', 'origin', remoteB)
  write(cloneB, 'guide.md', '---\ntags: [procedure]\n---\n# Beta deploy guide\n\nHow to deploy beta. Runbook for incidents.\n')
  write(cloneB, 'other.md', '# Beta other\n\nUnrelated content about otters.\n')
  git(cloneB, 'add', '-A'); git(cloneB, 'commit', '-qm', 'fixture'); git(cloneB, 'push', '-q', 'origin', 'HEAD:main')
  write(folder, 'todo.md', '# Working notes\n\nUncommitted thoughts about herons.\n')
  write(folder, 'nested/deep.md', '---\ntags: Procedure\n---\nDeep note.\n')
  mkdirSync(join(root, 'outside'), { recursive: true }); write(join(root, 'outside'), 'secret.md', '# Outside secret\n')
  symlinkSync(join(root, 'outside', 'secret.md'), join(folder, 'escape.md'))
  mkdirSync(join(root, 'discover', 'candidate-one', '.git'), { recursive: true }); mkdirSync(join(root, 'discover', 'loose-notes'), { recursive: true })
  const configDir = join(root, 'config'); mkdirSync(configDir)
  const base = { root, remoteA, remoteB, folder }
  writeFileSync(join(configDir, 'sources.yaml'), sourcesYaml(base, { ...(opts.alphaMode ? { alphaMode: opts.alphaMode } : {}), ...(opts.betaMode ? { betaMode: opts.betaMode } : {}) }))
  writeFileSync(join(configDir, 'views.yaml'), VIEWS)
  const themes = loadThemes()
  const config = new ConfigStore(configDir, [...themes.keys()], { testMode: true })
  const dataDir = join(root, 'var'); mkdirSync(join(dataDir, 'tmp'), { recursive: true })
  const db = openDatabase(join(dataDir, 'test.sqlite'))
  const ctx: Ctx = { db, config, dataDir, testMode: true, gitIdentity: { name: 'Hermeneut Test', email: 'hermeneut@example.invalid' } }
  // identities
  bootstrap(db, 'test', 'admin@example.test', 'fixture')
  const admin = 'break-glass' as const
  memberAdd(db, admin, 'test', 'editor@example.test', 'editor')
  memberAdd(db, admin, 'test', 'reader@example.test', 'reader')
  memberAdd(db, admin, 'test', 'agent-bot', 'editor', 'agent')
  memberAdd(db, admin, 'test', 'outsider@example.test', 'reader')
  for (const s of ['alpha-git', 'alpha-notes', 'beta-git']) { grantSet(db, admin, 'test', 'admin@example.test', s, 'write'); grantSet(db, admin, 'test', 'editor@example.test', s, 'write'); grantSet(db, admin, 'test', 'agent-bot', s, 'write') }
  grantSet(db, admin, 'test', 'reader@example.test', 'alpha-git', 'write') // reader role caps this at read
  grantSet(db, admin, 'test', 'outsider@example.test', 'beta-git', 'read')
  const tokens = {
    agent: tokenIssue(db, admin, 'test', 'agent-bot', ['read', 'write']).secret,
    agentRead: tokenIssue(db, admin, 'test', 'agent-bot', ['read']).secret,
    agentBeta: tokenIssue(db, admin, 'test', 'agent-bot', ['read', 'write'], { sources: ['beta-git'] }).secret,
    admin: tokenIssue(db, admin, 'test', 'admin@example.test', ['read', 'write', 'manage']).secret,
  }
  const app = createApp(ctx, { authMode: 'test', csrfSecret: 'x'.repeat(64), themes, buildSha: 'test-sha' })
  const headers = (who?: string): Record<string, string> => !who ? {} : who.startsWith('hmn_') ? { Authorization: 'Bearer ' + who } : { 'X-Test-Identity': who }
  const get = async (path: string, who?: string, init: RequestInit = {}) => app.request(path, { ...init, headers: { ...headers(who), ...(init.headers as any ?? {}) } })
  const csrf = async (who: string) => /name="csrf-token" content="([0-9a-f]+)"/.exec(await (await get('/views', who)).text())?.[1] ?? ''
  const post = async (path: string, who: string, form: Record<string, string>) => {
    const body = new URLSearchParams({ _csrf: await csrf(who), ...form })
    return app.request(path, { method: 'POST', body, headers: { ...headers(who), 'Content-Type': 'application/x-www-form-urlencoded', Host: 'localhost', Origin: 'http://localhost' } })
  }
  return {
    root, ctx, app, remoteA, remoteB, cloneA, cloneB, folder, tokens, get, post, csrf,
    cleanup: () => { db.close(); rmSync(root, { recursive: true, force: true }) },
    reconfigure: (s: string) => { writeFileSync(join(configDir, 'sources.yaml'), s); config.reload() },
    sourcesYaml: (over = {}) => sourcesYaml(base, over as any),
  }
}

export const readRemoteFile = (remote: string, ref: string, path: string) => execFileSync('git', ['--git-dir', remote, 'show', `${ref}:${path}`], { env: GITENV })
export const remoteHead = (remote: string, ref = 'main') => execFileSync('git', ['--git-dir', remote, 'rev-parse', ref], { env: GITENV, encoding: 'utf8' }).trim()
export async function scanAll(ctx: Ctx) { const { scheduleDueScans, drain } = await import('../src/worker.ts'); ctx.db.prepare('UPDATE source_state SET last_attempt=NULL').run(); scheduleDueScans(ctx); await drain(ctx) }
export const sha = (b: Buffer | string) => createHash('sha256').update(b).digest('hex')
