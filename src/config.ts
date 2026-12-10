// Configuration loading and validation for config/sources.yaml and config/views.yaml.
// Hand-written schema checks give file/field/line errors and reject unknown keys,
// duplicate keys, custom tags, aliases and traversal paths (CONFIGURATION.md).
import { parseDocument, LineCounter, isMap, isSeq, isScalar, type Node } from 'yaml'
import { readFileSync, writeFileSync, renameSync, openSync, fsyncSync, closeSync, existsSync } from 'node:fs'
import { dirname, join, isAbsolute, posix } from 'node:path'
import { createHash } from 'node:crypto'

export const SLUG = /^[a-z0-9][a-z0-9-]{0,63}$/
export const SECRET_EXCLUDES = ['**/.env*', '**/*.pem', '**/*.key', '**/id_rsa*', '**/id_ed25519*', '**/.ssh/**', '**/secrets/**', '**/credentials/**', '**/.git/**']

export class ConfigError extends Error {
  issues: string[]
  constructor(file: string, issues: string[]) {
    super(`${file}: ${issues.join('; ')}`)
    this.issues = issues
  }
}

export interface Metadata { markdown_frontmatter: boolean; title_key: string; tags_key: string; categories_key: string; date_keys: string[]; html_meta: Partial<Record<'tags' | 'categories' | 'date', string>>; html_meta_delimiter?: string; text_headers: boolean }
export interface HtmlPolicy { source_patterns: string[]; generated_patterns: string[]; source_links: Record<string, string> }
export interface AssetPolicy { include: string[]; extensions: string[] }
export interface WritePolicy { enabled: boolean; mode: 'direct' | 'branch' | 'folder-cooperative' | 'disabled'; push_effects: string; branch_prefix: string; folder_lock_contract: boolean }
export interface SourceConfig {
  id: string; label: string; project: string; projectLabel: string; kind: 'git' | 'folder'; enabled: boolean
  include: string[]; exclude: string[]; formats: ('markdown' | 'html' | 'text')[]
  metadata: Metadata; html: HtmlPolicy; assets: AssetPolicy; write: WritePolicy
  remote?: string; branch?: string; subdir: string; checkout?: string; credential_ref?: string; root?: string
  /** Folder sources only: also follow a hermeneut.conf at the root (see src/projectconf.ts). */
  project_conf: boolean
  hash: string
}
export interface ScanConfig { interval_seconds: number; concurrency: number; max_text_bytes: number; max_asset_bytes: number; max_documents_per_source: number }
export interface SourcesConfig { schema_version: 1; workspace: string; scan: ScanConfig; discovery: { enabled: boolean; roots: string[]; max_depth: number }; projects: { id: string; label: string }[]; sources: SourceConfig[]; hash: string }

export const LAYOUTS = ['library', 'reading'] as const
export const RESULTS = ['list', 'cards', 'table'] as const
export const DENSITIES = ['compact', 'comfortable'] as const
export const SORTS = ['relevance', 'title', 'path', 'observed_desc', 'native_date_desc', 'changed_desc', 'changed_asc'] as const
export const GROUPS = ['none', 'project', 'source', 'tag', 'category'] as const
export interface Filters { projects?: string[]; sources?: string[]; tags?: string[]; categories?: string[]; formats?: string[]; missing?: string[]; freshness?: 'stale' | 'fresh'; path_prefix?: string; date_field?: string; date_from?: string; date_to?: string }
export interface ViewDef { id: string; label: string; query: string; filters: Filters; sort?: typeof SORTS[number]; date_field?: string; layout?: typeof LAYOUTS[number]; results?: typeof RESULTS[number]; group_by: typeof GROUPS[number] }
export interface NavEntry { id: string; label: string; view?: string; dynamic_group?: 'project' | 'source' | 'tag' | 'category'; parent?: string }
export interface Appearance { tokens?: Record<string, string | number>; layout?: string; results?: string; density?: string }
export interface ViewsConfig { schema_version: 1; workspace: string; default_theme: string; themes: string[]; appearance: Record<string, Appearance>; defaults: { layout: string; results: string; density: string; sort: string; date_field?: string }; views: ViewDef[]; navigation: NavEntry[]; hash: string }

