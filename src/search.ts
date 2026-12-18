// Search grammar (INTERFACE.md "Search contract") compiled to a safe FTS5 expression; filters are
// structured SQL with bound parameters. Raw user text never reaches SQL or FTS syntax.
import type { DB } from './db.ts'
import type { Filters } from './config.ts'
import { lastChanged, isStale } from './freshness.ts'

export class QuerySyntaxError extends Error { position: number; constructor(msg: string, position: number) { super(msg); this.position = position } }
export interface Term { text: string; phrase: boolean; prefix: boolean; negated: boolean
  /** Set by type-ahead and typo correction: match any of these index terms instead of `text`. */
  any?: string[]
  /** Set by type-ahead for a one-letter word: match titles, headings and paths only. */
  names?: boolean }
export type Parsed = Term[][] // OR of conjunctions

export function parseQuery(q: string): Parsed {
  const groups: Term[][] = [[]]
  let i = 0
  while (i < q.length) {
    const ch = q[i]
    if (/\s/.test(ch)) { i++; continue }
    if (ch === '(' || ch === ')') throw new QuerySyntaxError('Parentheses are not supported; use OR between groups of terms', i)
    let negated = false
    if (ch === '-') { negated = true; i++; if (i >= q.length || /\s/.test(q[i])) throw new QuerySyntaxError('A minus sign must be followed by a term', i) }
    if (q[i] === '"') {
      const start = i; i++
      let text = ''
      while (i < q.length && q[i] !== '"') { if (q[i] === '\\' && i + 1 < q.length) { text += q[i + 1]; i += 2 } else text += q[i++] }
      if (i >= q.length) throw new QuerySyntaxError('Unclosed quotation mark', start)
      i++
      if (!/[\p{L}\p{N}]/u.test(text)) throw new QuerySyntaxError('Empty phrase', start)
      groups.at(-1)!.push({ text, phrase: true, prefix: false, negated })
      continue
    }
    const start = i
    let word = ''
    while (i < q.length && !/\s/.test(q[i]) && q[i] !== '"') {
      if (q[i] === '(' || q[i] === ')') throw new QuerySyntaxError('Parentheses are not supported; use OR between groups of terms', i)
      word += q[i++]
    }
    if (word === 'OR' && !negated) {
      if (!groups.at(-1)!.length) throw new QuerySyntaxError('OR needs terms on both sides', start)
      groups.push([]); continue
    }
    let prefix = false
    if (word.endsWith('*')) {
      prefix = true; word = word.slice(0, -1)
      if ([...word.replace(/[^\p{L}\p{N}]/gu, '')].length < 2) throw new QuerySyntaxError('Prefix search needs at least two characters before *', start)
    }
    if (word.includes('*')) throw new QuerySyntaxError('* is only allowed at the end of a word', start)
    if (!/[\p{L}\p{N}]/u.test(word)) throw new QuerySyntaxError(`"${word}" has no searchable letters or digits`, start)
    groups.at(-1)!.push({ text: word, phrase: false, prefix, negated })
  }
  if (groups.length > 1 && !groups.at(-1)!.length) throw new QuerySyntaxError('OR needs terms on both sides', q.length)
  for (const g of groups) if (g.length && !g.some(t => !t.negated)) throw new QuerySyntaxError('Each group needs at least one term that is not excluded', 0)
  return groups.filter(g => g.length)
}

const quote = (s: string) => '"' + s.replace(/"/g, '""') + '"'
const termFts = (t: Term) => {
  const e = t.any?.length ? '(' + t.any.map(quote).join(' OR ') + ')' : quote(t.text) + (t.prefix ? '*' : '')
  return t.names ? `{title headings path} : ${e}` : e
}
export function toFts(p: Parsed): string {
  return p.map(g => {
    const pos = g.filter(t => !t.negated).map(termFts)
    const neg = g.filter(t => t.negated).map(termFts)
    let e = '(' + pos.join(' AND ') + ')'
    for (const n of neg) e = `(${e} NOT ${n})`
    return e
  }).join(' OR ')
}

export interface SearchRequest { q: string; filters: Filters; sort?: string; date_field?: string; page: number; page_size: number; sources: string[]; stale_before?: string | null }
export interface SearchItem { id: string; title: string; title_origin: string; project: string; source: string; path: string; media: string; tags: string[]; categories: string[]; dates: any[]; snippet: string; revision: string | null; hash: string; observed_at: string; mtime: string | null; commit_time: string | null; editable: boolean; unstable: boolean; last_changed: string | null; stale: boolean }

export const escapeHtml = (s: string) => s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!))
const likeEscape = (s: string) => s.replace(/[\\%_]/g, c => '\\' + c)

