// Scans sources into the derived index with a per-source publication fence (SOURCE-PROTOCOL.md).
import { minimatch } from 'minimatch'
import { existsSync } from 'node:fs'
import { STOP_FILE } from './discovery.ts'
import { readProjectConf, withProjectConf } from './projectconf.ts'
import { isIgnored } from './ignore.ts'
import { join } from 'node:path'
import { type DB, tx, now } from './db.ts'
import { type SourceConfig, type ConfigStore, sha256 } from './config.ts'
import { GitSource, GitError } from './sources/git.ts'
import { enumerateFolder, readStable } from './sources/folder.ts'
import { parseSource, mediaFor, PARSER_VERSION, type Media } from './parse.ts'

export interface Ctx { db: DB; config: ConfigStore; dataDir: string; testMode: boolean; gitIdentity?: { name: string; email: string } }

export const docId = (source: string, path: string) => sha256(source + '\0' + path)
export const policyHash = (src: SourceConfig) => sha256(src.hash + ':' + PARSER_VERSION)
const MIME: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', avif: 'image/avif' }

export function gitFor(ctx: Ctx, src: SourceConfig) {
  return new GitSource(src, { testMode: ctx.testMode, tmpDir: join(ctx.dataDir, 'tmp'), identity: ctx.gitIdentity })
}

export type Eligibility = { kind: 'document'; media: Media } | { kind: 'asset'; mime: string } | { kind: 'excluded'; reason: string }
export function classify(src: SourceConfig, path: string): Eligibility {
  if (path.split('/').some(seg => seg.startsWith('.'))) return { kind: 'excluded', reason: 'hidden' }
  if (src.exclude.some(g => minimatch(path, g, { dot: true }))) return { kind: 'excluded', reason: 'excluded' }
  const media = mediaFor(path)
  if (media && src.include.some(g => minimatch(path, g))) {
    if (!src.formats.includes(media)) return { kind: 'excluded', reason: 'format-not-enabled' }
    return { kind: 'document', media }
  }
  const ext = path.split('.').pop()!.toLowerCase()
  if (src.assets.include.some(g => minimatch(path, g)) && src.assets.extensions.includes(ext as any) && MIME[ext]) return { kind: 'asset', mime: MIME[ext] }
  return { kind: 'excluded', reason: media ? 'not-included' : 'unsupported-type' }
}

/** 'yes' or a human-readable read-only reason. */
export function editability(src: SourceConfig, path: string, media: string): string {
  if (media === 'html') {
    if (src.html.generated_patterns.some(g => minimatch(path, g))) return 'Generated HTML is read-only'
    if (!src.html.source_patterns.some(g => minimatch(path, g))) return 'HTML not declared as source HTML is read-only'
  }
  if (src.kind === 'folder') return 'Folder sources are read-only in this release'
  if (!src.write.enabled || src.write.mode === 'disabled') return 'Writes are disabled for this source'
  return 'yes'
}

interface Staged { path: string; id: string; media: string; bytes: Buffer; blob?: string; mtime?: string; unstable: boolean }