export function sha256(data: string | Uint8Array) { return createHash('sha256').update(data).digest('hex') }

// --- generic YAML-to-checked-object machinery -------------------------------------------
class Checker {
  issues: string[] = []
  file: string; lc: LineCounter
  constructor(file: string, lc: LineCounter) { this.file = file; this.lc = lc }
  at(node: Node | null | undefined) {
    const off = (node as any)?.range?.[0]
    if (off === undefined) return ''
    const p = this.lc.linePos(off)
    return ` (line ${p.line})`
  }
  fail(path: string, msg: string, node?: Node | null) { this.issues.push(`${path}: ${msg}${this.at(node)}`) }
}

function parseYaml(file: string, text: string) {
  const lc = new LineCounter()
  const doc = parseDocument(text, { lineCounter: lc, uniqueKeys: true, customTags: [], prettyErrors: true, strict: true, schema: 'core' })
  const issues: string[] = []
  for (const e of doc.errors) issues.push(e.message.split('\n')[0])
  let aliasOrTag = false
  const visit = (n: any) => {
    if (!n || typeof n !== 'object') return
    if (n.constructor?.name === 'Alias') aliasOrTag = true
    if (n.tag && !String(n.tag).startsWith('tag:yaml.org,2002:')) issues.push(`custom tag ${n.tag} not allowed`)
    if (isMap(n)) for (const p of n.items) { visit(p.key); visit(p.value) }
    else if (isSeq(n)) for (const i of n.items) visit(i)
    if (n.anchor) aliasOrTag = true
  }
  visit(doc.contents)
  if (aliasOrTag) issues.push('YAML anchors/aliases are not allowed')
  if (issues.length) throw new ConfigError(file, issues)
  return { doc, lc }
}

type Spec = { [k: string]: (c: Checker, path: string, node: Node | undefined, v: any) => any }
function obj(c: Checker, path: string, node: Node | undefined, spec: Spec, required: string[] = []) {
  const out: any = {}
  if (!node || !isMap(node)) { c.fail(path, 'must be a mapping', node); return out }
  const seen = new Set<string>()
  for (const pair of node.items) {
    const key = isScalar(pair.key) ? String(pair.key.value) : '?'
    seen.add(key)
    if (!(key in spec)) { c.fail(path ? `${path}.${key}` : key, 'unknown key', pair.key as Node); continue }
    const vnode = pair.value as Node | undefined
    out[key] = spec[key](c, path ? `${path}.${key}` : key, vnode, vnode && isScalar(vnode) ? vnode.value : undefined)
  }
  for (const r of required) if (!seen.has(r)) c.fail(path || '(root)', `missing required key ${r}`, node)
  return out
}
const str = (pattern?: RegExp, allowEmpty = false) => (c: Checker, p: string, n: Node | undefined, v: any) => {
  if (!isScalar(n) || typeof v !== 'string' || (!allowEmpty && v === '')) { c.fail(p, 'must be a non-empty string', n); return '' }
  if (pattern && !pattern.test(v)) c.fail(p, `invalid value ${JSON.stringify(v).slice(0, 80)}`, n)
  return v
}
const bool = (c: Checker, p: string, n: Node | undefined, v: any) => { if (typeof v !== 'boolean') c.fail(p, 'must be true or false', n); return v === true }
const int = (min: number, max: number) => (c: Checker, p: string, n: Node | undefined, v: any) => {
  if (!Number.isSafeInteger(v) || v < min || v > max) { c.fail(p, `must be an integer ${min}–${max}`, n); return min }
  return v
}
const num = (min: number, max: number) => (c: Checker, p: string, n: Node | undefined, v: any) => {
  if (typeof v !== 'number' || !Number.isFinite(v) || v < min || v > max) { c.fail(p, `must be a number ${min}–${max}`, n); return min }
  return v
}
const oneOf = (vals: readonly string[]) => (c: Checker, p: string, n: Node | undefined, v: any) => {
  if (!vals.includes(v)) c.fail(p, `must be one of ${vals.join('|')}`, n)
  return v
}
const list = (item: (c: Checker, p: string, n: Node | undefined, v: any) => any, nonEmpty = false) => (c: Checker, p: string, n: Node | undefined) => {
  if (!n || !isSeq(n)) { c.fail(p, 'must be a list', n); return [] }
  if (nonEmpty && !n.items.length) c.fail(p, 'must not be empty', n)
  return n.items.map((i: any, idx) => item(c, `${p}[${idx}]`, i, isScalar(i) ? i.value : undefined))
}
const map = (val: (c: Checker, p: string, n: Node | undefined, v: any) => any) => (c: Checker, p: string, n: Node | undefined) => {
  const out: Record<string, any> = {}
  if (!n || !isMap(n)) { c.fail(p, 'must be a mapping', n); return out }
  for (const pair of n.items) {
    const k = isScalar(pair.key) ? String(pair.key.value) : '?'
    out[k] = val(c, `${p}.${k}`, pair.value as Node, isScalar(pair.value) ? (pair.value as any).value : undefined)
  }
  return out
}