function whereClause(req: SearchRequest, args: any[]) {
  const w: string[] = ['d.source IN (SELECT value FROM json_each(?))']
  args.push(JSON.stringify(req.sources))
  const f = req.filters
  const inList = (col: string, vals?: string[]) => { if (vals?.length) { w.push(`${col} IN (SELECT value FROM json_each(?))`); args.push(JSON.stringify(vals)) } }
  inList('d.project', f.projects); inList('d.source', f.sources); inList('d.media', f.formats)
  for (const [kind, vals] of [['tag', f.tags], ['category', f.categories]] as const) if (vals?.length) {
    w.push(`EXISTS (SELECT 1 FROM doc_facets x WHERE x.document=d.id AND x.kind=? AND x.folded IN (SELECT value FROM json_each(?)))`)
    args.push(kind, JSON.stringify(vals.map(v => v.toLowerCase())))
  }
  for (const m of f.missing ?? []) {
    if (m === 'title') w.push("d.title_origin='filename'")
    if (m === 'tags') w.push("d.tags='[]'")
    if (m === 'categories') w.push("d.categories='[]'")
    if (m === 'date') w.push("NOT EXISTS (SELECT 1 FROM doc_facets x WHERE x.document=d.id AND x.kind LIKE 'date:%')")
  }
  // Stale: a known last change before the cutoff. Fresh: everything else, including documents with no known change time.
  if (f.freshness === 'stale') { if (req.stale_before) { w.push('d.mtime IS NOT NULL AND d.mtime < ?'); args.push(req.stale_before) } else w.push('0') }
  if (f.freshness === 'fresh' && req.stale_before) { w.push('(d.mtime IS NULL OR d.mtime >= ?)'); args.push(req.stale_before) }
  if (f.path_prefix) { w.push("(d.path = ? OR d.path LIKE ? ESCAPE '\\')"); args.push(f.path_prefix, likeEscape(f.path_prefix) + '/%') }
  if (f.date_field && (f.date_from || f.date_to)) {
    w.push(`EXISTS (SELECT 1 FROM doc_facets x WHERE x.document=d.id AND x.kind=? AND x.value >= ? AND x.value <= ?)`)
    args.push('date:' + f.date_field, f.date_from ?? '0000-00-00', f.date_to ?? '9999-99-99')
  }
  return w.join(' AND ')
}