export async function scanSource(ctx: Ctx, sourceId: string, opts: { force?: boolean } = {}) {
  const { db } = ctx
  const configured = ctx.config.source(sourceId)
  db.prepare('INSERT OR IGNORE INTO source_state(source) VALUES(?)').run(sourceId)
  if (!configured) { db.prepare("UPDATE source_state SET status='disabled' WHERE source=?").run(sourceId); return { status: 'disabled' as const } }
  // A hermeneut.conf at the folder's root is read on every scan, so editing it needs no restart.
  const conf = configured.kind === 'folder' && configured.project_conf && !existsSync(join(configured.root!, STOP_FILE)) ? readProjectConf(configured.root!) : null
  const src = conf ? withProjectConf(configured, conf) : configured
  const limits = ctx.config.sources.scan
  const state = db.prepare('SELECT * FROM source_state WHERE source=?').get(sourceId) as any
  const epoch = state.content_epoch as number
  const pHash = policyHash(src)
  // A changed source policy or parser version invalidates every cached parse.
  if (state.policy_hash && state.policy_hash !== pHash) opts = { ...opts, force: true }
  const started = now()
  const run = Number(db.prepare("INSERT INTO scan_runs(source,config_hash,epoch,started_at,status) VALUES(?,?,?,?,'running')").run(sourceId, pHash, epoch, started).lastInsertRowid)
  const priorStatus = state.status as string
  db.prepare("UPDATE source_state SET status='scanning', last_attempt=? WHERE source=?").run(started, sourceId)
  const counts = { discovered: 0, indexed: 0, unchanged: 0, excluded: 0, errors: 0, deleted: 0 }
  const errorClasses: Record<string, number> = {}
  const bump = (k: string) => { errorClasses[k] = (errorClasses[k] ?? 0) + 1 }
  for (const _ of conf?.issues ?? []) { counts.errors++; bump('conf-invalid') }
  const finishRun = (status: string, revision: string | null) => db.prepare('UPDATE scan_runs SET finished_at=?, revision=?, discovered=?, indexed=?, unchanged=?, excluded=?, errors=?, deleted=?, error_classes=?, status=? WHERE id=?')
    .run(now(), revision, counts.discovered, counts.indexed, counts.unchanged, counts.excluded, counts.errors, counts.deleted, JSON.stringify(errorClasses), status, run)

  const existing = new Map((db.prepare('SELECT id, path, hash, parser_version, editable, blob FROM documents WHERE source=?').all(sourceId) as any[]).map(r => [r.path, r]))
  const staged: Staged[] = []; const unchanged: string[] = []; const retained: string[] = []
  const assets: { path: string; mime: string; bytes: Buffer }[] = []
  let complete = true, revision: string | null = null, commitTime: string | null = null
  try {
    if (src.kind === 'git') {
      const git = gitFor(ctx, src)
      revision = await git.fetch()
      commitTime = await git.commitTime(revision)
      const entries = await git.tree(revision)
      for (const e of entries) {
        if (e.type === 'commit') { counts.excluded++; bump('submodule'); continue }
        if (e.type !== 'blob') continue
        counts.discovered++
        if (e.mode === '120000') { counts.excluded++; bump('symlink'); continue }
        const cls = classify(src, e.path)
        if (cls.kind === 'excluded') { counts.excluded++; bump(cls.reason); continue }
        if (cls.kind === 'asset') {
          if (e.size > limits.max_asset_bytes) { counts.excluded++; bump('asset-too-large'); continue }
          assets.push({ path: e.path, mime: cls.mime, bytes: await git.blob(e.blob) }); continue
        }
        if (e.size > limits.max_text_bytes) { counts.excluded++; counts.errors++; bump('too-large'); if (existing.has(e.path)) retained.push(e.path); continue }
        if (staged.length + unchanged.length >= limits.max_documents_per_source) { complete = false; counts.errors++; bump('document-limit'); break }
        const prev = existing.get(e.path)
        const editable = editability(src, e.path, cls.media)
        if (!opts.force && prev && prev.blob === e.blob && prev.parser_version === PARSER_VERSION && prev.editable === editable) { unchanged.push(e.path); counts.unchanged++; continue }
        staged.push({ path: e.path, id: docId(sourceId, e.path), media: cls.media, bytes: await git.blob(e.blob), blob: e.blob, unstable: false })
      }
    } else {
      // Only walk directories that an include or asset pattern could reach (e.g. `docs/**` but not `src/`).
      const reach = [...src.include, ...src.assets.include]
      // ...and skip whole folders an exclude rule drops (e.g. `website/public/**`), so a broad include stays cheap.
      const pruned = src.exclude.filter(g => g.endsWith('/**')).map(g => g.slice(0, -3))
      // A stop file at the root opts the folder out: a complete, empty enumeration removes its documents.
      const en = existsSync(join(src.root!, STOP_FILE)) ? { entries: [], complete: true, errors: [], skipped: [{ path: STOP_FILE, reason: 'opted-out' }] }
        : enumerateFolder(src.root!, limits.max_documents_per_source * 4, dir => !dir.split('/').some(seg => seg.startsWith('.')) && reach.some(g => minimatch(dir, g, { partial: true })) && !pruned.some(g => minimatch(dir, g, { dot: true })))
      complete = en.complete
      for (const er of en.errors) { counts.errors++; bump(er.reason) }
      for (const s of en.skipped) { counts.excluded++; bump(s.reason) }
      if (en.errors.some(e => e.path === '')) throw new GitError('unavailable', 'folder root unavailable')
      for (const e of en.entries) {
        counts.discovered++
        const cls = classify(src, e.path)
        if (cls.kind === 'excluded') { counts.excluded++; bump(cls.reason); continue }
        if (cls.kind === 'asset') {
          if (e.size > limits.max_asset_bytes) { counts.excluded++; bump('asset-too-large'); continue }
          const r = readStable(src.root!, e.path, limits.max_asset_bytes)
          if ('error' in r) { counts.errors++; bump(r.error); continue }
          assets.push({ path: e.path, mime: cls.mime, bytes: r.bytes }); continue
        }
        if (e.size > limits.max_text_bytes) { counts.excluded++; counts.errors++; bump('too-large'); if (existing.has(e.path)) retained.push(e.path); continue }
        if (staged.length + unchanged.length >= limits.max_documents_per_source) { complete = false; counts.errors++; bump('document-limit'); break }
        const r = readStable(src.root!, e.path, limits.max_text_bytes)
        if ('error' in r) {
          counts.errors++; bump(r.error)
          if (existing.has(e.path)) { retained.push(e.path); if (r.error === 'unstable') db.prepare('UPDATE documents SET unstable=1 WHERE source=? AND path=?').run(sourceId, e.path) }
          continue
        }
        const prev = existing.get(e.path)
        const editable = editability(src, e.path, cls.media)
        const h = sha256(r.bytes)
        const mtime = new Date(r.mtimeMs).toISOString()
        if (!opts.force && prev && prev.hash === h && prev.parser_version === PARSER_VERSION && prev.editable === editable) { unchanged.push(e.path); counts.unchanged++; db.prepare('UPDATE documents SET mtime=?, unstable=0 WHERE source=? AND path=?').run(mtime, sourceId, e.path); continue }
        staged.push({ path: e.path, id: docId(sourceId, e.path), media: cls.media, bytes: r.bytes, mtime, unstable: false })
      }
    }
  } catch (err: any) {
    const kind = err instanceof GitError ? err.kind : 'other'
    bump(kind); counts.errors++
    finishRun('failed', revision)
    db.prepare('UPDATE source_state SET status=?, last_error=? WHERE source=?').run(state.last_success ? 'degraded' : 'unavailable', `${kind}: ${String(err.message).slice(0, 300)}`, sourceId)
    return { status: 'failed' as const, error: kind }
  }

  // Parse outside the publication transaction.
  const observed = now()
  const rows = [] as any[]
  for (const s of staged) {
    let text: string
    try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(s.bytes) } catch { counts.errors++; bump('encoding'); if (existing.has(s.path)) retained.push(s.path); continue }
    const p = parseSource(s.path, text, src.metadata)
    rows.push({ s, p })
  }

  // Publish atomically, fenced by content epoch and current policy.
  const result = tx(db, () => {
    const cur = db.prepare('SELECT content_epoch FROM source_state WHERE source=?').get(sourceId) as any
    const live = ctx.config.source(sourceId)
    if (cur.content_epoch !== epoch || !live || policyHash(live) !== pHash) return 'superseded'
    const gen = (state.generation as number) + 1
    const ins = db.prepare(`INSERT INTO documents(id,source,project,path,media,title,title_origin,headings,body_text,original,native,diagnostics,tags,categories,dates,revision,blob,hash,mtime,commit_time,observed_at,editable,unstable,generation,parser_version)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(source,path) DO UPDATE SET project=excluded.project, media=excluded.media, title=excluded.title, title_origin=excluded.title_origin, headings=excluded.headings, body_text=excluded.body_text, original=excluded.original, native=excluded.native, diagnostics=excluded.diagnostics, tags=excluded.tags, categories=excluded.categories, dates=excluded.dates, revision=excluded.revision, blob=excluded.blob, hash=excluded.hash, mtime=excluded.mtime, commit_time=excluded.commit_time, observed_at=excluded.observed_at, editable=excluded.editable, unstable=excluded.unstable, generation=excluded.generation, parser_version=excluded.parser_version`)
    const facet = db.prepare('INSERT INTO doc_facets VALUES(?,?,?,?)')
    for (const { s, p } of rows) {
      ins.run(s.id, sourceId, src.project, s.path, s.media, p.title, p.titleOrigin, p.headings.map((h: any) => h.text).join('\n'), p.text, s.bytes, JSON.stringify(p.native), JSON.stringify(p.diagnostics), JSON.stringify(p.tags), JSON.stringify(p.categories), JSON.stringify(p.dates), revision, s.blob ?? null, sha256(s.bytes), s.mtime ?? null, commitTime, observed, editability(src, s.path, s.media), 0, gen, PARSER_VERSION)
      db.prepare('DELETE FROM doc_facets WHERE document=?').run(s.id)
      for (const t of p.tags) facet.run(s.id, 'tag', t, t.toLowerCase())
      for (const c of p.categories) facet.run(s.id, 'category', c, c.toLowerCase())
      for (const d of p.dates) if (d.iso) facet.run(s.id, 'date:' + d.key, d.iso, d.iso)
      db.prepare('DELETE FROM tombstones WHERE id=?').run(s.id)
      counts.indexed++
    }
    // Unchanged documents: refresh observed revision and generation.
    const touch = db.prepare('UPDATE documents SET revision=?, commit_time=?, observed_at=?, generation=? WHERE source=? AND path=?')
    for (const p of unchanged) touch.run(revision, commitTime, observed, gen, sourceId, p)
    if (complete) {
      const seen = new Set([...unchanged, ...rows.map(r => r.s.path), ...retained])
      for (const [path, prev] of existing) if (!seen.has(path)) {
        db.prepare('DELETE FROM documents WHERE id=?').run(prev.id)
        db.prepare('INSERT OR REPLACE INTO tombstones VALUES(?,?,?,?)').run(prev.id, sourceId, path, observed)
        counts.deleted++
      }
      db.prepare('DELETE FROM assets WHERE source=?').run(sourceId)
    }
    const insA = db.prepare('INSERT OR REPLACE INTO assets VALUES(?,?,?,?,?,?)')
    for (const a of assets) insA.run(sourceId, a.path, a.mime, a.bytes, sha256(a.bytes), gen)
    const status = complete && counts.errors === 0 ? 'fresh' : 'degraded'
    db.prepare('UPDATE source_state SET content_epoch=content_epoch+1, policy_hash=?, status=?, revision=?, generation=?, last_success=?, last_error=? WHERE source=?')
      .run(pHash, status, revision, gen, observed, counts.errors ? JSON.stringify(errorClasses) : null, sourceId)
    return status
  })
  if (result === 'superseded') {
    finishRun('superseded', revision)
    // Leave the status to the newer publication; if none has landed yet, restore what it was before this scan.
    db.prepare("UPDATE source_state SET status=? WHERE source=? AND status='scanning'").run(priorStatus && priorStatus !== 'scanning' ? priorStatus : 'never_scanned', sourceId)
    return { status: 'superseded' as const }
  }
  finishRun(result, revision)
  return { status: result as 'fresh' | 'degraded', revision, counts }
}