export function safeRelPath(v: string) {
  if (v === '') return true
  if (v.includes('\0') || v.includes('\\') || isAbsolute(v) || v.startsWith('/')) return false
  const norm = posix.normalize(v)
  return norm === v.replace(/\/$/, '') && !norm.split('/').includes('..') && norm !== '.'
}
const relPath = (c: Checker, p: string, n: Node | undefined, v: any) => {
  if (typeof v !== 'string' || !safeRelPath(v)) c.fail(p, 'must be a normalized relative path without traversal', n)
  return typeof v === 'string' ? v.replace(/\/$/, '') : ''
}
const glob = (c: Checker, p: string, n: Node | undefined, v: any) => {
  if (typeof v !== 'string' || !v || v.includes('\0') || v.startsWith('/') || v.split('/').includes('..')) c.fail(p, 'must be a relative glob without traversal', n)
  return v
}
const absPath = (c: Checker, p: string, n: Node | undefined, v: any) => {
  if (typeof v !== 'string' || !isAbsolute(v) || v.includes('\0') || posix.normalize(v) !== v.replace(/\/$/, '')) c.fail(p, 'must be a normalized absolute path', n)
  return v
}
const credRef = str(/^[A-Z][A-Z0-9_]{0,63}$/)

// --- sources.yaml ---------------------------------------------------------------------------
export interface LoadOptions { testMode?: boolean }