export function search(db: DB, req: SearchRequest, override?: Parsed) {
  const parsed = override ?? parseQuery(req.q)
  const page = req.page, size = req.page_size
  const args: any[] = []
  let from = 'FROM documents d'
  if (parsed.length) { from = 'FROM fts JOIN documents d ON d.rowid = fts.rowid'; }
  const where = (parsed.length ? 'fts MATCH ? AND ' : '') + whereClause(req, args)
  if (parsed.length) args.unshift(toFts(parsed))
  const total = Number((db.prepare(`SELECT count(*) n ${from} WHERE ${where}`).get(...args) as any).n)
  let sort = req.sort ?? 'relevance'
  if (sort === 'relevance' && !parsed.length) sort = 'title'
  const qlower = req.q.trim().replace(/^"|"$/g, '').toLowerCase()
  let order: string, orderArgs: any[] = [], join = ''
  switch (sort) {
    case 'relevance': order = `(lower(d.title) = ?) DESC, (lower(d.path) = ? OR lower(d.path) LIKE ? ESCAPE '\\') DESC, bm25(fts, 10.0, 5.0, 4.0, 1.0), d.id`; orderArgs = [qlower, qlower, '%/' + likeEscape(qlower)]; break
    case 'path': order = 'd.source, d.path, d.id'; break
    case 'observed_desc': order = 'd.observed_at DESC, d.id'; break
    case 'changed_desc': order = 'd.mtime IS NULL, d.mtime DESC, d.id'; break
    case 'changed_asc': order = 'd.mtime IS NULL, d.mtime ASC, d.id'; break
    case 'native_date_desc': join = 'LEFT JOIN doc_facets nd ON nd.document=d.id AND nd.kind=?'; order = 'nd.value IS NULL, nd.value DESC, d.id'; break
    default: order = 'd.title COLLATE NOCASE, d.path, d.id'
  }
  const joinArgs = sort === 'native_date_desc' ? ['date:' + (req.date_field ?? req.filters.date_field ?? '')] : []
  // Two steps: rank and page the matching ids, then read only that page. Snippets are cut in JavaScript from the
  // page's own text; FTS5's snippet() scores every fragment of every match and takes seconds on large documents.
  const ids = (db.prepare(`SELECT d.id ${from} ${join} WHERE ${where} ORDER BY ${order} LIMIT ? OFFSET ?`).all(...joinArgs, ...args, ...orderArgs, size, (page - 1) * size) as any[]).map(r => r.id as string)
  const rows = pageRows(db, ids)
  const match = parsed.length ? matcher(parsed) : null
  const items: SearchItem[] = rows.map(r => ({
    id: r.id, title: r.title, title_origin: r.title_origin, project: r.project, source: r.source, path: r.path, media: r.media,
    tags: JSON.parse(r.tags), categories: JSON.parse(r.categories), dates: JSON.parse(r.dates),
    snippet: match ? partsHtml(snippetParts(r.text ?? '', match)) : escapeHtml((r.text ?? '').slice(0, 220).trim()) + ((r.text ?? '').length >= 220 ? '…' : ''),
    revision: r.revision, hash: r.hash, observed_at: r.observed_at, mtime: r.mtime, commit_time: r.commit_time, editable: r.editable === 'yes', unstable: !!r.unstable,
    last_changed: lastChanged(r), stale: isStale(r, req.stale_before ?? null),
  }))
  return { items, total, page, page_size: size, has_more: page * size < total, applied: { q: req.q, parsed, filters: req.filters, sort } }
}

/** The page's rows, in the order of `ids`, with the first part of each body for snippets. */
function pageRows(db: DB, ids: string[]): any[] {
  if (!ids.length) return []
  const rows = db.prepare(`SELECT id, title, title_origin, project, source, path, media, tags, categories, dates, revision, hash, observed_at, mtime, commit_time, editable, unstable, substr(body_text, 1, ${SNIPPET_SCAN}) AS text FROM documents WHERE id IN (SELECT value FROM json_each(?))`).all(JSON.stringify(ids)) as any[]
  const byId = new Map(rows.map(r => [r.id, r]))
  return ids.map(id => byId.get(id)).filter(Boolean)
}

// --- highlighting and snippets ----------------------------------------------------------------
// Matches the index's tokenizer (unicode61, remove_diacritics 2) closely enough to mark the words that matched.
export const fold = (s: string) => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase()
const TOKEN = /[\p{L}\p{N}]+/gu
const SNIPPET_SCAN = 200_000
export interface Part { t: string; m?: true }

/** A test for whether a (folded) token is one the query searched for, including type-ahead completions. */
export function matcher(parsed: Parsed): (tok: string) => boolean {
  const exact = new Set<string>(), prefixes: string[] = []
  for (const g of parsed) for (const t of g) {
    if (t.negated) continue
    if (t.any?.length) { for (const a of t.any) exact.add(a); continue }
    const words = fold(t.text).match(TOKEN) ?? []
    words.forEach((w, i) => (t.prefix && i === words.length - 1 ? prefixes.push(w) : exact.add(w)))
  }
  return tok => { const f = fold(tok); return exact.has(f) || prefixes.some(p => f.startsWith(p)) }
}

/** The whole text, with matching words marked. */
export function highlightParts(text: string, match: (tok: string) => boolean): Part[] {
  const out: Part[] = []
  let at = 0
  for (const m of text.matchAll(TOKEN)) {
    if (!match(m[0])) continue
    if (m.index! > at) out.push({ t: text.slice(at, m.index) })
    out.push({ t: m[0], m: true }); at = m.index! + m[0].length
  }
  if (at < text.length) out.push({ t: text.slice(at) })
  return out
}

