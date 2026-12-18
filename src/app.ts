// HTTP application: server-rendered website (htmx-enhanced) and versioned agent JSON API sharing
// one authorization and mutation service.
import { discoverCandidates, STOP_FILE } from './discovery.ts'
import { CONF_FILE } from './projectconf.ts'
import { Hono, type Context } from 'hono'
import { html, raw } from 'hono/html'
import { getCookie, setCookie, deleteCookie } from 'hono/cookie'
import { getConnInfo } from '@hono/node-server/conninfo'
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join, dirname, posix } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createTwoFilesPatch } from 'diff'
import { type Ctx, sourceStatus, gitFor, scanSource, docId } from './indexer.ts'
import { type Principal, principalForIdentity, principalForToken, sourceAccess, readableSources, canManage, canEditShared, AuthError } from './auth.ts'
import { search, facets, parseQuery, QuerySyntaxError, suggest, correctQuery, fold, type SearchRequest, type Correction } from './search.ts'
import { renderDocument, renderPreview, parseSource } from './parse.ts'
import { submitEdit, publicOperation, retryOperation, versionToken, EditError, PHASE_LABEL, operationRow } from './edits.ts'
import { enqueue } from './jobs.ts'
import { ignoredProjects, ignoredSet, ignoreProject, restoreProject } from './ignore.ts'
import { countResponse, metricsAccess, renderMetrics } from './metrics.ts'
import { ConfigConflict, ConfigError, type Filters, type ViewDef, LAYOUTS, RESULTS, DENSITIES, SORTS, GROUPS, TOKEN_COLORS, FONT_IDS, SLUG } from './config.ts'
import { type Theme, resolveAppearance, tokenCss } from './ui/theme.ts'
import { page, RESULT_TEMPLATES, grouped, diffView, fmtTime, timeAgo, staleBadge, type NavGroup } from './ui/templates.ts'
import { staleDays, staleBefore, spanLabel, isStale, lastChanged } from './freshness.ts'
import { statSync } from 'node:fs'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
export interface AppOptions {
  authMode: 'tailscale' | 'dev' | 'test'; csrfSecret: string; themes: Map<string, Theme>; buildSha: string; devIdentity?: string
  kick?: () => void // run queued jobs promptly (embedded worker)
  workerStatus?: () => { heartbeat: string | null; queue_age_ms: number }
  staleDays?: number // default HERMENEUT_STALE_DAYS (180; 0 turns stale marking off)
}
type Env = { Variables: { p: Principal; rid: string; api: boolean } }
const PAGE_SIZES = [10, 25, 50, 100]

class HttpError extends Error { status: number; code: string; detail?: any; constructor(status: number, code: string, message: string, detail?: any) { super(message); this.status = status; this.code = code; this.detail = detail } }