export function parseSourcesConfig(text: string, file = 'sources.yaml', opts: LoadOptions = {}): SourcesConfig {
  const { doc, lc } = parseYaml(file, text)
  const c = new Checker(file, lc)
  const sourceSpec: Spec = {
    id: str(SLUG), label: str(), kind: oneOf(['git', 'folder']), enabled: bool,
    remote: str(), branch: str(/^(?!-)(?!.*\.\.)[A-Za-z0-9._\/-]{1,200}$/), subdir: relPath, checkout: absPath, credential_ref: credRef, root: absPath, project_conf: bool,
    include: list(glob, true), exclude: list(glob), formats: list(oneOf(['markdown', 'html', 'text']), true),
    metadata: (c, p, n) => obj(c, p, n, {
      markdown_frontmatter: bool, title_key: str(), tags_key: str(), categories_key: str(), date_keys: list(str()),
      html_meta: (c, p, n) => obj(c, p, n, { tags: str(), categories: str(), date: str() }),
      html_meta_delimiter: str(/^[,;|]$/), text_headers: bool,
    }),
    html: (c, p, n) => obj(c, p, n, { source_patterns: list(glob), generated_patterns: list(glob), source_links: map(relPath) }),
    assets: (c, p, n) => obj(c, p, n, { include: list(glob), extensions: list(oneOf(['png', 'jpg', 'jpeg', 'gif', 'webp', 'avif'])) }),
    write: (c, p, n) => obj(c, p, n, { enabled: bool, mode: oneOf(['direct', 'branch', 'folder-cooperative', 'disabled']), push_effects: str(), branch_prefix: str(/^[A-Za-z0-9._-]+\/$/), folder_lock_contract: bool }),
  }
  const raw = obj(c, '', doc.contents as Node, {
    schema_version: (c, p, n, v) => { if (v !== 1) c.fail(p, 'unsupported schema_version (expected 1)', n); return v },
    workspace: str(SLUG),
    scan: (c, p, n) => obj(c, p, n, { interval_seconds: int(30, 86400), concurrency: int(1, 4), max_text_bytes: int(1, 64 * 1024 * 1024), max_asset_bytes: int(1, 256 * 1024 * 1024), max_documents_per_source: int(1, 1_000_000) }),
    discovery: (c, p, n) => obj(c, p, n, { enabled: bool, roots: list(absPath), max_depth: int(1, 4) }),
    projects: list((c, p, n) => obj(c, p, n, { id: str(SLUG), label: str(), sources: list((c, p, n) => obj(c, p, n, sourceSpec, ['id', 'label', 'kind', 'include', 'formats']), true) }, ['id', 'label', 'sources']), true),
  }, ['schema_version', 'workspace', 'projects'])
  const projectIds = new Set<string>(), sourceIds = new Set<string>()
  const sources: SourceConfig[] = []
  for (const [pi, p] of (raw.projects ?? []).entries()) {
    if (projectIds.has(p.id)) c.fail(`projects[${pi}].id`, `duplicate project id ${p.id}`)
    projectIds.add(p.id)
    for (const [si, s] of (p.sources ?? []).entries()) {
      const path = `projects[${pi}].sources[${si}]`
      if (sourceIds.has(s.id)) c.fail(`${path}.id`, `duplicate source id ${s.id}`)
      sourceIds.add(s.id)
      const write: WritePolicy = { enabled: false, mode: 'disabled', push_effects: '', branch_prefix: 'hermeneut/', folder_lock_contract: false, ...s.write }
      const src: SourceConfig = {
        id: s.id, label: s.label, project: p.id, projectLabel: p.label, kind: s.kind, enabled: s.enabled ?? true,
        include: s.include ?? [], exclude: [...(s.exclude ?? [])], formats: s.formats ?? [],
        metadata: { markdown_frontmatter: true, title_key: 'title', tags_key: 'tags', categories_key: 'categories', date_keys: [], html_meta: {}, text_headers: true, ...s.metadata },
        html: { source_patterns: [], generated_patterns: ['**/*.html', '**/*.htm'], source_links: {}, ...s.html },
        assets: { include: [], extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'avif'], ...s.assets },
        write, subdir: s.subdir ?? '', remote: s.remote, branch: s.branch, checkout: s.checkout, credential_ref: s.credential_ref, root: s.root, project_conf: s.project_conf ?? false, hash: '',
      }
      if (src.kind === 'git') {
        for (const k of ['remote', 'branch', 'checkout'] as const) if (!src[k]) c.fail(path, `git source requires ${k}`)
        if (src.root) c.fail(`${path}.root`, 'not allowed for git sources')
        if (src.project_conf) c.fail(`${path}.project_conf`, 'only folder sources can follow hermeneut.conf')
        if (src.remote) {
          const local = !/^(ssh:\/\/|https:\/\/|git@[\w.-]+:)/.test(src.remote)
          if (local && !opts.testMode) c.fail(`${path}.remote`, 'local-path remotes are only permitted in isolated test mode')
          if (/^https:\/\/[^/]*@/.test(src.remote)) c.fail(`${path}.remote`, 'credentials must not be embedded in remote URLs')
        }
        if (write.mode === 'folder-cooperative') c.fail(`${path}.write.mode`, 'folder-cooperative is only valid for folder sources')
        if (write.enabled && !['direct', 'branch'].includes(write.mode)) c.fail(`${path}.write`, 'enabled git writes need mode direct or branch')
        if (write.enabled && !write.push_effects) c.fail(`${path}.write.push_effects`, 'required for enabled git writes')
        if (write.enabled && /^unknown/i.test(write.push_effects)) c.fail(`${path}.write.push_effects`, 'unknown push effects mean writes must stay disabled')
      } else if (src.kind === 'folder') {
        if (!src.root) c.fail(path, 'folder source requires root')
        for (const k of ['remote', 'branch', 'checkout', 'credential_ref'] as const) if (src[k]) c.fail(`${path}.${k}`, 'not allowed for folder sources')
        if (write.enabled && (write.mode !== 'folder-cooperative' || !write.folder_lock_contract)) c.fail(`${path}.write`, 'folder writes require mode folder-cooperative and folder_lock_contract: true')
        if (write.enabled) c.fail(`${path}.write`, 'cooperative folder editing is not implemented in this release; leave writes disabled')
      }
      for (const [gen, orig] of Object.entries(src.html.source_links)) if (!safeRelPath(gen) || !safeRelPath(orig)) c.fail(`${path}.html.source_links`, 'paths must be relative')
      // Secret-bearing patterns are always excluded, regardless of broad includes.
      for (const g of SECRET_EXCLUDES) if (!src.exclude.includes(g)) src.exclude.push(g)
      src.hash = sha256(JSON.stringify({ ...src, hash: undefined, scan: raw.scan ?? null }))
      sources.push(src)
    }
  }
  if (c.issues.length) throw new ConfigError(file, c.issues)
  return {
    schema_version: 1, workspace: raw.workspace,
    scan: { interval_seconds: 300, concurrency: 2, max_text_bytes: 2097152, max_asset_bytes: 10485760, max_documents_per_source: 50000, ...raw.scan },
    discovery: { enabled: false, roots: [], max_depth: 2, ...raw.discovery },
    projects: (raw.projects ?? []).map((p: any) => ({ id: p.id, label: p.label })), sources, hash: sha256(text),
  }
}