/** Remove derived rows of sources no longer configured/enabled (immediately hidden by queries anyway). */
export function purgeUnconfigured(ctx: Ctx) {
  const enabled = new Set(ctx.config.sources.sources.filter(s => s.enabled).map(s => s.id))
  tx(ctx.db, () => {
    for (const r of ctx.db.prepare('SELECT DISTINCT source FROM documents UNION SELECT DISTINCT source FROM assets').all() as any[]) {
      if (enabled.has(r.source)) continue
      ctx.db.prepare('DELETE FROM documents WHERE source=?').run(r.source)
      ctx.db.prepare('DELETE FROM assets WHERE source=?').run(r.source)
    }
  })
}

/** Full rebuild. scratch=true deletes only derived tables first (A06); grants, views, tokens and receipts survive. */
export async function rebuild(ctx: Ctx, opts: { scratch?: boolean } = {}) {
  if (opts.scratch) tx(ctx.db, () => {
    ctx.db.exec('DELETE FROM doc_facets; DELETE FROM documents; DELETE FROM assets; DELETE FROM tombstones;')
    ctx.db.exec("UPDATE source_state SET content_epoch=content_epoch+1, generation=0, revision=NULL, status='never_scanned'")
  })
  purgeUnconfigured(ctx)
  const results: Record<string, unknown> = {}
  for (const s of ctx.config.sources.sources.filter(s => s.enabled)) results[s.id] = await scanSource(ctx, s.id, { force: true })
  return results
}

export function sourceStatus(ctx: Ctx, sourceId: string) {
  const src = ctx.config.sources.sources.find(s => s.id === sourceId)
  const st = ctx.db.prepare('SELECT * FROM source_state WHERE source=?').get(sourceId) as any
  // An admin-ignored project is reported as disabled, so monitoring doesn't alert on scans it deliberately skips.
  if (!src || !src.enabled || isIgnored(ctx.db, src.project)) return { status: 'disabled', state: st }
  if (!st || !st.last_attempt) return { status: 'never_scanned', state: st }
  let status = st.status as string
  if (status === 'fresh' && st.last_success && Date.now() - Date.parse(st.last_success) > 2 * ctx.config.sources.scan.interval_seconds * 1000) status = 'stale'
  return { status, state: st }
}