export function createApp(ctx: Ctx, opts: AppOptions) {
  const app = new Hono<Env>()
  const { db, config } = ctx
  app.use('*', async (c, next) => { await next(); countResponse(c.res.status) })
  // Sources of projects an admin has ignored are treated as switched off everywhere a reader can look.
  const enabledIds = () => { const ig = ignoredSet(db); return config.sources.sources.filter(s => s.enabled && !ig.has(s.project)).map(s => s.id) }
  const projectIgnored = (sourceId: string) => { const s = config.source(sourceId); return !s || ignoredSet(db).has(s.project) }
  const labels = () => ({
    source: Object.fromEntries(config.sources.sources.map(s => [s.id, s.label])),
    project: Object.fromEntries(config.sources.projects.map(p => [p.id, p.label])),
    // Sources that are their project's only source: the project name alone identifies them in breadcrumbs.
    sole: new Set(config.sources.sources.filter(s => config.sources.sources.filter(o => o.project === s.project).length === 1).map(s => s.id)),
  })
  // Freshness: documents unchanged for longer than this are marked stale (src/freshness.ts).
  const STALE_DAYS = opts.staleDays ?? staleDays()
  const staleSpan = STALE_DAYS ? spanLabel(STALE_DAYS) : undefined
  const cutoff = () => staleBefore(STALE_DAYS)
  // One query for every source's count (coverage lists each readable source on every search).
  const staleBySource = (sourceIds: string[]) => { const c = cutoff(); return new Map<string, number>(c ? (db.prepare('SELECT source, count(*) n FROM documents WHERE source IN (SELECT value FROM json_each(?)) AND mtime IS NOT NULL AND mtime < ? GROUP BY source').all(JSON.stringify(sourceIds), c) as any[]).map(r => [r.source, Number(r.n)]) : []) }
  const staleCount = (sourceIds: string[]) => { const c = cutoff(); return c ? Number((db.prepare('SELECT count(*) n FROM documents WHERE source IN (SELECT value FROM json_each(?)) AND mtime IS NOT NULL AND mtime < ?').get(JSON.stringify(sourceIds), c) as any).n) : 0 }
  // The copier add-on (deploy/tailscale) stamps a file after each full copy of the share; show it when configured.
  const mirrorSynced = () => { const f = process.env.HERMENEUT_MIRROR_STAMP; if (!f) return undefined; try { return statSync(f).mtime.toISOString() } catch { return null } }
  // Oldest successful scan among sources: a folder is only as current as its least recently read source, and, behind
  // the copier, no more current than the copy it reads.
  const lastSynced = (sourceIds: string[]) => {
    let oldest: string | null = null
    for (const id of sourceIds) { const t = sourceStatus(ctx, id).state?.last_success ?? null; if (!t) return null; if (!oldest || t < oldest) oldest = t }
    const copy = mirrorSynced()
    return copy === null ? null : copy && oldest && copy < oldest ? copy : oldest
  }
  const csrfFor = (p: Principal) => createHmac('sha256', opts.csrfSecret).update(p.actor + ':' + p.workspace).digest('hex')

  // --- request plumbing ---------------------------------------------------------------------
  app.use('*', async (c, next) => {
    c.set('rid', 'req_' + randomUUID().slice(0, 12))
    c.set('api', c.req.path.startsWith('/api/'))
    await next()
    c.header('X-Request-Id', c.get('rid'))
    c.header('X-Content-Type-Options', 'nosniff')
    c.header('Referrer-Policy', 'same-origin')
    c.header('X-Frame-Options', 'DENY')
    if (!c.res.headers.get('Cache-Control')) c.header('Cache-Control', 'private, no-store')
    c.header('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'")
  })
  app.onError((err, c) => {
    const rid = c.get('rid')
    let status = 500, code = 'internal', message = 'Internal error', detail: any
    if (err instanceof HttpError || err instanceof EditError || err instanceof AuthError) { status = err.status; code = err.code; message = err.message; detail = (err as any).detail }
    else if (err instanceof QuerySyntaxError) { status = 422; code = 'query_syntax'; message = err.message; detail = { position: err.position } }
    else if (err instanceof ConfigConflict) { status = 409; code = 'config_conflict'; message = err.message }
    else if (err instanceof ConfigError) { status = 422; code = 'config_invalid'; message = err.message.slice(0, 500) }
    else console.error(JSON.stringify({ level: 'error', rid, path: c.req.path, error: String(err?.message ?? err).slice(0, 200) }))
    if (c.get('api') || !c.get('p')) return c.json({ schema_version: 1, request_id: rid, error: { code, message, ...(detail ? { detail } : {}) } }, status as any)
    return c.html(layout(c, 'Error', html`<h1>${status === 404 ? 'Not found' : 'Something went wrong'}</h1><div class="notice bad" role="alert"><p>${message}</p><p class="small muted">Request ${rid}</p></div><p><a href="javascript:history.back()">Go back</a> · <a href="/">Library</a></p>`), status as any)
  })

  // Health endpoints (no private data on live/ready).
  app.get('/health/live', c => c.json({ status: 'live' }))
  app.get('/health/ready', c => {
    let dbOk = true
    try { db.prepare('SELECT 1 FROM schema_migrations LIMIT 1').get() } catch { dbOk = false }
    const ok = dbOk && opts.buildSha !== ''
    return c.json({ status: ok ? 'ready' : 'not_ready', database: dbOk, migrations: dbOk, config_generation: config.generation, build_sha: opts.buildSha || 'unknown' }, ok ? 200 : 503)
  })
  // Machine metrics: bearer token from HERMENEUT_METRICS_TOKEN_FILE, independent of sign-in and sessions.
  app.get('/metrics', c => {
    const access = metricsAccess(c.req.header('Authorization'))
    if (access === 'disabled') return c.json({ error: { code: 'not_found', message: 'Not found' } }, 404)
    if (access === 'denied') return c.json({ error: { code: 'unauthenticated', message: 'Metrics token required' } }, 401)
    return c.body(renderMetrics(ctx, opts.buildSha), 200, { 'Content-Type': 'text/plain; version=0.0.4; charset=utf-8', 'Cache-Control': 'no-store' })
  })
  app.get('/static/htmx.js', c => { c.header('Cache-Control', 'public, max-age=3600'); return c.body(readFileSync(join(ROOT, 'node_modules/htmx.org/dist/htmx.min.js')), 200, { 'Content-Type': 'text/javascript; charset=utf-8' }) })
  for (const f of ['app.css', 'app.js', 'openapi.json', 'vendor/autocomplete-js.min.js', 'vendor/autocomplete-theme-classic.min.css']) app.get(`/static/${f}`, c => { c.header('Cache-Control', 'public, max-age=300'); return c.body(readFileSync(join(ROOT, 'public', f)), 200, { 'Content-Type': f.endsWith('.css') ? 'text/css; charset=utf-8' : f.endsWith('.js') ? 'text/javascript; charset=utf-8' : 'application/json' }) })

  // Authentication: bearer tokens (agents) or the verified identity boundary (humans).
  app.use('*', async (c, next) => {
    const auth = c.req.header('Authorization')
    const ws = config.sources.workspace
    let p: Principal | null = null
    if (auth) {
      const m = /^Bearer (\S+)$/.exec(auth)
      p = m ? principalForToken(db, ws, m[1]) : null
      if (!p) throw new HttpError(401, 'unauthenticated', 'Invalid, expired or revoked token')
    } else {
      let identity: string | undefined
      const remote = (() => { try { return getConnInfo(c).remote.address ?? '' } catch { return '' } })()
      const loopback = ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(remote)
      if (opts.authMode === 'tailscale') {
        // Only the local Tailscale Serve proxy may assert identity; the app must bind to loopback.
        if (loopback) identity = c.req.header('Tailscale-User-Login') ?? undefined
      } else if (opts.authMode === 'dev') {
        if (loopback) identity = opts.devIdentity
      } else if (opts.authMode === 'test') identity = c.req.header('X-Test-Identity') ?? undefined
      if (!identity) throw new HttpError(401, 'unauthenticated', 'Authentication required')
      p = principalForIdentity(db, ws, identity)
      if (!p) throw new HttpError(403, 'not_enrolled', 'Your identity is not a member of this workspace')
      // CSRF: browser mutations need same-origin and a per-actor token.
      if (!['GET', 'HEAD', 'OPTIONS'].includes(c.req.method)) {
        if (c.req.header('Sec-Fetch-Site') === 'cross-site') throw new HttpError(403, 'csrf', 'Cross-site request refused')
        const origin = c.req.header('Origin')
        const host = c.req.header('Host')
        // Behind a proxy such as Tailscale Serve the Host header may name the loopback backend; the configured public origin also counts.
        const publicHost = process.env.HERMENEUT_ORIGIN ? new URL(process.env.HERMENEUT_ORIGIN).host : null
        if (origin && host && new URL(origin).host !== host && new URL(origin).host !== publicHost) throw new HttpError(403, 'csrf', 'Cross-origin request refused')
        let token = c.req.header('X-CSRF-Token')
        if (!token && (c.req.header('Content-Type') ?? '').includes('form')) token = String((await c.req.parseBody())['_csrf'] ?? '')
        const want = csrfFor(p)
        if (!token || token.length !== want.length || !timingSafeEqual(Buffer.from(token), Buffer.from(want))) throw new HttpError(403, 'csrf', 'Missing or invalid form token; reload the page and try again')
      }
    }
    c.set('p', p)
    await next()
  })

  // --- shared helpers -------------------------------------------------------------------------
  const readable = (p: Principal) => readableSources(db, p, enabledIds())
  function appearanceFor(c: Context<Env>) {
    return resolveAppearance(opts.themes, config.views, { theme: getCookie(c, 'hm_theme'), density: getCookie(c, 'hm_density') })
  }
  function coverage(p: Principal) {
    const ids = readable(p)
    let stale = 0, failed = 0
    for (const id of ids) { const s = sourceStatus(ctx, id).status; if (s === 'stale' || s === 'degraded') stale++; if (s === 'unavailable' || s === 'never_scanned') failed++ }
    return { stale, failed, total: ids.length }
  }
  function navFor(p: Principal, current: string): NavGroup[] {
    const srcs = readable(p)
    const groups: NavGroup[] = []
    const viewItems = config.views.navigation.filter(n => n.view).map(n => ({ href: `/search?view=${n.view}`, label: n.label, current: current === `view:${n.view}` }))
    if (viewItems.length) groups.push({ id: 'views', label: 'Views', items: viewItems })
    const dyn = config.views.navigation.filter(n => n.dynamic_group)
    const kinds = dyn.length ? dyn : [{ id: 'projects', label: 'Projects', dynamic_group: 'project' as const }]
    const L = labels()
    for (const n of kinds) {
      let rows: any[] = []
      const arg = JSON.stringify(srcs)
      if (n.dynamic_group === 'project') rows = db.prepare('SELECT project AS v, count(*) n FROM documents WHERE source IN (SELECT value FROM json_each(?)) GROUP BY project ORDER BY project').all(arg) as any[]
      else if (n.dynamic_group === 'source') rows = db.prepare('SELECT source AS v, count(*) n FROM documents WHERE source IN (SELECT value FROM json_each(?)) GROUP BY source ORDER BY source').all(arg) as any[]
      else rows = db.prepare(`SELECT min(f.value) AS v, count(DISTINCT f.document) n FROM doc_facets f JOIN documents d ON d.id=f.document WHERE f.kind=? AND d.source IN (SELECT value FROM json_each(?)) GROUP BY f.folded ORDER BY f.folded LIMIT 100`).all(n.dynamic_group === 'tag' ? 'tag' : 'category', arg) as any[]
      const key = n.dynamic_group === 'project' ? 'projects' : n.dynamic_group === 'source' ? 'sources' : n.dynamic_group === 'tag' ? 'tags' : 'categories'
      const synced = (ids: string[]) => { const t = lastSynced(ids); return t ? `Last synced ${fmtTime(t)}` : undefined }
      const items = rows.map(r => ({ href: `/search?${key}=${encodeURIComponent(r.v)}`, label: n.dynamic_group === 'project' ? L.project[r.v] ?? r.v : n.dynamic_group === 'source' ? L.source[r.v] ?? r.v : r.v, count: Number(r.n), current: current === `${key}:${r.v}`,
        ...(n.dynamic_group === 'project' ? { project: r.v, title: synced(srcs.filter(id => config.source(id)?.project === r.v)) } : n.dynamic_group === 'source' ? { title: synced([r.v]) } : {}) }))
      if (items.length) groups.push({ id: n.id, label: n.label, items }) // empty dynamic groups are hidden
    }
    return groups
  }
  function layout(c: Context<Env>, title: string, body: any, current = '', flash?: { kind: string; text: any }) {
    const p = c.get('p')
    flash ??= p ? projectFlash(c) : undefined
    return page({ title, appearance: appearanceFor(c), who: p?.identity, role: p?.role, admin: p ? canManage(p) : false, nav: p ? navFor(p, current) : [], body, csrf: p ? csrfFor(p) : undefined, coverage: p ? coverage(p) : undefined, flash })
  }
  // One-shot notice after ignoring or restoring a project, carried across the redirect in a short-lived cookie.
  function projectFlash(c: Context<Env>) {
    const v = getCookie(c, 'hm_flash')
    if (!v) return undefined
    deleteCookie(c, 'hm_flash', { path: '/' })
    const m = /^(ignored|restored):([a-z0-9][a-z0-9-]{0,63})$/.exec(v)
    if (!m) return undefined
    const name = labels().project[m[2]] ?? m[2]
    return m[1] === 'ignored'
      ? { kind: 'ok', text: html`<strong>${name}</strong> is now ignored. Its documents are hidden from search and it is no longer scanned. Nothing in the project folder was changed. <form class="inline" method="post" action="/projects/${m[2]}/restore">${csrfField(c)}<button class="secondary">Undo</button></form> <a href="/sources#ignored">Ignored projects</a>` }
      : { kind: 'ok', text: html`<strong>${name}</strong> is back in the library. A rescan has been queued.` }
  }
  const csrfField = (c: Context<Env>) => html`<input type="hidden" name="_csrf" value="${csrfFor(c.get('p'))}">`
  function visibleDoc(p: Principal, id: string) {
    const doc = db.prepare('SELECT * FROM documents WHERE id=?').get(id) as any
    if (!doc || projectIgnored(doc.source) || sourceAccess(db, p, doc.source) === 'none') return null
    return doc
  }
  const json = (c: Context<Env>, body: object, status = 200) => c.json({ schema_version: 1, request_id: c.get('rid'), ...body }, status as any)

  // --- search request parsing (shared by HTML and API) ----------------------------------------
  function searchRequest(c: Context<Env>, p: Principal): { req: SearchRequest; view?: ViewDef; results: string; layoutMode: string; group: string } {
    const q = c.req.query()
    const arr = (k: string) => { const v = c.req.queries(k) ?? c.req.queries(k + '[]') ?? []; return v.flatMap(x => x.split(',')).map(s => s.trim()).filter(Boolean).slice(0, 50) }
    const view = q.view ? config.views.views.find(v => v.id === q.view) : undefined
    if (q.view && !view) throw new HttpError(404, 'not_found', 'Unknown view')
    const base: Filters = view ? { ...view.filters } : {}
    const filters: Filters = { ...base }
    for (const k of ['projects', 'sources', 'tags', 'categories', 'formats', 'missing'] as const) { const v = arr(k); if (v.length) (filters as any)[k] = v }
    for (const k of ['path_prefix', 'date_field', 'date_from', 'date_to'] as const) if (q[k]) (filters as any)[k] = q[k].slice(0, 500)
    if (q.freshness) { if (q.freshness !== 'stale' && q.freshness !== 'fresh') throw new HttpError(400, 'malformed', 'freshness must be stale or fresh'); filters.freshness = q.freshness }
    if (filters.date_from && !/^\d{4}-\d{2}-\d{2}$/.test(filters.date_from)) throw new HttpError(400, 'malformed', 'date_from must be YYYY-MM-DD')
    if (filters.date_to && !/^\d{4}-\d{2}-\d{2}$/.test(filters.date_to)) throw new HttpError(400, 'malformed', 'date_to must be YYYY-MM-DD')
    const text = q.q !== undefined ? q.q : view?.query ?? ''
    if (text.length > 1000) throw new HttpError(400, 'malformed', 'Query longer than 1000 characters')
    const pageN = q.page ? Number(q.page) : 1
    if (!Number.isSafeInteger(pageN) || pageN < 1 || pageN > 1_000_000) throw new HttpError(400, 'malformed', 'page must be a positive integer')
    const size = q.page_size ? Number(q.page_size) : 25
    if (!Number.isSafeInteger(size) || size < 10 || size > 100) throw new HttpError(400, 'malformed', 'page_size must be 10–100')
    const sort = q.sort && (SORTS as readonly string[]).includes(q.sort) ? q.sort : view?.sort ?? config.views.defaults.sort
    const app = appearanceFor(c)
    return {
      req: { q: text, filters, sort, date_field: filters.date_field ?? view?.date_field ?? config.views.defaults.date_field, page: pageN, page_size: size, sources: readable(p), stale_before: cutoff() },
      view, results: q.results && (RESULTS as readonly string[]).includes(q.results) ? q.results : view?.results ?? app.results,
      layoutMode: view?.layout ?? app.layout, group: q.group_by && (GROUPS as readonly string[]).includes(q.group_by) ? q.group_by : view?.group_by ?? 'none',
    }
  }
  function coverageFor(p: Principal) {
    const ids = readable(p), stale = staleBySource(ids)
    return ids.map(id => { const st = sourceStatus(ctx, id); return { source: id, status: st.status, revision: st.state?.revision ?? null, last_success: st.state?.last_success ?? null, stale_documents: stale.get(id) ?? 0 } })
  }

  // --- website ----------------------------------------------------------------------------------
  const searchPage = async (c: Context<Env>) => {
    const p = c.get('p')
    const { req, view, results, group } = searchRequest(c, p)
    let res: ReturnType<typeof search> | null = null, err: string | null = null, fac: ReturnType<typeof facets> | null = null
    let corrected: Correction[] = []
    try {
      res = search(db, req)
      // Nothing found: retry once with the nearest spellings of any word the index doesn't know, and say so.
      if (res.total === 0 && req.q.trim()) {
        const fix = correctQuery(db, parseQuery(req.q))
        if (fix.corrections.length) { const again = search(db, req, fix.parsed); if (again.total) { res = again; corrected = fix.corrections } }
      }
      if (!corrected.length) fac = facets(db, req)
    } catch (e) { if (e instanceof QuerySyntaxError) err = e.message; else throw e }
    const L = labels()
    const qs = (over: Record<string, string | number>) => { const u = new URL(c.req.url); for (const [k, v] of Object.entries(over)) u.searchParams.set(k, String(v)); return u.pathname + u.search }
    const tpl = RESULT_TEMPLATES[results] ?? RESULT_TEMPLATES.list
    const lastPage = res ? Math.max(1, Math.ceil(res.total / req.page_size)) : 1
    const facetBox = (title: string, key: string, rows: any[], label: (v: string) => string = v => v) => rows.length ? html`<details><summary>${title} (${rows.length})</summary><ul>${rows.slice(0, 30).map(r => html`<li><a href="${qs({ [key]: r.value, page: 1 })}">${label(r.value)}</a> <span class="muted small">${r.n}</span></li>`)}</ul></details>` : ''
    const region = html`<div id="results-region" aria-live="polite">
      ${err ? html`<div class="notice bad" role="alert"><strong>Search syntax:</strong> ${err}</div>` : ''}
      ${corrected.length ? html`<div class="notice" role="status">No exact matches for ${corrected.map((k, i) => html`${i ? ', ' : ''}<strong>${k.from}</strong>`)}. Showing results for ${corrected.map((k, i) => html`${i ? ', ' : ''}${k.to.map((w, j) => html`${j ? ' or ' : ''}<strong>${w}</strong>`)}`)}.</div>` : ''}
      ${res ? html`<h2 id="results-heading" tabindex="-1">${res.total === 1 ? '1 matching document' : `${res.total} matching documents`}${res.total ? html` <span class="muted small">page ${req.page} of ${lastPage}</span>` : ''}</h2>
        ${fac ? html`<div class="facets">${facetBox('Projects', 'projects', fac.projects, v => L.project[v] ?? v)}${facetBox('Sources', 'sources', fac.sources, v => L.source[v] ?? v)}${facetBox('Tags', 'tags', fac.tags)}${facetBox('Categories', 'categories', fac.categories)}${facetBox('Formats', 'formats', fac.formats)}${facetBox('Freshness', 'freshness', fac.freshness, v => v === 'stale' ? `Stale (unchanged ${staleSpan}+)` : 'Changed recently')}</div>` : ''}
        ${res.total === 0 ? html`<div class="notice">${readable(p).length === 0 ? 'No sources are available to you yet. An administrator registers sources in config/sources.yaml and grants access.' : html`No documents match. <a href="/search">Clear the query and filters</a>.`}</div>` : ''}
        ${res.items.length ? grouped(res.items, group, items => tpl({ items, sourceLabels: L.source, projectLabels: L.project, soleSources: L.sole, staleSpan }), L) : (res.total ? html`<p>This page is past the end of the results.</p>` : '')}
        <nav class="pager" aria-label="Pagination">${req.page > 1 ? html`<a href="${qs({ page: req.page - 1 })}" rel="prev">← Previous</a>` : ''}${res.has_more ? html`<a href="${qs({ page: req.page + 1 })}" rel="next">Next →</a>` : ''}</nav>` : ''}
    </div>`
    if (c.req.header('HX-Request') && c.req.header('HX-Target') === 'results-region') return c.html(region)
    const f = req.filters
    const activeFilters = Object.entries(f).filter(([, v]) => Array.isArray(v) ? v.length : v).map(([k, v]) => `${k}: ${Array.isArray(v) ? v.join(', ') : v}`)
    const body = html`<h1>${view ? view.label : 'Search'}</h1>
      <form class="search-form" action="/search" method="get" role="search" hx-get="/search" hx-target="#results-region" hx-select="#results-region" hx-swap="outerHTML" hx-push-url="true" hx-trigger="submit, input changed delay:250ms from:#q, change from:select" hx-sync="this:replace">
        ${view ? html`<input type="hidden" name="view" value="${view.id}">` : ''}
        ${Object.entries(f).flatMap(([k, v]) => Array.isArray(v) ? v.map(x => html`<input type="hidden" name="${k}" value="${x}">`) : (k === 'path_prefix' || k.startsWith('date_')) && v ? [html`<input type="hidden" name="${k}" value="${v}">`] : [])}
        <label for="q">Search</label><input id="q" type="search" name="q" value="${req.q}" maxlength="1000" placeholder='words, "a phrase", OR, -exclude, pre*' autocomplete="off">
        <label>Sort <select name="sort">${SORTS.map(s => html`<option value="${s}"${s === req.sort ? raw(' selected') : ''}>${s.replace(/_/g, ' ')}</option>`)}</select></label>
        <label>Show as <select name="results">${RESULTS.map(r => html`<option${r === results ? raw(' selected') : ''}>${r}</option>`)}</select></label>
        <label>Group <select name="group_by">${GROUPS.map(g => html`<option${g === group ? raw(' selected') : ''}>${g}</option>`)}</select></label>
        <button type="submit">Search</button><span class="htmx-indicator small muted" aria-hidden="true">Searching…</span>
      </form>
      ${freshnessLine(req)}
      ${activeFilters.length ? html`<p class="small">Filters: ${activeFilters.join(' · ')} — <a href="/search${req.q ? '?q=' + encodeURIComponent(req.q) : ''}">clear filters</a></p>` : ''}
      <p class="small"><a href="/views/new?${new URL(c.req.url).searchParams.toString()}">Save this search as a view</a></p>
      ${region}`
    const cur = view ? `view:${view.id}` : (['projects', 'sources', 'tags', 'categories'] as const).map(k => (f as any)[k]?.length === 1 ? `${k}:${(f as any)[k][0]}` : '').find(Boolean) ?? ''
    return c.html(layout(c, view ? view.label : 'Search', body, cur))
  }
  // Under the heading of a page narrowed to one project or source: when it was last synced and how much has gone stale.
  function freshnessLine(req: SearchRequest) {
    const f = req.filters
    const ids = f.sources?.length === 1 ? req.sources.filter(id => id === f.sources![0]) : f.projects?.length === 1 ? req.sources.filter(id => config.source(id)?.project === f.projects![0]) : []
    if (!ids.length) return ''
    const stale = staleCount(ids)
    const u = new URLSearchParams(f.sources?.length === 1 ? { sources: f.sources[0] } : { projects: f.projects![0] })
    u.set('freshness', 'stale'); u.set('sort', 'changed_asc')
    return html`<p class="freshness small muted">Last synced ${timeAgo(lastSynced(ids))}${STALE_DAYS ? html` · ${stale ? html`<a href="/search?${u.toString()}">${stale === 1 ? '1 stale document' : `${stale} stale documents`}</a> (unchanged for over ${staleSpan})` : html`nothing unchanged for over ${staleSpan}`}` : ''}</p>`
  }
  app.get('/', searchPage)
  app.get('/search', searchPage)

  // Type-ahead for the quick-search box (public/app.js): JSON, same session and source permissions as the website.
  app.get('/search/suggest', c => {
    const p = c.get('p')
    const q = (c.req.query('q') ?? '').slice(0, 200)
    const sources = readable(p)
    const r = suggest(db, { q, sources, limit: 7 })
    const L = labels()
    const where = (project: string, source: string) => L.sole.has(source) ? L.project[project] ?? project : `${L.project[project] ?? project} / ${L.source[source] ?? source}`
    // Projects whose name has a word starting with the last word typed (two letters or more).
    const last = fold(q.trim().split(/\s+/).at(-1) ?? '')
    const visible = new Set(sources.map(id => config.source(id)?.project).filter(Boolean))
    const projects = [...last].length >= 2 && !/\s$/.test(q) ? config.sources.projects.filter(pr => visible.has(pr.id) && fold(pr.label).split(/[^\p{L}\p{N}]+/u).some(w => w.startsWith(last))).slice(0, 3) : []
    return c.json({
      q, page_query: r.page_query, corrections: r.corrections,
      documents: r.items.map(i => ({ id: i.id, url: `/documents/${i.id}`, title: i.title, where: where(i.project, i.source), path: i.path, media: i.media, snippet: i.snippet })),
      tags: r.tags.map(t => ({ ...t, url: `/search?tags=${encodeURIComponent(t.value)}` })),
      projects: projects.map(pr => ({ id: pr.id, label: pr.label, url: `/search?projects=${encodeURIComponent(pr.id)}` })),
      all_url: `/search?q=${encodeURIComponent(r.page_query)}`,
    })
  })

  app.get('/theme.css', c => { c.header('Cache-Control', 'private, max-age=0, must-revalidate'); return c.body(tokenCss(appearanceFor(c)), 200, { 'Content-Type': 'text/css; charset=utf-8' }) })

  function linkResolver(p: Principal, doc: any) {
    return {
      document: (path: string) => {
        const target = db.prepare('SELECT id FROM documents WHERE source=? AND path=?').get(doc.source, path) as any
        return target ? { href: `/documents/${target.id}` } : null
      },
      asset: (path: string) => db.prepare('SELECT 1 FROM assets WHERE source=? AND path=?').get(doc.source, path) ? { src: `/assets/${doc.source}/${path.split('/').map(encodeURIComponent).join('/')}` } : null,
    }
  }

  app.get('/documents/:id', c => {
    const p = c.get('p')
    const id = c.req.param('id')
    const doc = visibleDoc(p, id)
    if (!doc) {
      const tomb = db.prepare('SELECT * FROM tombstones WHERE id=?').get(id) as any
      if (tomb && sourceAccess(db, p, tomb.source) !== 'none') throw new HttpError(404, 'deleted', `This document was removed from its source (${tomb.path}) and observed missing at ${fmtTime(tomb.removed_at)}.`)
      throw new HttpError(404, 'not_found', 'Document not found')
    }
    const src = config.source(doc.source)!
    const text = Buffer.from(doc.original).toString('utf8')
    const parsed = parseSource(doc.path, text, src.metadata)
    const showSource = c.req.query('view') === 'source'
    const rendered = showSource ? '' : renderDocument(doc.path, text, linkResolver(p, doc))
    const L = labels()
    const st = sourceStatus(ctx, doc.source)
    const access = sourceAccess(db, p, doc.source)
    const editable = doc.editable === 'yes' && access === 'write'
    const genLink = src.html.source_links[doc.path]
    const genTarget = genLink ? db.prepare('SELECT id FROM documents WHERE source=? AND path=?').get(doc.source, genLink) as any : null
    const dates = JSON.parse(doc.dates), tags = JSON.parse(doc.tags), cats = JSON.parse(doc.categories), diags = JSON.parse(doc.diagnostics)
    const crumbs = doc.path.split('/')
    const body = html`<article class="doc">
      <p class="breadcrumbs"><a href="/search?projects=${doc.project}">${L.project[doc.project] ?? doc.project}</a> / ${L.sole.has(doc.source) ? '' : html`<a href="/search?sources=${doc.source}">${L.source[doc.source] ?? doc.source}</a> / `}${crumbs.map((seg: string, i: number) => i < crumbs.length - 1 ? html`<a href="/search?sources=${doc.source}&amp;path_prefix=${encodeURIComponent(crumbs.slice(0, i + 1).join('/'))}">${seg}</a> / ` : html`${seg}`)}</p>
      <h1>${doc.title}${doc.title_origin === 'filename' ? html` <span class="badge" title="The source has no title; showing the filename">filename</span>` : ''}</h1>
      <div class="doc-meta"><dl>
        <dt>Origin</dt><dd>${L.project[doc.project] ?? doc.project}${L.sole.has(doc.source) ? '' : html` / ${L.source[doc.source] ?? doc.source}`} (${src.kind === 'git' ? html`Git <code>${src.branch}</code>` : 'filesystem version'}) / <code>${doc.path}</code></dd>
        <dt>Observed</dt><dd>${src.kind === 'git' ? html`commit <code>${(doc.revision ?? '').slice(0, 12)}</code>, committed ${fmtTime(doc.commit_time)}` : html`file modified ${fmtTime(doc.mtime)}`} · sha256 <code>${doc.hash.slice(0, 12)}</code> · indexed ${fmtTime(doc.observed_at)} · <span class="badge ${st.status === 'fresh' ? 'ok' : st.status === 'unavailable' ? 'bad' : 'warn'}">${st.status}</span>${doc.unstable ? html` <span class="badge warn">changing while read; last stable version shown</span>` : ''}</dd>
        <dt>Freshness</dt><dd>${src.kind === 'folder' ? html`Changed ${timeAgo(lastChanged(doc))}${isStale(doc, cutoff()) ? html` ${staleBadge(staleSpan)} <span class="small muted">not changed in over ${staleSpan}</span>` : ''}` : html`Committed ${timeAgo(doc.commit_time)}`} · ${src.kind === 'folder' ? 'folder' : 'source'} last synced ${timeAgo(lastSynced([doc.source]))}</dd>
        ${dates.length ? html`<dt>Native dates</dt><dd>${dates.map((d: any) => html`${d.key}: ${d.raw}${d.iso ? '' : html` <span class="badge warn">unparsed</span>`} `)}</dd>` : ''}
        ${tags.length ? html`<dt>Tags</dt><dd>${tags.map((t: string) => html`<a class="tag" href="/search?tags=${encodeURIComponent(t)}">#${t}</a>`)}</dd>` : ''}
        ${cats.length ? html`<dt>Categories</dt><dd>${cats.map((t: string) => html`<a class="tag" href="/search?categories=${encodeURIComponent(t)}">${t}</a>`)}</dd>` : ''}
        ${diags.length ? html`<dt>Metadata notes</dt><dd>${diags.join('; ')}</dd>` : ''}
        <dt>Editing</dt><dd>${editable ? html`<a class="button" href="/documents/${doc.id}/edit">Edit source</a>` : doc.editable !== 'yes' ? doc.editable : 'You have read-only access to this source'}</dd>
        ${genTarget ? html`<dt>Source file</dt><dd><a href="/documents/${genTarget.id}">${genLink}</a></dd>` : ''}
      </dl></div>
      <p><a href="/documents/${doc.id}${showSource ? '' : '?view=source'}">${showSource ? 'Show rendered document' : 'Show source text'}</a></p>
      ${!showSource && parsed.headings.length > 2 ? html`<nav class="toc" aria-label="Contents"><details open><summary>Contents</summary><ul>${parsed.headings.filter(h => h.depth <= 3).map(h => html`<li><a href="#${h.id}">${h.text}</a></li>`)}</ul></details></nav>` : ''}
      ${showSource ? html`<pre><code>${text}</code></pre>` : html`<div class="rendered">${raw(rendered)}</div>`}
    </article>`
    return c.html(layout(c, doc.title, body))
  })

  app.get('/assets/:source/*', c => {
    const p = c.get('p')
    const source = c.req.param('source')
    if (projectIgnored(source) || sourceAccess(db, p, source) === 'none') throw new HttpError(404, 'not_found', 'Not found')
    // Decode the raw URL path exactly once; reject anything that is not already a normalized relative path.
    let path: string
    try { path = decodeURIComponent(new URL(c.req.url).pathname.slice(`/assets/${encodeURIComponent(source)}/`.length)) } catch { throw new HttpError(404, 'not_found', 'Not found') }
    if (!path || path.includes('\0') || path.startsWith('/') || posix.normalize(path) !== path || path.split('/').includes('..')) throw new HttpError(404, 'not_found', 'Not found')
    const a = db.prepare('SELECT mime, bytes FROM assets WHERE source=? AND path=?').get(source, path) as any
    if (!a) throw new HttpError(404, 'not_found', 'Not found')
    c.header('Cache-Control', 'private, no-store')
    c.header('Content-Disposition', 'inline')
    return c.body(Buffer.from(a.bytes), 200, { 'Content-Type': a.mime })
  })

  // --- editor -------------------------------------------------------------------------------------
  async function freshDoc(p: Principal, id: string) {
    let doc = visibleDoc(p, id)
    if (!doc) throw new HttpError(404, 'not_found', 'Document not found')
    const src = config.source(doc.source)!
    let refreshed = false
    if (src.kind === 'git') {
      try {
        const git = gitFor(ctx, src)
        const tip = await git.fetch()
        const e = await git.entryAt(tip, doc.path)
        if (!e || e.blob !== doc.blob) { await scanSource(ctx, doc.source); refreshed = true; doc = visibleDoc(p, id) }
      } catch { /* remote unavailable: editing proceeds from last observation; save will re-verify */ }
    }
    if (!doc) throw new HttpError(404, 'deleted', 'This document no longer exists in its source')
    return { doc, src, refreshed }
  }
  const editorForm = (c: Context<Env>, doc: any, src: any, content: string, opt: { message?: string; key?: string; preview?: any; notice?: any } = {}) => {
    const token = versionToken(doc, src)
    return html`<h1>Edit ${doc.title}</h1>
      <p class="small muted">${doc.path} in ${labels().source[doc.source]} · ${src.write.mode === 'branch' ? html`Saves push a <strong>review branch</strong> under <code>${src.write.branch_prefix}</code>; ${src.branch} is unchanged until merged.` : html`Saves commit and push to <code>${src.branch}</code>.`} Push effects: ${src.write.push_effects}</p>
      ${opt.notice ?? ''}
      <form class="editor" method="post" action="/documents/${doc.id}/edit">
        ${csrfField(c)}
        <input type="hidden" name="expected_version" value="${token}">
        <input type="hidden" name="idempotency_key" value="${opt.key ?? 'edit-' + randomUUID()}">
        <label for="content">Source text (${doc.media})</label> <span id="dirty-state" class="small muted" role="status"></span>
        <textarea id="content" class="source" name="content" spellcheck="false">
${content}</textarea>
        <label for="commit_message">Commit message</label><br>
        <input id="commit_message" name="commit_message" required maxlength="500" size="60" value="${opt.message ?? `Update ${doc.path.split('/').pop()}`}">
        <div class="editor-actions"><button name="action" value="preview" class="secondary" hx-post="/documents/${doc.id}/edit" hx-target="#preview" hx-select="#preview" hx-swap="outerHTML">Preview and diff</button><button name="action" value="save">Save to source</button><a href="/documents/${doc.id}">Cancel</a></div>
      </form>
      <section id="preview" aria-live="polite">${opt.preview ?? html`<p class="small muted">Preview shows a byte-faithful diff and a sanitized rendering. Nothing is saved until you choose Save.</p>`}</section>`
  }
  app.get('/documents/:id/edit', async c => {
    const p = c.get('p')
    const { doc, src, refreshed } = await freshDoc(p, c.req.param('id'))
    if (sourceAccess(db, p, doc.source) !== 'write') throw new HttpError(403, 'forbidden', 'You have read-only access to this source')
    if (doc.editable !== 'yes') throw new HttpError(422, 'read_only', doc.editable)
    let content = Buffer.from(doc.original).toString('utf8')
    let notice: any = refreshed ? html`<div class="notice warn">The source changed since it was last indexed; this editor opened the current version.</div>` : ''
    const from = c.req.query('from_operation')
    if (from) {
      const op = publicOperation(ctx, from, p)
      if (op?.submitted !== undefined && op.document_id === doc.id) { content = op.submitted; notice = html`<div class="notice warn">Your earlier submitted text is loaded against the current source version. Review the diff before saving again.</div>` }
    }
    return c.html(layout(c, `Edit ${doc.title}`, editorForm(c, doc, src, content, { notice })))
  })
  app.post('/documents/:id/edit', async c => {
    const p = c.get('p')
    const form = await c.req.parseBody()
    const content = String(form.content ?? '').replace(/\r?\n/g, m => m) // browsers submit CRLF; normalized below
    const doc = visibleDoc(p, c.req.param('id'))
    if (!doc) throw new HttpError(404, 'not_found', 'Document not found')
    const src = config.source(doc.source)!
    const original = Buffer.from(doc.original).toString('utf8')
    // HTML forms always submit CRLF; restore the document's own newline convention.
    const usesCrlf = /\r\n/.test(original)
    // A file mixing CRLF and LF cannot round-trip through a form without rewriting untouched lines.
    if (usesCrlf && /(^|[^\r])\n/.test(original)) throw new HttpError(422, 'mixed_line_endings', 'This file mixes CRLF and LF line endings, and the browser editor would rewrite them. Use the agent API, which saves bytes exactly.')
    const normalized = usesCrlf ? content.replace(/\r?\n/g, '\r\n') : content.replace(/\r\n/g, '\n')
    const body = { expected_version: String(form.expected_version ?? ''), content: normalized, commit_message: String(form.commit_message ?? ''), idempotency_key: String(form.idempotency_key ?? '') }
    if (form.action === 'preview') {
      const patch = createTwoFilesPatch(doc.path, doc.path, original, normalized, 'source', 'edited', { context: 3 })
      const changed = original !== normalized
      const preview = html`<section id="preview" aria-live="polite"><h2>Diff</h2>${changed ? diffView(patch) : html`<p>No changes. Saving would not create a commit.</p>`}<h2>Sanitized preview</h2><div class="rendered">${raw(renderPreview(doc.path, normalized))}</div></section>`
      if (c.req.header('HX-Request')) return c.html(preview)
      return c.html(layout(c, `Edit ${doc.title}`, editorForm(c, doc, src, normalized, { message: body.commit_message, key: body.idempotency_key, preview })))
    }
    try {
      const r: any = submitEdit(ctx, p, doc.id, body)
      if (r.unchanged) return c.html(layout(c, `Edit ${doc.title}`, editorForm(c, doc, src, normalized, { message: body.commit_message, notice: html`<div class="notice" role="status">No changes to save; no commit was created.</div>` })))
      opts.kick?.()
      if (c.req.header('HX-Request')) { c.header('HX-Redirect', `/operations/${r.operation.id}`); return c.body(null, 204) }
      return c.redirect(`/operations/${r.operation.id}`, 303)
    } catch (e: any) {
      if (e instanceof EditError && e.code === 'stale_version') {
        const notice = html`<div class="notice bad" role="alert">The document changed since you opened it. Your text is preserved below; compare it with the current version, then save again. <details><summary>Current source text</summary><pre>${e.detail.current}</pre></details></div>`
        const fresh = visibleDoc(p, doc.id)
        return c.html(layout(c, `Edit ${doc.title}`, editorForm(c, fresh, src, normalized, { message: body.commit_message, notice })), 409)
      }
      throw e
    }
  })

  // --- operations -------------------------------------------------------------------------------
  app.get('/operations/:id', async c => {
    const p = c.get('p')
    const op = publicOperation(ctx, c.req.param('id'), p)
    if (!op) throw new HttpError(404, 'not_found', 'Operation not found')
    // Auto-refresh only while a worker job for this operation is actually queued or running.
    const pending = !op.terminal && !!db.prepare("SELECT 1 FROM jobs WHERE dedupe=? AND state IN ('queued','running')").get(`edit:${op.id}`)
    if (pending) c.header('Refresh', '2')
    const row = operationRow(db, op.id)
    let conflictBlock: any = ''
    if (op.state === 'conflict' && op.submitted !== undefined) {
      let base = ''
      const doc = db.prepare('SELECT original, blob FROM documents WHERE id=?').get(op.document_id) as any
      try { const src = config.source(op.source); if (src && row.base_blob) base = (await gitFor(ctx, src).blob(row.base_blob)).toString('utf8') } catch { base = '' }
      const current = op.conflict?.current ?? (doc ? Buffer.from(doc.original).toString('utf8') : '')
      conflictBlock = html`<h2>Resolve the conflict</h2><p>Nothing was pushed. The source file is unchanged by this operation.</p>
        <h3>Changes made in the source since you opened it (base → current)</h3>${diffView(createTwoFilesPatch(op.path, op.path, base, current ?? '', 'base', 'current'))}
        <h3>Your changes (base → submitted)</h3>${diffView(createTwoFilesPatch(op.path, op.path, base, op.submitted, 'base', 'submitted'))}
        <p><a class="button" href="/documents/${op.document_id}/edit?from_operation=${op.id}">Reload the current version and reapply my text</a> <a class="button secondary" href="/operations/${op.id}/draft">Download my draft</a> <a href="/documents/${op.document_id}">Cancel</a></p>`
    }
    const canRetry = op.actor === p.identity && ['push_blocked', 'verification_pending', 'source_unavailable', 'recovery_required', 'published'].includes(op.state)
    const body = html`<h1>Save receipt</h1>
      <div class="notice ${op.state === 'indexed' || op.state === 'review_required' ? 'ok' : op.terminal || !pending ? 'bad' : 'warn'}" role="status"><strong>${op.label}</strong>${pending ? html` <span class="small muted">(this page refreshes)</span>` : ''}</div>
      <div class="doc-meta"><dl>
        <dt>Document</dt><dd><a href="/documents/${op.document_id}">${op.path}</a> in ${labels().source[op.source] ?? op.source}</dd>
        <dt>Target</dt><dd>${op.mode === 'branch' ? 'review branch' : 'branch'} <code>${op.target_ref}</code></dd>
        <dt>Actor</dt><dd>${op.actor}</dd>
        <dt>Submitted</dt><dd>${fmtTime(op.created_at)} · payload sha256 <code>${op.payload_hash.slice(0, 16)}</code></dd>
        ${op.candidate_commit ? html`<dt>Commit</dt><dd><code>${op.candidate_commit}</code> (parent <code>${(op.parent_commit ?? '').slice(0, 12)}</code>)</dd>` : ''}
        ${op.verified_commit ? html`<dt>Remote verification</dt><dd>Commit verified on remote; file bytes match your submission.</dd>` : ''}
        ${op.index ? html`<dt>Index</dt><dd>${op.index.pending ? 'Refresh pending' : html`Indexed at revision <code>${(op.index.revision ?? '').slice(0, 12)}</code>`}${op.index.subsequently_changed ? ' · the file has changed again since your save' : ''}</dd>` : ''}
        ${op.failure ? html`<dt>Detail</dt><dd>${op.failure}</dd>` : ''}
      </dl></div>
      ${canRetry ? html`<form method="post" action="/operations/${op.id}/retry">${csrfField(c)}<button>Reconcile and retry</button> <span class="small muted">Checks the remote first; never creates a duplicate commit.</span></form>` : ''}
      ${conflictBlock}
      <details><summary>Event history</summary><ol class="small">${op.events.map(e => html`<li>${fmtTime(e.at)} — ${PHASE_LABEL[e.phase] ?? e.phase}</li>`)}</ol></details>`
    return c.html(layout(c, 'Save receipt', body))
  })
  app.get('/operations/:id/draft', c => {
    const op = publicOperation(ctx, c.req.param('id'), c.get('p'))
    if (!op || op.submitted === undefined) throw new HttpError(404, 'not_found', 'Draft not available')
    c.header('Content-Disposition', `attachment; filename="${op.path.split('/').pop()!.replace(/[^\w.-]/g, '_')}"`)
    return c.body(op.submitted, 200, { 'Content-Type': 'text/plain; charset=utf-8' })
  })
  app.post('/operations/:id/retry', c => {
    retryOperation(ctx, c.req.param('id'), c.get('p'))
    opts.kick?.()
    return c.redirect(`/operations/${c.req.param('id')}`, 303)
  })

  // --- views --------------------------------------------------------------------------------------
  function viewFromForm(form: Record<string, any>): ViewDef {
    const list = (k: string) => String(form[k] ?? '').split(',').map(s => s.trim()).filter(Boolean)
    const filters: any = {}
    for (const k of ['projects', 'sources', 'tags', 'categories', 'formats', 'missing']) { const v = list(k); if (v.length) filters[k] = v }
    for (const k of ['path_prefix', 'date_field', 'date_from', 'date_to']) if (form[k]) filters[k] = String(form[k])
    const v: any = { id: String(form.id ?? ''), label: String(form.label ?? ''), query: String(form.query ?? ''), filters, group_by: String(form.group_by || 'none') }
    for (const k of ['sort', 'layout', 'results', 'date_field']) if (form[k] && k !== 'date_field') v[k] = String(form[k])
    if (form.view_date_field) v.date_field = String(form.view_date_field)
    return v
  }
  const viewForm = (c: Context<Env>, v: Partial<ViewDef>, action: string, isNew: boolean) => {
    const f: any = v.filters ?? {}
    const sel = (name: string, vals: readonly string[], cur?: string, blank = true) => html`<select name="${name}">${blank ? html`<option value="">(default)</option>` : ''}${vals.map(x => html`<option${x === cur ? raw(' selected') : ''}>${x}</option>`)}</select>`
    return html`<form method="post" action="${action}">${csrfField(c)}<input type="hidden" name="config_hash" value="${config.views.hash}">
      <div class="grid2">
        <label>ID (slug)<br><input name="id" value="${v.id ?? ''}" required pattern="[a-z0-9][a-z0-9-]{0,63}" ${isNew ? '' : raw('readonly')}></label>
        <label>Label<br><input name="label" value="${v.label ?? ''}" required></label>
        <label>Query<br><input name="query" value="${v.query ?? ''}" maxlength="1000"></label>
        <label>Projects (comma separated)<br><input name="projects" value="${(f.projects ?? []).join(', ')}"></label>
        <label>Sources<br><input name="sources" value="${(f.sources ?? []).join(', ')}"></label>
        <label>Tags<br><input name="tags" value="${(f.tags ?? []).join(', ')}"></label>
        <label>Categories<br><input name="categories" value="${(f.categories ?? []).join(', ')}"></label>
        <label>Formats<br><input name="formats" value="${(f.formats ?? []).join(', ')}" placeholder="markdown, html, text"></label>
        <label>Missing<br><input name="missing" value="${(f.missing ?? []).join(', ')}" placeholder="title, tags, categories, date"></label>
        <label>Path prefix<br><input name="path_prefix" value="${f.path_prefix ?? ''}"></label>
        <label>Sort<br>${sel('sort', SORTS, v.sort)}</label>
        <label>Layout<br>${sel('layout', LAYOUTS, v.layout)}</label>
        <label>Results<br>${sel('results', RESULTS, v.results)}</label>
        <label>Group by<br>${sel('group_by', GROUPS, v.group_by ?? 'none', false)}</label>
      </div><p><button>${isNew ? 'Create view' : 'Save view'}</button></p></form>`
  }
  app.get('/views', c => {
    const p = c.get('p')
    const can = canEditShared(p)
    const body = html`<h1>Saved views</h1><p class="muted">Views are saved queries in <code>config/views.yaml</code>. Membership is computed live from source-native facts; deleting a view never touches documents.</p>
      ${config.errors.length ? html`<div class="notice bad">${config.errors.map(e => e.message)}</div>` : ''}
      <ul class="results list">${config.views.views.map(v => {
        let n = '—'; try { n = String(search(db, { q: v.query, filters: v.filters, page: 1, page_size: 10, sources: readable(p) }).total) } catch { n = 'invalid query' }
        return html`<li><a class="result-title" href="/search?view=${v.id}">${v.label}</a> <span class="muted small">${n} documents</span><div class="origin">query <code>${v.query || '(all)'}</code> · group ${v.group_by}${can ? html` · <a href="/views/${v.id}/edit">edit</a>` : ''}</div></li>`
      })}</ul>
      ${config.views.views.length === 0 ? html`<p>No views yet.</p>` : ''}
      ${can ? html`<p><a class="button" href="/views/new">New view</a></p>` : ''}`
    return c.html(layout(c, 'Views', body))
  })
  app.get('/views/new', c => {
    if (!canEditShared(c.get('p'))) throw new HttpError(403, 'forbidden', 'Editors and admins maintain shared views')
    const q = c.req.query()
    const arr = (k: string) => (c.req.queries(k) ?? []).flatMap(x => x.split(',')).filter(Boolean)
    const v: Partial<ViewDef> = { query: q.q ?? '', filters: Object.fromEntries((['projects', 'sources', 'tags', 'categories', 'formats', 'missing'] as const).map(k => [k, arr(k)]).filter(([, v]) => (v as string[]).length)), sort: q.sort as any, results: q.results as any, group_by: (q.group_by as any) ?? 'none' }
    if (q.path_prefix) (v.filters as any).path_prefix = q.path_prefix
    return c.html(layout(c, 'New view', html`<h1>New view</h1>${viewForm(c, v, '/views', true)}`))
  })
  app.get('/views/:id/edit', c => {
    if (!canEditShared(c.get('p'))) throw new HttpError(403, 'forbidden', 'Editors and admins maintain shared views')
    const v = config.views.views.find(v => v.id === c.req.param('id'))
    if (!v) throw new HttpError(404, 'not_found', 'Unknown view')
    return c.html(layout(c, `Edit ${v.label}`, html`<h1>Edit view</h1>${viewForm(c, v, `/views/${v.id}`, false)}
      <form method="post" action="/views/${v.id}/delete">${csrfField(c)}<input type="hidden" name="config_hash" value="${config.views.hash}"><button class="danger">Delete view</button> <span class="small muted">Removes only this saved query.</span></form>`))
  })
  async function saveView(c: Context<Env>, hash: string, mutate: (doc: any) => void, back: string, proposed?: ViewDef) {
    if (!canEditShared(c.get('p'))) throw new HttpError(403, 'forbidden', 'Editors and admins maintain shared views')
    config.reload()
    try { await config.saveViews(hash, mutate) } catch (e) {
      if (e instanceof ConfigConflict && proposed) return c.html(layout(c, 'Conflict', html`<h1>Views changed elsewhere</h1><div class="notice bad" role="alert">config/views.yaml changed since you opened this form. Your proposed settings are kept below; submit again to apply them to the current file.</div>${viewForm(c, proposed, back, false)}`), 409)
      if (e instanceof ConfigError) throw new HttpError(422, 'config_invalid', e.issues.join('; '))
      throw e
    }
    return c.redirect('/views', 303)
  }
  app.post('/views', async c => {
    const form = await c.req.parseBody(); const v = viewFromForm(form)
    if (!SLUG.test(v.id)) throw new HttpError(400, 'malformed', 'View id must be a slug')
    return saveView(c, String(form.config_hash), doc => { doc.views ??= []; if (doc.views.some((x: any) => x.id === v.id)) throw new HttpError(409, 'duplicate', 'A view with that id exists'); doc.views.push(v) }, '/views', v)
  })
  app.post('/views/:id', async c => {
    const form = await c.req.parseBody(); const v = { ...viewFromForm(form), id: c.req.param('id') }
    return saveView(c, String(form.config_hash), doc => { const i = (doc.views ?? []).findIndex((x: any) => x.id === v.id); if (i < 0) throw new HttpError(404, 'not_found', 'Unknown view'); doc.views[i] = v }, `/views/${v.id}`, v)
  })
  app.post('/views/:id/delete', async c => {
    const form = await c.req.parseBody(); const id = c.req.param('id')
    return saveView(c, String(form.config_hash), doc => {
      doc.views = (doc.views ?? []).filter((x: any) => x.id !== id)
      if ((doc.navigation ?? []).some((n: any) => n.view === id)) throw new HttpError(409, 'in_use', 'Remove the navigation entry that links to this view first')
    }, '/views')
  })

  // --- appearance -----------------------------------------------------------------------------------
  app.get('/appearance', c => {
    const p = c.get('p')
    const a = appearanceFor(c)
    const can = canEditShared(p)
    const t = a.tokens
    const colorInputs = TOKEN_COLORS.map(k => html`<label>${k}<br><input type="color" id="tok-${k}" name="${k}" data-token="${k}" value="${String(t[k]).slice(0, 7)}"></label>`)
    const num = (k: string, min: number, max: number, step: number, unit: string) => html`<label for="tok-${k}">${k.replace('_', ' ')} <output for="tok-${k}">${t[k]}${unit}</output></label><br><input type="range" id="tok-${k}" name="${k}" data-token="${k}" data-unit="${unit}" min="${min}" max="${max}" step="${step}" value="${t[k]}">`
    const font = (k: string) => html`<label>${k.replace('_', ' ')}<br><select name="${k}">${FONT_IDS.map(f => html`<option${f === t[k] ? raw(' selected') : ''}>${f}</option>`)}</select></label>`
    const body = html`<h1>Appearance</h1>
      <section><h2>Your theme (this browser only)</h2>
        <form method="post" action="/preferences" class="search-form">${csrfField(c)}
          <label>Theme <select name="theme">${config.views.themes.map(id => html`<option value="${id}"${id === a.theme.id ? raw(' selected') : ''}>${opts.themes.get(id)?.label ?? id}</option>`)}</select></label>
          <label>Density <select name="density">${DENSITIES.map(d => html`<option${d === a.density ? raw(' selected') : ''}>${d}</option>`)}</select></label>
          <button>Apply</button></form>
        <p class="small muted">${a.theme.description} Personal choices are stored in a cookie and never change shared settings or documents.</p></section>
      <section><h2>Shared settings for ${a.theme.label}</h2>
        ${can ? html`<form method="post" action="/appearance">${csrfField(c)}<input type="hidden" name="theme" value="${a.theme.id}"><input type="hidden" name="config_hash" value="${config.views.hash}">
          <fieldset><legend>Colors</legend><div class="grid2">${colorInputs}</div></fieldset>
          <fieldset><legend>Typography and spacing</legend><div class="grid2">${font('font_body')}${font('font_heading')}${font('font_mono')}<div>${num('font_size', 12, 24, 1, 'px')}</div><div>${num('line_height', 1.2, 2.2, 0.05, '')}</div><div>${num('content_width', 40, 100, 1, 'rem')}</div><div>${num('spacing', 0.75, 1.5, 0.05, '')}</div><div>${num('radius', 0, 16, 1, 'px')}</div></div></fieldset>
          <fieldset><legend>Layout</legend><div class="grid2"><label>Default results<br><select name="results">${RESULTS.map(r => html`<option${r === a.results ? raw(' selected') : ''}>${r}</option>`)}</select></label><label>Default density<br><select name="density">${DENSITIES.map(d => html`<option${d === (config.views.appearance[a.theme.id]?.density ?? config.views.defaults.density) ? raw(' selected') : ''}>${d}</option>`)}</select></label></div></fieldset>
          <p><button>Save shared appearance</button> <span class="small muted">Changes preview live; saving writes <code>config/views.yaml</code>.</span></p></form>
          <form method="post" action="/appearance/reset">${csrfField(c)}<input type="hidden" name="theme" value="${a.theme.id}"><input type="hidden" name="config_hash" value="${config.views.hash}"><button class="secondary">Reset ${a.theme.label} to its bundled values</button></form>`
        : html`<p>Only editors and admins change shared appearance.</p>`}
        <p class="small muted">Full shells and result templates are trusted repository code: see <code>src/ui/templates.ts</code> (RESULT_TEMPLATES) and <code>themes/&lt;id&gt;/theme.yaml</code>.</p></section>`
    return c.html(layout(c, 'Appearance', body))
  })
  app.post('/preferences', async c => {
    const form = await c.req.parseBody()
    const secure = new URL(c.req.url).protocol === 'https:'
    if (config.views.themes.includes(String(form.theme))) setCookie(c, 'hm_theme', String(form.theme), { path: '/', httpOnly: true, sameSite: 'Lax', secure, maxAge: 31536000 })
    if ((DENSITIES as readonly string[]).includes(String(form.density))) setCookie(c, 'hm_density', String(form.density), { path: '/', httpOnly: true, sameSite: 'Lax', secure, maxAge: 31536000 })
    return c.redirect(c.req.header('Referer')?.startsWith(new URL(c.req.url).origin) ? c.req.header('Referer')! : '/appearance', 303)
  })
  async function saveAppearance(p: Principal, hash: string, theme: string, change: Record<string, any> | null) {
    if (!canEditShared(p)) throw new HttpError(403, 'forbidden', 'Editors and admins change shared appearance')
    if (!config.views.themes.includes(theme)) throw new HttpError(400, 'malformed', 'Unknown theme')
    config.reload()
    return config.saveViews(hash, doc => {
      doc.appearance ??= {}
      if (change === null) delete doc.appearance[theme]
      else {
        const { reset = [], ...rest } = change
        const tokens = { ...(doc.appearance[theme]?.tokens ?? {}), ...(rest.tokens ?? {}) }
        for (const k of reset) delete tokens[k] // set back to the bundled value
        doc.appearance[theme] = { ...(doc.appearance[theme] ?? {}), ...rest, tokens }
      }
    })
  }
  function appearanceChange(form: Record<string, any>, theme: string) {
    const base = opts.themes.get(theme)!.tokens
    const tokens: Record<string, any> = {}, reset: string[] = []
    for (const k of TOKEN_COLORS) if (form[k] !== undefined) { if (String(form[k]).toLowerCase() !== String(base[k]).toLowerCase()) tokens[k] = String(form[k]); else reset.push(k) }
    for (const k of ['font_body', 'font_heading', 'font_mono']) if (form[k] !== undefined) { if (form[k] !== base[k]) tokens[k] = String(form[k]); else reset.push(k) }
    for (const k of ['font_size', 'line_height', 'content_width', 'spacing', 'radius']) if (form[k] !== undefined && form[k] !== '') { if (Number(form[k]) !== base[k]) tokens[k] = Number(form[k]); else reset.push(k) }
    const out: any = { tokens, reset }
    if (form.results) out.results = String(form.results)
    if (form.density) out.density = String(form.density)
    if (form.layout) out.layout = String(form.layout)
    return out
  }
  app.post('/appearance', async c => {
    const form = await c.req.parseBody()
    try { await saveAppearance(c.get('p'), String(form.config_hash), String(form.theme), appearanceChange(form, String(form.theme))) }
    catch (e) { if (e instanceof ConfigConflict) return c.html(layout(c, 'Conflict', html`<div class="notice bad" role="alert">Shared settings changed elsewhere. Reload <a href="/appearance">Appearance</a> and apply your change again.</div>`), 409); if (e instanceof ConfigError) throw new HttpError(422, 'config_invalid', e.issues.join('; ')); throw e }
    return c.redirect('/appearance', 303)
  })
  app.post('/appearance/reset', async c => {
    const form = await c.req.parseBody()
    await saveAppearance(c.get('p'), String(form.config_hash), String(form.theme), null)
    return c.redirect('/appearance', 303)
  })

  // --- sources --------------------------------------------------------------------------------------
  function discoveryCandidates() {
    const d = config.sources.discovery
    if (!d.enabled) return null
    const registered = new Set(config.sources.sources.flatMap(s => [s.root, s.remote].filter(Boolean)))
    return d.roots.flatMap(r => discoverCandidates(r, d.max_depth)).map(c => ({ ...c, registered: registered.has(c.path) }))
  }
  app.get('/sources', c => {
    const p = c.get('p')
    const admin = canManage(p)
    const ids = readable(p)
    const L = labels()
    const rows = ids.map(id => {
      const src = config.source(id)!
      const st = sourceStatus(ctx, id)
      const run = db.prepare('SELECT * FROM scan_runs WHERE source=? ORDER BY id DESC LIMIT 1').get(id) as any
      const docs = Number((db.prepare('SELECT count(*) n FROM documents WHERE source=?').get(id) as any).n)
      return { src, st, run, docs, stale: staleCount([id]) }
    })
    const mirror = mirrorSynced()
    const disc = admin ? discoveryCandidates() : null
    const ignored = admin ? ignoredProjects(db) : []
    const body = html`<h1>Sources</h1>
      ${admin && config.errors.length ? html`<div class="notice bad" role="alert"><strong>Configuration errors (last valid configuration remains active):</strong><ul>${config.errors.map(e => html`<li>${e.message}</li>`)}</ul></div>` : ''}
      ${rows.length === 0 ? html`<p class="notice">No sources are visible to you.</p>` : ''}
      ${mirror !== undefined ? html`<p class="small">Copy of the projects share last updated ${timeAgo(mirror)}. Each folder below is read from that copy.</p>` : ''}
      ${STALE_DAYS ? html`<p class="small muted">Documents not changed in over ${staleSpan} are marked <span class="badge stale">stale</span> (<code>HERMENEUT_STALE_DAYS</code>).</p>` : ''}
      <div class="table-wrap"><table><thead><tr><th>Source</th><th>Observation</th><th>Status</th><th>Revision</th><th>Last synced</th><th>Documents</th><th>Last scan</th><th>Editing</th>${admin ? html`<th>Actions</th>` : ''}</tr></thead><tbody>
      ${rows.map(({ src, st, run, docs, stale }) => html`<tr>
        <td><a href="/search?sources=${src.id}">${src.label}</a><br><span class="small muted">${L.project[src.project]} · ${src.id}</span></td>
        <td>${src.kind === 'git' ? html`Git branch <code>${src.branch}</code>${src.subdir ? html` / ${src.subdir}` : ''} (committed remote versions)` : 'Filesystem version (includes uncommitted files)'}</td>
        <td><span class="badge ${st.status === 'fresh' ? 'ok' : ['unavailable', 'never_scanned'].includes(st.status) ? 'bad' : 'warn'}">${st.status.replace('_', ' ')}</span>${st.state?.last_error ? html`<br><span class="small muted">${admin ? st.state.last_error : 'Last scan had problems'}</span>` : ''}</td>
        <td><code>${(st.state?.revision ?? '—').slice(0, 12)}</code></td>
        <td class="small">${timeAgo(st.state?.last_success)}${st.state?.last_attempt && st.state.last_attempt !== st.state.last_success && (!st.state.last_success || st.state.last_attempt > st.state.last_success) && st.status !== 'scanning' ? html`<br><span class="muted">last tried ${timeAgo(st.state.last_attempt)}</span>` : ''}</td>
        <td>${docs}${stale ? html`<br><a class="small stale-count" href="/search?sources=${src.id}&amp;freshness=stale&amp;sort=changed_asc">${stale} stale</a>` : ''}</td>
        <td class="small">${run ? html`${run.status}: ${run.indexed} parsed, ${run.unchanged} unchanged, ${run.excluded} excluded, ${run.errors} errors, ${run.deleted} removed${run.error_classes && run.error_classes !== '{}' ? html`<br>${Object.entries(JSON.parse(run.error_classes)).map(([k, v]) => `${k}: ${v}`).join(', ')}` : ''}` : 'never'}</td>
        <td class="small">${src.kind === 'folder' ? 'Read-only (folder editing not enabled)' : src.write.enabled ? html`${src.write.mode}${sourceAccess(db, p, src.id) === 'write' ? '' : ' (you: read only)'}<br>${admin ? src.write.push_effects : ''}` : 'Disabled'}</td>
        ${admin ? html`<td class="actions"><form method="post" action="/sources/${src.id}/scan">${csrfField(c)}<button class="secondary">Scan now</button></form><form method="post" action="/projects/${src.project}/ignore">${csrfField(c)}<button class="secondary" title="Hide ${L.project[src.project]} from search and stop scanning it">Ignore project</button></form></td>` : ''}
      </tr>`)}</tbody></table></div>
      ${admin ? html`<h2 id="ignored">Ignored projects</h2>${ignored.length === 0 ? html`<p class="small muted">None. Right-click a project in the sidebar (or use its ⋯ button) and choose “Ignore this project” to hide it here instead of in search.</p>` : html`<p class="small muted">Hidden from search and navigation, and not rescanned. Stored in Hermeneut's database; the project folders are untouched. A project can also opt out on its own with <code>${STOP_FILE}</code>.</p>
        <div class="table-wrap"><table><thead><tr><th>Project</th><th>Ignored</th><th>By</th><th>Actions</th></tr></thead><tbody>${ignored.map(i => html`<tr><td>${L.project[i.project] ?? i.project}${L.project[i.project] ? '' : html` <span class="badge">no longer configured</span>`}<br><span class="small muted">${i.project}</span></td><td class="small">${fmtTime(i.ignored_at)}</td><td class="small">${i.ignored_by}</td><td><form method="post" action="/projects/${i.project}/restore">${csrfField(c)}<button class="secondary">Restore</button></form></td></tr>`)}</tbody></table></div>`}
        <h2>Rebuild</h2><form method="post" action="/rebuild">${csrfField(c)}<button class="secondary">Rebuild derived index</button> <span class="small muted">Re-reads every enabled source; settings, grants, tokens and receipts are kept. No source writes.</span></form>
        <h2>Discovery preview</h2>${disc === null ? html`<p class="muted">Discovery is disabled in config/sources.yaml.</p>` : html`<p class="small muted">Candidate directories under the configured roots. Nothing here is indexed or enrolled; adopt a candidate by adding it to config/sources.yaml.</p><ul>${disc.map(d => html`<li><code>${d.path}</code>${d.git ? html` <span class="badge">git</span>` : ''}${d.registered ? html` <span class="badge ok">registered</span>` : ''}${d.excluded ? html` <span class="badge warn">opted out (${STOP_FILE})</span>` : d.conf ? html` <span class="badge">${CONF_FILE}</span>` : ''}</li>`)}</ul>`}` : ''}`
    return c.html(layout(c, 'Sources', body))
  })
  app.post('/sources/:id/scan', c => {
    if (!canManage(c.get('p'))) throw new HttpError(403, 'forbidden', 'Admins start scans')
    const id = c.req.param('id')
    if (!config.source(id)) throw new HttpError(404, 'not_found', 'Unknown source')
    enqueue(db, 'scan', { source: id }, `scan:${id}`); opts.kick?.()
    return c.redirect('/sources', 303)
  })
  // --- ignored projects (admin) ------------------------------------------------------------------
  const ignoreTarget = (c: Context<Env>) => {
    const p = c.get('p')
    if (!canManage(p)) throw new HttpError(403, 'forbidden', 'Admins choose which projects are ignored')
    const id = c.req.param('id') ?? ''
    if (!SLUG.test(id)) throw new HttpError(404, 'not_found', 'Unknown project')
    return { p, id }
  }
  const setIgnored = (p: Principal, id: string, ignore: boolean) => {
    if (ignore) {
      if (!config.sources.projects.some(x => x.id === id)) throw new HttpError(404, 'not_found', 'Unknown project')
      return ignoreProject(db, p.identity, id)
    }
    const changed = restoreProject(db, p.identity, id)
    if (changed) { for (const s of config.sources.sources) if (s.project === id && s.enabled) enqueue(db, 'scan', { source: s.id }, `scan:${s.id}`); opts.kick?.() }
    return changed
  }
  // Return to where the admin was, unless that page belonged to the project that just disappeared.
  const backTo = (c: Context<Env>, fallback: string) => {
    const ref = c.req.header('Referer'); const origin = new URL(c.req.url).origin
    if (!ref?.startsWith(origin + '/')) return fallback
    const u = new URL(ref)
    return u.pathname.startsWith('/documents/') || u.pathname.startsWith('/assets/') ? fallback : u.pathname + u.search
  }
  const flashCookie = (c: Context<Env>, v: string) => setCookie(c, 'hm_flash', v, { path: '/', httpOnly: true, sameSite: 'Lax', secure: new URL(c.req.url).protocol === 'https:', maxAge: 120 })
  app.post('/projects/:id/ignore', c => {
    const { p, id } = ignoreTarget(c)
    setIgnored(p, id, true); flashCookie(c, `ignored:${id}`)
    return c.redirect(backTo(c, '/search'), 303)
  })
  app.post('/projects/:id/restore', c => {
    const { p, id } = ignoreTarget(c)
    setIgnored(p, id, false); flashCookie(c, `restored:${id}`)
    return c.redirect(backTo(c, '/sources#ignored'), 303)
  })

  app.post('/rebuild', c => {
    if (!canManage(c.get('p'))) throw new HttpError(403, 'forbidden', 'Admins start rebuilds')
    enqueue(db, 'rebuild', {}, 'rebuild'); opts.kick?.()
    return c.redirect('/sources', 303)
  })

  app.get('/health/detail', c => {
    const p = c.get('p')
    const w = opts.workerStatus?.() ?? { heartbeat: null, queue_age_ms: 0 }
    return c.json({ build_sha: opts.buildSha, worker_heartbeat: w.heartbeat, queue_age_ms: w.queue_age_ms, config_generation: config.generation, config_errors: canManage(p) ? config.errors : config.errors.length, coverage: coverageFor(p) })
  })

  // --- agent API (/api/v1) -------------------------------------------------------------------------
  const api = new Hono<Env>()
  api.get('/openapi.json', c => c.body(readFileSync(join(ROOT, 'public', 'openapi.json')), 200, { 'Content-Type': 'application/json' }))
  api.get('/sources', c => {
    const p = c.get('p')
    const pg = Math.max(1, Number(c.req.query('page') ?? 1) | 0), size = Math.min(100, Math.max(10, Number(c.req.query('page_size') ?? 25) | 0))
    const all = readable(p).map(id => {
      const s = config.source(id)!; const st = sourceStatus(ctx, id)
      const run = db.prepare('SELECT discovered, indexed, unchanged, excluded, errors, deleted, error_classes, status, finished_at FROM scan_runs WHERE source=? ORDER BY id DESC LIMIT 1').get(id) as any
      return { id, label: s.label, project: s.project, kind: s.kind, observation: s.kind === 'git' ? { mode: 'git-remote-branch', branch: s.branch, subdir: s.subdir || null } : { mode: 'filesystem' },
        status: st.status, revision: st.state?.revision ?? null, last_attempt: st.state?.last_attempt ?? null, last_success: st.state?.last_success ?? null,
        documents: Number((db.prepare('SELECT count(*) n FROM documents WHERE source=?').get(id) as any).n), stale_documents: staleCount([id]), last_scan: run ? { ...run, error_classes: JSON.parse(run.error_classes ?? '{}') } : null,
        capability: { read: true, write: sourceAccess(db, p, id) === 'write' && s.write.enabled && s.kind === 'git', write_mode: s.kind === 'git' && s.write.enabled ? s.write.mode : 'disabled' } }
    })
    const configured = config.sources.sources.filter(s => s.enabled).length
    return json(c, { items: all.slice((pg - 1) * size, pg * size), total: all.length, page: pg, page_size: size, has_more: pg * size < all.length, inaccessible_sources: configured - all.length })
  })
  api.get('/search', c => {
    const p = c.get('p')
    const { req, group } = searchRequest(c, p)
    const r = search(db, req)
    return json(c, { ...r, group_by: group, facets: facets(db, req), coverage: coverageFor(p) })
  })
  api.get('/documents/:id', c => {
    const p = c.get('p')
    const doc = visibleDoc(p, c.req.param('id'))
    if (!doc) throw new HttpError(404, 'not_found', 'Document not found')
    const src = config.source(doc.source)!
    const text = Buffer.from(doc.original).toString('utf8')
    const st = sourceStatus(ctx, doc.source)
    return json(c, {
      id: doc.id, project: doc.project, source: doc.source, path: doc.path, media_type: doc.media === 'markdown' ? 'text/markdown' : doc.media === 'text' ? 'text/plain' : 'text/html',
      content: text, newline: /\r\n/.test(text) ? 'crlf' : 'lf', final_newline: /\n$/.test(text),
      title: doc.title, title_origin: doc.title_origin,
      native: { tags: JSON.parse(doc.tags), categories: JSON.parse(doc.categories), dates: JSON.parse(doc.dates), fields: JSON.parse(doc.native), diagnostics: JSON.parse(doc.diagnostics), extraction: { frontmatter: src.metadata.markdown_frontmatter, title_key: src.metadata.title_key, tags_key: src.metadata.tags_key, categories_key: src.metadata.categories_key, date_keys: src.metadata.date_keys, html_meta: src.metadata.html_meta, html_meta_delimiter: src.metadata.html_meta_delimiter ?? null, text_headers: src.metadata.text_headers } },
      provenance: { observation: src.kind === 'git' ? 'git-remote-branch' : 'filesystem', revision: doc.revision, blob: doc.blob, sha256: doc.hash, commit_time: doc.commit_time, file_mtime: doc.mtime, observed_at: doc.observed_at, source_status: st.status, source_last_success: st.state?.last_success ?? null, unstable: !!doc.unstable },
      freshness: { last_changed: lastChanged(doc), stale: isStale(doc, cutoff()), stale_after_days: STALE_DAYS || null },
      version: versionToken(doc, src),
      capability: { editable: doc.editable === 'yes' && sourceAccess(db, p, doc.source) === 'write', reason: doc.editable === 'yes' ? (sourceAccess(db, p, doc.source) === 'write' ? null : 'read-only access') : doc.editable },
      ...(c.req.query('rendered') === 'true' ? { rendered_html: renderDocument(doc.path, text, linkResolver(p, doc)) } : {}),
    })
  })
  api.post('/documents/:id/edits', async c => {
    const p = c.get('p')
    let body: any
    try { body = await c.req.json() } catch { throw new HttpError(400, 'malformed', 'Body must be JSON') }
    const r: any = submitEdit(ctx, p, c.req.param('id'), body ?? {})
    if (r.unchanged) return json(c, { unchanged: true })
    opts.kick?.()
    c.header('Location', `/api/v1/operations/${r.operation.id}`)
    return json(c, { operation: r.operation, operation_url: `/api/v1/operations/${r.operation.id}`, replay: !!r.replay }, 202)
  })
  api.get('/operations/:id', c => {
    const op = publicOperation(ctx, c.req.param('id'), c.get('p'))
    if (!op) throw new HttpError(404, 'not_found', 'Operation not found')
    return json(c, { operation: op })
  })
  api.post('/operations/:id/retry', c => {
    const j = retryOperation(ctx, c.req.param('id'), c.get('p')); opts.kick?.()
    return json(c, { job_id: j.id, operation_url: `/api/v1/operations/${c.req.param('id')}` }, 202)
  })
  api.post('/sources/:id/scans', c => {
    if (!canManage(c.get('p'))) throw new HttpError(403, 'forbidden', 'Admin required')
    if (!config.source(c.req.param('id')) || sourceAccess(db, c.get('p'), c.req.param('id')) === 'none') throw new HttpError(404, 'not_found', 'Unknown source')
    const j = enqueue(db, 'scan', { source: c.req.param('id') }, `scan:${c.req.param('id')}`); opts.kick?.()
    return json(c, { job_id: j.id, deduplicated: j.deduplicated }, 202)
  })
  api.get('/projects/ignored', c => {
    if (!canManage(c.get('p'))) throw new HttpError(403, 'forbidden', 'Admin required')
    const items = ignoredProjects(db).map(i => ({ ...i, label: labels().project[i.project] ?? null }))
    return json(c, { items, total: items.length, page: 1, page_size: items.length, has_more: false })
  })
  api.put('/projects/:id/ignore', c => { const { p, id } = ignoreTarget(c); return json(c, { project: id, ignored: true, changed: setIgnored(p, id, true) }) })
  api.delete('/projects/:id/ignore', c => { const { p, id } = ignoreTarget(c); return json(c, { project: id, ignored: false, changed: setIgnored(p, id, false) }) })
  api.post('/rebuilds', c => {
    if (!canManage(c.get('p'))) throw new HttpError(403, 'forbidden', 'Admin required')
    const j = enqueue(db, 'rebuild', {}, 'rebuild'); opts.kick?.()
    return json(c, { job_id: j.id, deduplicated: j.deduplicated }, 202)
  })
  api.get('/jobs/:id', c => {
    if (!canManage(c.get('p'))) throw new HttpError(403, 'forbidden', 'Admin required')
    const j = db.prepare('SELECT id, kind, state, attempt, due_at, receipt FROM jobs WHERE id=?').get(Number(c.req.param('id'))) as any
    if (!j) throw new HttpError(404, 'not_found', 'Unknown job')
    return json(c, { job: { ...j, receipt: j.receipt ? JSON.parse(j.receipt) : null } })
  })
  api.get('/views', c => json(c, { items: config.views.views, total: config.views.views.length, page: 1, page_size: config.views.views.length, has_more: false, config_hash: config.views.hash, navigation: config.views.navigation }))
  const apiViewMutation = async (c: Context<Env>, mutate: (doc: any, body: any) => void) => {
    if (!canEditShared(c.get('p'))) throw new HttpError(403, 'forbidden', 'Editor or admin required')
    let body: any = {}
    if (c.req.method !== 'DELETE') { try { body = await c.req.json() } catch { throw new HttpError(400, 'malformed', 'Body must be JSON') } }
    const hash = body.config_hash ?? c.req.query('config_hash')
    if (typeof hash !== 'string') throw new HttpError(400, 'malformed', 'config_hash is required')
    config.reload()
    const newHash = await config.saveViews(hash, doc => mutate(doc, body))
    return json(c, { config_hash: newHash, items: config.views.views })
  }
  api.post('/views', c => apiViewMutation(c, (doc, b) => { const v = b.view; if (!v || typeof v !== 'object') throw new HttpError(400, 'malformed', 'view object required'); doc.views ??= []; if (doc.views.some((x: any) => x.id === v.id)) throw new HttpError(409, 'duplicate', 'View id exists'); doc.views.push(v) }))
  api.put('/views/:id', c => apiViewMutation(c, (doc, b) => { const i = (doc.views ?? []).findIndex((x: any) => x.id === c.req.param('id')); if (i < 0) throw new HttpError(404, 'not_found', 'Unknown view'); doc.views[i] = { ...b.view, id: c.req.param('id') } }))
  api.delete('/views/:id', c => apiViewMutation(c, doc => { const before = (doc.views ?? []).length; doc.views = (doc.views ?? []).filter((x: any) => x.id !== c.req.param('id')); if (doc.views.length === before) throw new HttpError(404, 'not_found', 'Unknown view') }))
  api.get('/appearance', c => json(c, { themes: config.views.themes.map(id => ({ ...opts.themes.get(id), shared_override: config.views.appearance[id] ?? null })), default_theme: config.views.default_theme, config_hash: config.views.hash }))
  api.put('/appearance', async c => {
    let b: any; try { b = await c.req.json() } catch { throw new HttpError(400, 'malformed', 'Body must be JSON') }
    const h = await saveAppearance(c.get('p'), String(b.config_hash), String(b.theme), b.reset ? null : { tokens: b.tokens ?? {}, ...(b.layout ? { layout: b.layout } : {}), ...(b.results ? { results: b.results } : {}), ...(b.density ? { density: b.density } : {}) })
    return json(c, { config_hash: h, appearance: config.views.appearance })
  })
  app.route('/api/v1', api)
  app.notFound(c => { throw new HttpError(404, 'not_found', 'Not found') })
  return app
}