// --- views.yaml -----------------------------------------------------------------------------
export const TOKEN_COLORS = ['background', 'surface', 'text', 'muted', 'accent', 'border', 'success', 'warning', 'danger', 'band', 'highlight'] as const
export const FONT_IDS = ['system-sans', 'system-serif', 'system-mono', 'humanist', 'transitional', 'slab'] as const
const HEX = /^#(?:[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/
export function tokenSpec(): Spec {
  const s: Spec = {}
  for (const k of TOKEN_COLORS) s[k] = str(HEX)
  for (const k of ['font_body', 'font_heading', 'font_mono']) s[k] = oneOf(FONT_IDS)
  s.font_size = num(12, 24); s.line_height = num(1.2, 2.2); s.content_width = num(40, 100); s.spacing = num(0.75, 1.5); s.radius = num(0, 16)
  return s
}
const DATE = /^\d{4}-\d{2}-\d{2}$/
function filterSpec(): Spec {
  return {
    projects: list(str(SLUG)), sources: list(str(SLUG)), tags: list(str()), categories: list(str()), formats: list(oneOf(['markdown', 'html', 'text'])),
    missing: list(oneOf(['title', 'tags', 'categories', 'date'])), freshness: oneOf(['stale', 'fresh']), path_prefix: relPath, date_field: str(), date_from: str(DATE), date_to: str(DATE),
  }
}