/** About `width` words around the first match (or the opening words), with matching words marked. */
export function snippetParts(text: string, match: (tok: string) => boolean, width = 24): Part[] {
  const toks: { s: number; e: number; hit: boolean }[] = []
  let first = -1
  for (const m of text.matchAll(TOKEN)) {
    const hit = match(m[0])
    toks.push({ s: m.index!, e: m.index! + m[0].length, hit })
    if (hit && first < 0) first = toks.length - 1
    if ((first >= 0 && toks.length >= first + width) || (first < 0 && toks.length > 50_000)) break
  }
  if (!toks.length) return []
  const from = first < 0 ? 0 : Math.max(0, first - 6), to = Math.min(toks.length - 1, from + width - 1)
  const out: Part[] = []
  if (from > 0) out.push({ t: '…' })
  let at = toks[from].s
  for (let i = from; i <= to; i++) {
    const k = toks[i]
    if (!k.hit) continue
    if (k.s > at) out.push({ t: text.slice(at, k.s) })
    out.push({ t: text.slice(k.s, k.e), m: true }); at = k.e
  }
  out.push({ t: text.slice(at, toks[to].e) })
  if (toks[to].e < text.trimEnd().length) out.push({ t: '…' })
  return out.map(p => (p.m ? p : { t: p.t.replace(/\s+/g, ' ') })).filter(p => p.t)
}
export const partsHtml = (parts: Part[]) => parts.map(p => (p.m ? `<mark>${escapeHtml(p.t)}</mark>` : escapeHtml(p.t))).join('')

// --- type-ahead and typo tolerance ---------------------------------------------------------------
// The index's own vocabulary (fts_vocab) supplies completions for the word being typed and near spellings for a word
// the index doesn't know, so no second index or service is needed. Typo budget as in common search engines: none
// below 4 letters, one typo (an insert, delete, change or swap of neighbours) from 4, two from 8. The first letter
// must be right, which keeps the lookup to one slice of the vocabulary.
const WORD = /^[\p{L}\p{N}]+$/u
const after = (p: string) => { const cps = [...p], last = cps.pop()!; return cps.join('') + String.fromCodePoint(last.codePointAt(0)! + 1) }
export interface Correction { from: string; to: string[] }

export function docFreq(db: DB, term: string): number {
  return Number((db.prepare('SELECT doc FROM fts_vocab WHERE term = ?').get(term) as any)?.doc ?? 0)
}
/** The most widely used index terms that start with `prefix`. */
export function completions(db: DB, prefix: string, limit: number): string[] {
  return (db.prepare('SELECT term FROM fts_vocab WHERE term >= ? AND term < ? ORDER BY doc DESC, length(term) LIMIT ?').all(prefix, after(prefix), limit) as any[]).map(r => r.term)
}
/** Optimal string alignment distance, or max + 1 once it is certainly over `max`. */
export function editDistance(a: string, b: string, max: number): number {
  if (Math.abs(a.length - b.length) > max) return max + 1
  let pp: number[] = [], prev = Array.from({ length: b.length + 1 }, (_, j) => j)
  for (let i = 1; i <= a.length; i++) {
    const cur = [i]; let low = i
    for (let j = 1; j <= b.length; j++) {
      let v = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1))
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) v = Math.min(v, pp[j - 2] + 1)
      cur.push(v); if (v < low) low = v
    }
    if (low > max) return max + 1
    pp = prev; prev = cur
  }
  return prev[b.length]
}
export const typoBudget = (word: string) => { const n = [...word].length; return n >= 8 ? 2 : n >= 4 ? 1 : 0 }
/** Index terms within the typo budget of `word` (or, for a word still being typed, whose start is), best first. */
export function nearTerms(db: DB, word: string, opts: { prefix?: boolean; limit?: number } = {}): string[] {
  const max = typoBudget(word)
  if (!max || /^\p{N}+$/u.test(word)) return []
  const first = [...word][0]
  const rows = db.prepare('SELECT term, doc FROM fts_vocab WHERE term >= ? AND term < ?').all(first, after(first)) as { term: string; doc: number }[]
  const scored: { term: string; d: number; doc: number }[] = []
  for (const r of rows) {
    let d: number
    if (opts.prefix) { d = max + 1; for (let L = word.length - max; L <= word.length + max; L++) if (L > 0 && L <= r.term.length) d = Math.min(d, editDistance(word, r.term.slice(0, L), max)) }
    else d = editDistance(word, r.term, max)
    if (d > 0 && d <= max) scored.push({ term: r.term, d, doc: Number(r.doc) })
  }
  scored.sort((a, b) => a.d - b.d || b.doc - a.doc || a.term.length - b.term.length)
  return scored.slice(0, opts.limit ?? 3).map(s => s.term)
}

