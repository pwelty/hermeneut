// Search grammar (INTERFACE.md "Search contract") compiled to a safe FTS5 expression; filters are
// structured SQL with bound parameters. Raw user text never reaches SQL or FTS syntax.
import type { DB } from './db.ts'
import type { Filters } from './config.ts'

export class QuerySyntaxError extends Error { position: number; constructor(msg: string, position: number) { super(msg); this.position = position } }
export interface Term { text: string; phrase: boolean; prefix: boolean; negated: boolean }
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
export function toFts(p: Parsed): string {
  return p.map(g => {
    const pos = g.filter(t => !t.negated).map(t => quote(t.text) + (t.prefix ? '*' : ''))
    const neg = g.filter(t => t.negated).map(t => quote(t.text) + (t.prefix ? '*' : ''))
    let e = '(' + pos.join(' AND ') + ')'
    for (const n of neg) e = `(${e} NOT ${n})`
    return e
  }).join(' OR ')
}

export interface SearchRequest { q: string; filters: Filters; sort?: string; date_field?: string; page: number; page_size: number; sources: string[] }
export interface SearchItem { id: string; title: string; title_origin: string; project: string; source: string; path: string; media: string; tags: string[]; categories: string[]; dates: any[]; snippet: string; revision: string | null; hash: string; observed_at: string; mtime: string | null; commit_time: string | null; editable: boolean; unstable: boolean }

export const escapeHtml = (s: string) => s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!))
const markSnippet = (s: string) => escapeHtml(s).replace(/\u0002/g, '<mark>').replace(/\u0003/g, '</mark>')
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
  if (f.path_prefix) { w.push("(d.path = ? OR d.path LIKE ? ESCAPE '\\')"); args.push(f.path_prefix, likeEscape(f.path_prefix) + '/%') }
  if (f.date_field && (f.date_from || f.date_to)) {
    w.push(`EXISTS (SELECT 1 FROM doc_facets x WHERE x.document=d.id AND x.kind=? AND x.value >= ? AND x.value <= ?)`)
    args.push('date:' + f.date_field, f.date_from ?? '0000-00-00', f.date_to ?? '9999-99-99')
  }
  return w.join(' AND ')
}

export function search(db: DB, req: SearchRequest) {
  const parsed = parseQuery(req.q)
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
    case 'native_date_desc': join = 'LEFT JOIN doc_facets nd ON nd.document=d.id AND nd.kind=?'; order = 'nd.value IS NULL, nd.value DESC, d.id'; break
    default: order = 'd.title COLLATE NOCASE, d.path, d.id'
  }
  const snippetCol = parsed.length ? "snippet(fts, 3, char(2), char(3), '…', 24) AS snip, highlight(fts, 0, char(2), char(3)) AS htitle" : "substr(d.body_text, 1, 220) AS snip, NULL AS htitle"
  const joinArgs = sort === 'native_date_desc' ? ['date:' + (req.date_field ?? req.filters.date_field ?? '')] : []
  const sql = `SELECT d.id, d.title, d.title_origin, d.project, d.source, d.path, d.media, d.tags, d.categories, d.dates, d.revision, d.hash, d.observed_at, d.mtime, d.commit_time, d.editable, d.unstable, ${snippetCol} ${from} ${join} WHERE ${where} ORDER BY ${order} LIMIT ? OFFSET ?`
  const sqlArgs = [...joinArgs, ...args]
  const rows = db.prepare(sql).all(...sqlArgs, ...orderArgs, size, (page - 1) * size) as any[]
  const items: SearchItem[] = rows.map(r => ({
    id: r.id, title: r.title, title_origin: r.title_origin, project: r.project, source: r.source, path: r.path, media: r.media,
    tags: JSON.parse(r.tags), categories: JSON.parse(r.categories), dates: JSON.parse(r.dates),
    snippet: parsed.length ? markSnippet(r.snip ?? '') : escapeHtml((r.snip ?? '').trim()) + ((r.snip ?? '').length >= 220 ? '…' : ''),
    revision: r.revision, hash: r.hash, observed_at: r.observed_at, mtime: r.mtime, commit_time: r.commit_time, editable: r.editable === 'yes', unstable: !!r.unstable,
  }))
  return { items, total, page, page_size: size, has_more: page * size < total, applied: { q: req.q, parsed, filters: req.filters, sort } }
}

/** Facet counts over the same authorized matching set. */
export function facets(db: DB, req: SearchRequest) {
  const parsed = parseQuery(req.q)
  const args: any[] = []
  const from = parsed.length ? 'FROM fts JOIN documents d ON d.rowid = fts.rowid' : 'FROM documents d'
  const where = (parsed.length ? 'fts MATCH ? AND ' : '') + whereClause(req, args)
  if (parsed.length) args.unshift(toFts(parsed))
  const ids = `SELECT d.id ${from} WHERE ${where}`
  const count = (col: string) => db.prepare(`SELECT ${col} AS value, count(*) n FROM documents WHERE id IN (${ids}) GROUP BY ${col} ORDER BY n DESC, value`).all(...args) as any[]
  const facet = (kind: string) => db.prepare(`SELECT min(value) AS value, count(DISTINCT document) n FROM doc_facets WHERE kind=? AND document IN (${ids}) GROUP BY folded ORDER BY n DESC, value LIMIT 200`).all(kind, ...args) as any[]
  return { projects: count('project'), sources: count('source'), formats: count('media'), tags: facet('tag'), categories: facet('category') }
}