export function parseViewsConfig(text: string, file = 'views.yaml', knownThemes?: string[]): ViewsConfig {
  const { doc, lc } = parseYaml(file, text)
  const c = new Checker(file, lc)
  const viewSpec: Spec = {
    id: str(SLUG), label: str(), query: str(undefined, true), filters: (c, p, n) => obj(c, p, n, filterSpec()),
    sort: oneOf(SORTS), date_field: str(), layout: oneOf(LAYOUTS), results: oneOf(RESULTS), group_by: oneOf(GROUPS),
  }
  const raw = obj(c, '', doc.contents as Node, {
    schema_version: (c, p, n, v) => { if (v !== 1) c.fail(p, 'unsupported schema_version (expected 1)', n); return v },
    workspace: str(SLUG), default_theme: str(SLUG), themes: list(str(SLUG), true),
    appearance: map((c, p, n) => obj(c, p, n, { tokens: (c, p, n) => obj(c, p, n, tokenSpec()), layout: oneOf(LAYOUTS), results: oneOf(RESULTS), density: oneOf(DENSITIES) })),
    defaults: (c, p, n) => obj(c, p, n, { layout: oneOf(LAYOUTS), results: oneOf(RESULTS), density: oneOf(DENSITIES), sort: oneOf(SORTS), date_field: str() }),
    views: list((c, p, n) => obj(c, p, n, viewSpec, ['id', 'label', 'query'])),
    navigation: list((c, p, n) => obj(c, p, n, { id: str(SLUG), label: str(), view: str(SLUG), dynamic_group: oneOf(['project', 'source', 'tag', 'category']), parent: str(SLUG) }, ['id', 'label'])),
  }, ['schema_version', 'workspace', 'default_theme', 'themes'])
  const themes: string[] = raw.themes ?? []
  if (knownThemes) for (const t of themes) if (!knownThemes.includes(t)) c.fail('themes', `unknown theme ${t}`)
  if (raw.default_theme && !themes.includes(raw.default_theme)) c.fail('default_theme', 'must be listed in themes')
  for (const k of Object.keys(raw.appearance ?? {})) if (!themes.includes(k)) c.fail(`appearance.${k}`, 'not an allowed theme')
  const defaults = { layout: 'library', results: 'list', density: 'comfortable', sort: 'relevance', ...raw.defaults }
  if (defaults.sort === 'native_date_desc' && !defaults.date_field) c.fail('defaults', 'native_date_desc requires date_field')
  const views: ViewDef[] = (raw.views ?? []).map((v: any) => ({ filters: {}, group_by: 'none', ...v }))
  const vids = new Set<string>()
  for (const [i, v] of views.entries()) {
    if (vids.has(v.id)) c.fail(`views[${i}].id`, `duplicate view id ${v.id}`)
    vids.add(v.id)
    if (v.sort === 'native_date_desc' && !(v.date_field || defaults.date_field)) c.fail(`views[${i}]`, 'native_date_desc requires date_field')
    if (v.query.length > 1000) c.fail(`views[${i}].query`, 'longer than 1000 characters')
  }
  const nav: NavEntry[] = raw.navigation ?? []
  const nids = new Map<string, NavEntry>()
  for (const [i, n] of nav.entries()) {
    if (nids.has(n.id)) c.fail(`navigation[${i}].id`, `duplicate navigation id ${n.id}`)
    nids.set(n.id, n)
    if (!!n.view === !!n.dynamic_group) c.fail(`navigation[${i}]`, 'needs exactly one of view or dynamic_group')
    if (n.view && !vids.has(n.view)) c.fail(`navigation[${i}].view`, `unknown view ${n.view}`)
  }
  for (const [i, n] of nav.entries()) {
    if (!n.parent) continue
    const parent = nids.get(n.parent)
    if (!parent) { c.fail(`navigation[${i}].parent`, `unknown parent ${n.parent}`); continue }
    if (!parent.dynamic_group) c.fail(`navigation[${i}].parent`, 'parent must be a dynamic_group entry')
    const seen = new Set([n.id]); let cur: NavEntry | undefined = parent
    while (cur) { if (seen.has(cur.id)) { c.fail(`navigation[${i}].parent`, 'cycle'); break } seen.add(cur.id); cur = cur.parent ? nids.get(cur.parent) : undefined }
  }
  if (c.issues.length) throw new ConfigError(file, c.issues)
  return { schema_version: 1, workspace: raw.workspace, default_theme: raw.default_theme, themes, appearance: raw.appearance ?? {}, defaults, views, navigation: nav, hash: sha256(text) }
}