/** For a query that found nothing: swap each word the index doesn't know for its nearest spellings. */
export function correctQuery(db: DB, parsed: Parsed): { parsed: Parsed; corrections: Correction[] } {
  const corrections: Correction[] = []
  const out = parsed.map(g => g.map(t => {
    if (t.negated || t.phrase || t.prefix || t.any) return t
    const w = fold(t.text)
    if (!WORD.test(w) || docFreq(db, w) > 0) return t
    const near = nearTerms(db, w)
    if (!near.length) return t
    corrections.push({ from: t.text, to: near })
    return { ...t, any: near }
  }))
  return { parsed: out, corrections }
}

/** Type-ahead reading of a query: the word still being typed matches the words it could become, and words the index
 *  doesn't know (or barely knows) also match their nearest spellings. */
export function typeaheadQuery(db: DB, q: string, parsed: Parsed): { parsed: Parsed; corrections: Correction[]; pageQuery: string } {
  const corrections: Correction[] = []
  const typing = !/[\s"]$/.test(q)
  const lastGroup = parsed.length - 1
  let pageQuery = q.trim()
  const out = parsed.map((g, gi) => g.map((t, ti) => {
    if (t.negated || t.phrase || t.any) return t
    const w = fold(t.text)
    const last = typing && gi === lastGroup && ti === g.length - 1 && !t.prefix
    if (!WORD.test(w)) return last && [...w].length >= 2 ? { ...t, prefix: true } : t
    if (last) {
      const n = [...w].length
      let any = completions(db, w, n === 1 ? 4 : n === 2 ? 6 : 10)
      if (!any.length) { any = nearTerms(db, w, { prefix: true, limit: 4 }).flatMap(c => completions(db, c, 2)); if (any.length) corrections.push({ from: t.text, to: [...new Set(any)] }) }
      else if (n >= 2) pageQuery += '*'
      return any.length ? { ...t, any: [...new Set(any)], names: n === 1 } : t
    }
    if (t.prefix) return t
    const df = docFreq(db, w)
    if (df >= 3) return t
    const near = nearTerms(db, w)
    if (!near.length || (df > 0 && docFreq(db, near[0]) < df * 10)) return t
    corrections.push({ from: t.text, to: near })
    return { ...t, any: df ? [w, ...near] : near }
  }))
  return { parsed: out, corrections, pageQuery }
}

export interface Suggestion { id: string; title: Part[]; project: string; source: string; path: string; media: string; snippet: Part[] }
/** Type-ahead results: a few best documents with marked titles and snippets, and the tags the last word starts. */
export function suggest(db: DB, req: { q: string; sources: string[]; limit?: number }) {
  // Mid-typing states the full grammar rejects (an open "quote, a trailing - or OR, parentheses) are read leniently.
  let q = req.q
  let parsed: Parsed = []
  try { parsed = parseQuery(q) } catch (e) {
    if (!(e instanceof QuerySyntaxError)) throw e
    q = q.replace(/[()]/g, ' ').replace(/(^|\s)(-|OR)\s*$/, '$1')
    if ((q.match(/"/g)?.length ?? 0) % 2) q += '"'
    try { parsed = parseQuery(q) } catch { parsed = [] }
  }
  const empty = { items: [] as Suggestion[], tags: [] as { value: string; n: number }[], corrections: [] as Correction[], page_query: req.q.trim() }
  if (!parsed.length || !req.sources.length) return empty
  const ta = typeaheadQuery(db, q, parsed)
  const args: any[] = []
  const where = whereClause({ q: req.q, filters: {}, page: 1, page_size: 10, sources: req.sources }, args)
  // Documents whose title has every searched word come first (as in Algolia's attribute ranking), then the rest by bm25.
  const limit = req.limit ?? 8, full = toFts(ta.parsed)
  const inTitle = ta.parsed.map(g => '(' + g.filter(t => !t.negated).map(t => termFts({ ...t, names: false })).join(' AND ') + ')').join(' OR ')
  const top = (expr: string) => (db.prepare(`SELECT d.id FROM fts JOIN documents d ON d.rowid = fts.rowid WHERE fts MATCH ? AND ${where} ORDER BY bm25(fts, 10.0, 5.0, 4.0, 1.0), d.id LIMIT ?`).all(expr, ...args, limit) as any[]).map(r => r.id as string)
  const ids = [...new Set([...top(`(${full}) AND ({title} : (${inTitle}))`), ...top(full)])].slice(0, limit)
  const match = matcher(ta.parsed)
  const items: Suggestion[] = pageRows(db, ids).map(r => ({ id: r.id, title: highlightParts(r.title, match), project: r.project, source: r.source, path: r.path, media: r.media, snippet: snippetParts(r.text ?? '', match, 16) }))
  // Tags that start with the last word (two letters or more), counted over the sources this reader can see.
  const lastWord = fold(req.q.trim().split(/\s+/).at(-1) ?? '').replace(/^[-#]+/, '')
  const tags = [...lastWord].length >= 2 && !/[\s"]$/.test(req.q) ? db.prepare(`SELECT min(f.value) AS value, count(DISTINCT f.document) AS n FROM doc_facets f JOIN documents d ON d.id = f.document WHERE f.kind = 'tag' AND f.folded LIKE ? ESCAPE '\\' AND d.source IN (SELECT value FROM json_each(?)) GROUP BY f.folded ORDER BY n DESC, value LIMIT 4`).all(likeEscape(lastWord) + '%', JSON.stringify(req.sources)) as any[] : []
  return { items, tags: tags.map(t => ({ value: String(t.value), n: Number(t.n) })), corrections: ta.corrections, page_query: ta.pageQuery }
}

/** Facet counts over the same authorized matching set. */
// SQLite's default (BINARY) order for text, so sorting here matches the ORDER BY the facets used to have.
const binary = (a: string, b: string) => Buffer.compare(Buffer.from(String(a)), Buffer.from(String(b)))
const byCount = (a: { value: string; n: number }, b: { value: string; n: number }) => b.n - a.n || binary(a.value, b.value)

/** Counts per project, source, format, tag, category and freshness for everything the query matches. The matches are
 *  found once (FTS is the expensive part) and every count reads that list, rather than each count running the match. */
export function facets(db: DB, req: SearchRequest) {
  const parsed = parseQuery(req.q)
  const args: any[] = []
  const from = parsed.length ? 'FROM fts JOIN documents d ON d.rowid = fts.rowid' : 'FROM documents d'
  const where = (parsed.length ? 'fts MATCH ? AND ' : '') + whereClause(req, args)
  if (parsed.length) args.unshift(toFts(parsed))
  const stale = req.stale_before ?? null
  const rows = db.prepare(`WITH m AS MATERIALIZED (SELECT d.id, d.project, d.source, d.media, d.mtime ${from} WHERE ${where})
    SELECT 'project' AS k, project AS value, count(*) AS n FROM m GROUP BY project
    UNION ALL SELECT 'source', source, count(*) FROM m GROUP BY source
    UNION ALL SELECT 'media', media, count(*) FROM m GROUP BY media
    UNION ALL SELECT 'freshness', CASE WHEN mtime IS NOT NULL AND mtime < ? THEN 'stale' ELSE 'fresh' END, count(*) FROM m WHERE ? IS NOT NULL GROUP BY 2
    UNION ALL SELECT x.kind, min(x.value), count(DISTINCT x.document) FROM doc_facets x JOIN m ON m.id = x.document WHERE x.kind IN ('tag', 'category') GROUP BY x.kind, x.folded`)
    .all(...args, stale, stale) as { k: string; value: string; n: number }[]
  const pick = (k: string, limit = Infinity) => rows.filter(r => r.k === k).map(r => ({ value: r.value, n: Number(r.n) })).sort(byCount).slice(0, limit)
  // Freshness is listed stale first, as before.
  const freshness = pick('freshness').sort((a, b) => binary(b.value, a.value))
  return { projects: pick('project'), sources: pick('source'), formats: pick('media'), tags: pick('tag', 200), categories: pick('category', 200), freshness }
}