// --- file mutation with expected hash, per-file lock and atomic replace ---------------------
const locks = new Map<string, Promise<unknown>>()
export class ConfigConflict extends Error { constructor() { super('Configuration changed since it was read') } }

export async function atomicReplace(file: string, expectedHash: string, produce: (current: string) => string) {
  const prev = locks.get(file) ?? Promise.resolve()
  let release!: () => void
  const mine = new Promise<void>(r => (release = r))
  locks.set(file, prev.then(() => mine))
  await prev
  try {
    const current = existsSync(file) ? readFileSync(file, 'utf8') : ''
    if (sha256(current) !== expectedHash) throw new ConfigConflict()
    const next = produce(current)
    const tmp = join(dirname(file), `.${posix.basename(file)}.${process.pid}.${Date.now()}.tmp`)
    writeFileSync(tmp, next, { mode: 0o640 })
    const fd = openSync(tmp, 'r'); fsyncSync(fd); closeSync(fd)
    renameSync(tmp, file)
    try { const d = openSync(dirname(file), 'r'); fsyncSync(d); closeSync(d) } catch { /* directory fsync unsupported */ }
    return sha256(next)
  } finally { release() }
}

// Holds the last valid generation of each config file; invalid reloads keep the previous one.
export class ConfigStore {
  dir: string; opts: LoadOptions; knownThemes: string[]
  sources!: SourcesConfig; views!: ViewsConfig
  errors: { file: string; message: string; at: string }[] = []
  generation = 0
  constructor(dir: string, knownThemes: string[], opts: LoadOptions = {}) {
    this.dir = dir; this.knownThemes = knownThemes; this.opts = opts
    // Initial boot with invalid config throws (fails readiness).
    this.sources = parseSourcesConfig(readFileSync(this.sourcesFile, 'utf8'), this.sourcesFile, opts)
    this.views = parseViewsConfig(readFileSync(this.viewsFile, 'utf8'), this.viewsFile, knownThemes)
    if (this.views.workspace !== this.sources.workspace) throw new ConfigError(this.viewsFile, ['workspace must match sources.yaml'])
    this.generation = 1
  }
  get sourcesFile() { return join(this.dir, 'sources.yaml') }
  get viewsFile() { return join(this.dir, 'views.yaml') }
  reload() {
    let changed = false
    try {
      const text = readFileSync(this.sourcesFile, 'utf8')
      if (sha256(text) !== this.sources.hash) { this.sources = parseSourcesConfig(text, this.sourcesFile, this.opts); changed = true }
    } catch (e: any) { this.recordError(this.sourcesFile, e) }
    try {
      const text = readFileSync(this.viewsFile, 'utf8')
      if (sha256(text) !== this.views.hash) {
        const v = parseViewsConfig(text, this.viewsFile, this.knownThemes)
        if (v.workspace !== this.sources.workspace) throw new ConfigError(this.viewsFile, ['workspace must match sources.yaml'])
        this.views = v; changed = true
      }
    } catch (e: any) { this.recordError(this.viewsFile, e) }
    if (changed) { this.generation++; this.errors = [] }
    return changed
  }
  private recordError(file: string, e: any) {
    const message = e instanceof ConfigError ? e.message : `${file}: ${e?.code ?? 'unreadable'}`
    if (!this.errors.some(x => x.message === message)) this.errors.push({ file, message, at: new Date().toISOString() })
  }
  source(id: string) { return this.sources.sources.find(s => s.id === id && s.enabled) }
  async saveViews(expectedHash: string, mutate: (doc: any) => void) {
    const { Document } = await import('yaml')
    const newHash = await atomicReplace(this.viewsFile, expectedHash, current => {
      const doc = parseDocument(current, { uniqueKeys: true }) as InstanceType<typeof Document>
      const js = doc.toJS()
      mutate(js)
      const text = new Document(js).toString({ lineWidth: 0 })
      parseViewsConfig(text, this.viewsFile, this.knownThemes) // validate before writing
      return text
    })
    this.reload()
    return newHash
  }
}
