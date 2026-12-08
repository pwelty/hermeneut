// Source-native metadata extraction and sanitized rendering. Never invents metadata:
// only explicit frontmatter/HTML fields configured for the source become document facts.
import { Marked } from 'marked'
import sanitizeHtml from 'sanitize-html'
import { parseDocument as parseHtmlDom, DomUtils } from 'htmlparser2'
import { parseDocument as parseYamlDoc } from 'yaml'
import { posix } from 'node:path'
import type { Metadata } from './config.ts'

export const PARSER_VERSION = 4

export interface NativeDate { key: string; raw: string; iso: string | null }
export interface Parsed {
  title: string; titleOrigin: 'frontmatter' | 'h1' | 'html-title' | 'text-header' | 'filename'
  headings: { depth: number; text: string; id: string }[]
  text: string
  tags: string[]; categories: string[]; dates: NativeDate[]
  native: Record<string, unknown>; diagnostics: string[]
}

export type Media = 'markdown' | 'html' | 'text'
export function mediaFor(path: string): Media | null {
  if (/\.(md|markdown)$/i.test(path)) return 'markdown'
  if (/\.html?$/i.test(path)) return 'html'
  if (/\.txt$/i.test(path)) return 'text'
  return null
}

/** Plain-text header block: `Key: value` lines starting on the first line and ending at the first blank line.
 *  Only keys written in that block exist; a file that does not start with one has no header block at all. */
const HEADER_LINE = /^([A-Za-z][A-Za-z0-9 _-]{0,40}):[ \t]*(.*)$/
export function splitTextHeaders(text: string): { headers: { key: string; value: string }[]; body: string } {
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/)
  const headers: { key: string; value: string }[] = []
  let i = 0
  for (; i < lines.length; i++) {
    if (lines[i].trim() === '') break
    const m = HEADER_LINE.exec(lines[i])
    if (!m) return { headers: [], body: text }
    headers.push({ key: m[1].trim(), value: m[2].trim() })
  }
  // A lone "Word: words" first line followed by more prose (no blank line) is not a header block.
  if (!headers.length || i >= lines.length) return { headers: [], body: text }
  return { headers, body: lines.slice(i + 1).join('\n') }
}

/** Split an explicitly delimited value list; the delimiter comes from config or the format's own convention. */
function delimited(values: string[], delimiter: string | undefined) {
  const out = delimiter ? values.flatMap(v => v.split(delimiter)) : values
  return out.map(v => v.trim()).filter(Boolean)
}

const FM = /^﻿?---\r?\n([\s\S]*?)\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/
export function splitFrontmatter(text: string): { fm: string | null; body: string } {
  const m = FM.exec(text)
  return m ? { fm: m[1], body: text.slice(m[0].length) } : { fm: null, body: text }
}

export function slugify(s: string) {
  return s.toLowerCase().normalize('NFKC').replace(/<[^>]+>/g, '').replace(/[^\p{L}\p{N}\s_-]/gu, '').trim().replace(/\s+/g, '-') || 'section'
}

function parseNativeDate(key: string, v: unknown): NativeDate | string {
  if (typeof v !== 'string' && typeof v !== 'number') return `date field ${key} has unsupported shape`
  const raw = String(v)
  let iso: string | null = null
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) { const d = new Date(raw + 'T00:00:00Z'); if (!isNaN(+d) && d.toISOString().startsWith(raw)) iso = raw }
  else if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?$/.test(raw)) { const d = new Date(raw.replace(' ', 'T')); if (!isNaN(+d)) iso = d.toISOString().slice(0, 10) }
  return { key, raw, iso }
}

function stringList(name: string, v: unknown, diag: string[]): string[] {
  if (v === undefined || v === null) return []
  if (typeof v === 'string') return v.trim() ? [v] : []
  if (Array.isArray(v) && v.every(x => typeof x === 'string')) return v.filter(x => x.trim() !== '')
  diag.push(`${name} has unsupported shape; ignored`)
  return []
}

function htmlText(dom: any) { return DomUtils.textContent(dom).replace(/\s+/g, ' ').trim() }

export function parseSource(path: string, text: string, meta: Metadata): Parsed {
  const media = mediaFor(path)
  const diag: string[] = []
  const filename = posix.basename(path)
  const out: Parsed = { title: filename, titleOrigin: 'filename', headings: [], text: '', tags: [], categories: [], dates: [], native: {}, diagnostics: diag }
  if (media === 'markdown') {
    const { fm, body } = splitFrontmatter(text)
    let data: Record<string, unknown> = {}
    if (fm !== null && meta.markdown_frontmatter) {
      const doc = parseYamlDoc(fm, { uniqueKeys: true, schema: "core" })
      if (doc.errors.length) diag.push(`frontmatter is not valid YAML: ${doc.errors[0].message.split('\n')[0]}`)
      else {
        const js = doc.toJS()
        if (js && typeof js === 'object' && !Array.isArray(js)) data = js
        else if (js !== null) diag.push('frontmatter is not a mapping; ignored')
      }
    }
    out.native = data
    const t = data[meta.title_key]
    if (typeof t === 'string' && t.trim()) { out.title = t.trim(); out.titleOrigin = 'frontmatter' }
    else if (t !== undefined) diag.push(`${meta.title_key} is not a string; ignored`)
    out.tags = stringList(meta.tags_key, data[meta.tags_key], diag)
    out.categories = stringList(meta.categories_key, data[meta.categories_key], diag)
    for (const k of meta.date_keys) if (k in data) {
      const d = parseNativeDate(k, data[k])
      if (typeof d === 'string') diag.push(d); else { out.dates.push(d); if (!d.iso) diag.push(`date field ${k} could not be parsed; shown as written`) }
    }
    const tokens = new Marked().lexer(body)
    const seen = new Map<string, number>()
    const walk = (toks: any[]) => { for (const tk of toks) { if (tk.type === 'heading') out.headings.push({ depth: tk.depth, text: plainInline(tk.text), id: uniqueSlug(plainInline(tk.text), seen) }); if (tk.tokens && tk.type !== 'heading') walk(tk.tokens) } }
    walk(tokens)
    const h1 = out.headings.find(h => h.depth === 1)
    if (out.titleOrigin === 'filename' && h1) { out.title = h1.text; out.titleOrigin = 'h1' }
    out.text = htmlText(parseHtmlDom(new Marked({ gfm: true }).parse(body, { async: false }) as string))
  } else if (media === 'html') {
    const dom = parseHtmlDom(text)
    const titleEl = DomUtils.findOne(e => e.name === 'title', dom.children)
    const h1 = DomUtils.findOne(e => e.name === 'h1', dom.children)
    const seen = new Map<string, number>()
    for (const h of DomUtils.findAll(e => /^h[1-6]$/.test(e.name), dom.children)) {
      const txt = htmlText(h)
      out.headings.push({ depth: Number(h.name[1]), text: txt, id: h.attribs.id || uniqueSlug(txt, seen) })
    }
    if (titleEl && htmlText(titleEl)) { out.title = htmlText(titleEl); out.titleOrigin = 'html-title' }
    else if (h1 && htmlText(h1)) { out.title = htmlText(h1); out.titleOrigin = 'h1' }
    const metas = DomUtils.findAll(e => e.name === 'meta' && !!e.attribs.name, dom.children)
    const metaValues = (name?: string) => name ? metas.filter(m => m.attribs.name === name).map(m => m.attribs.content ?? '').filter(Boolean) : []
    out.tags = delimited(metaValues(meta.html_meta.tags), meta.html_meta_delimiter)
    out.categories = delimited(metaValues(meta.html_meta.categories), meta.html_meta_delimiter)
    if (meta.html_meta.date) for (const v of metaValues(meta.html_meta.date)) {
      const d = parseNativeDate(meta.html_meta.date, v); if (typeof d !== 'string') out.dates.push(d)
    }
    const bodyEl = DomUtils.findOne(e => e.name === 'body', dom.children)
    const strip = (n: any) => DomUtils.findAll(e => ['script', 'style', 'noscript', 'template'].includes(e.name), [n]).forEach(e => DomUtils.removeElement(e))
    const target = bodyEl ?? dom
    strip(target)
    out.text = htmlText(target)
  } else if (media === 'text') {
    // Plain text: tags come only from a `Tags:` line in the header block at the very top, comma separated.
    const { headers, body } = meta.text_headers ? splitTextHeaders(text) : { headers: [], body: text }
    const field = (key: string) => headers.filter(h => h.key.toLowerCase() === key.toLowerCase()).map(h => h.value)
    if (headers.length) out.native = Object.fromEntries(headers.map(h => [h.key, h.value]))
    out.tags = delimited(field(meta.tags_key), ',')
    out.categories = delimited(field(meta.categories_key), ',')
    const t = field(meta.title_key)[0]
    if (t) { out.title = t; out.titleOrigin = 'text-header' }
    for (const k of meta.date_keys) for (const v of field(k)) {
      const d = parseNativeDate(k, v)
      if (typeof d === 'string') diag.push(d); else { out.dates.push(d); if (!d.iso) diag.push(`date field ${k} could not be parsed; shown as written`) }
    }
    out.text = body.replace(/\s+/g, ' ').trim()
  }
  return out
}
function plainInline(md: string) { return htmlText(parseHtmlDom(new Marked().parseInline(md, { async: false }) as string)) }
function uniqueSlug(text: string, seen: Map<string, number>) {
  const base = slugify(text); const n = seen.get(base) ?? 0; seen.set(base, n + 1)
  return n ? `${base}-${n}` : base
}

// --- rendering --------------------------------------------------------------------------------
export interface LinkResolver {
  /** Resolve a relative link (already joined against the document directory) */
  document(path: string): { href: string } | null
  asset(path: string): { src: string } | null
}

const SANITIZE: sanitizeHtml.IOptions = {
  allowedTags: ['h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'p', 'a', 'ul', 'ol', 'li', 'blockquote', 'pre', 'code', 'em', 'strong', 'del', 's', 'hr', 'br', 'table', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td', 'caption', 'img', 'figure', 'figcaption', 'dl', 'dt', 'dd', 'sup', 'sub', 'kbd', 'mark', 'abbr', 'details', 'summary', 'span', 'div', 'section', 'article', 'aside', 'header', 'footer', 'nav', 'main', 'small', 'cite', 'q', 'time', 'input'],
  allowedAttributes: {
    a: ['href', 'title', 'rel', 'class', 'data-link'], img: ['src', 'alt', 'title', 'width', 'height', 'class', 'data-asset'],
    '*': ['id', 'lang', 'dir'], th: ['align', 'colspan', 'rowspan', 'scope'], td: ['align', 'colspan', 'rowspan'], ol: ['start'],
    code: ['class'], span: ['class'], input: ['type', 'checked', 'disabled'], time: ['datetime'], abbr: ['title'],
  },
  allowedClasses: { code: [/^language-[\w-]+$/], span: ['unavailable-link', 'external-image'], a: ['external', 'internal', 'anchor'], img: ['asset'] },
  allowedSchemes: ['http', 'https', 'mailto'],
  allowedSchemesByTag: { img: [] },
  allowProtocolRelative: false,
  disallowedTagsMode: 'discard',
  nonTextTags: ['script', 'style', 'textarea', 'option', 'noscript', 'template', 'svg', 'math', 'iframe', 'object', 'embed', 'form'],
  enforceHtmlBoundary: false,
  parseStyleAttributes: false,
}

export function renderDocument(path: string, text: string, resolver: LinkResolver): string {
  const media = mediaFor(path)
  let html: string
  if (media === 'markdown') {
    const { body } = splitFrontmatter(text)
    const seen = new Map<string, number>()
    const md = new Marked({ gfm: true })
    md.use({ renderer: { heading(this: any, tok: any) { const inner = this.parser.parseInline(tok.tokens); return `<h${tok.depth} id="${uniqueSlug(plainInline(tok.text), seen)}">${inner}</h${tok.depth}>\n` } } })
    html = md.parse(body, { async: false }) as string
  } else if (media === 'text') {
    // Shown exactly as written, header block included, so the reader sees the source's own tags line.
    const esc = text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    return `<pre class="plain-text">${esc}</pre>`
  } else {
    const dom = parseHtmlDom(text)
    const bodyEl = DomUtils.findOne(e => e.name === 'body', dom.children)
    html = bodyEl ? DomUtils.getInnerHTML(bodyEl) : text
  }
  const dir = posix.dirname(path)
  return sanitizeHtml(html, {
    ...SANITIZE,
    transformTags: {
      a: ((tag: string, attribs: Record<string, string>) => {
        const href = attribs.href ?? ''
        if (!href) return { tagName: 'a', attribs: { title: attribs.title ?? '' } }
        if (href.startsWith('#')) return { tagName: 'a', attribs: { href, class: 'anchor' } }
        if (/^(https?:|mailto:)/i.test(href)) return { tagName: 'a', attribs: { href, class: 'external', rel: 'noopener noreferrer nofollow external', title: attribs.title ?? '' } }
        if (/^[a-z][a-z0-9+.-]*:/i.test(href) || href.startsWith('//')) return { tagName: 'span', attribs: { class: 'unavailable-link', title: 'Unsupported link scheme' } }
        const [p, frag] = splitHash(href)
        const target = joinRel(dir, p)
        const res = target !== null ? resolver.document(target) : null
        if (res) return { tagName: 'a', attribs: { href: res.href + (frag ? '#' + encodeURIComponent(frag) : ''), class: 'internal' } }
        return { tagName: 'span', attribs: { class: 'unavailable-link', title: 'Link target is not an indexed document you can open' } }
      }) as any,
      img: ((tag: string, attribs: Record<string, string>) => {
        const src = attribs.src ?? ''
        const alt = attribs.alt ?? ''
        if (/^(https?:)?\/\//i.test(src)) return { tagName: 'span', attribs: { class: 'external-image', title: 'External image blocked' }, text: `[external image blocked${alt ? ': ' + alt : ''}]` }
        const target = /^[a-z][a-z0-9+.-]*:/i.test(src) ? null : joinRel(dir, splitHash(src)[0])
        const res = target !== null ? resolver.asset(target) : null
        if (res) return { tagName: 'img', attribs: { src: res.src, alt, class: 'asset', loading: 'lazy' } }
        return { tagName: 'span', attribs: { class: 'unavailable-link', title: 'Image unavailable' }, text: `[image unavailable${alt ? ': ' + alt : ''}]` }
      }) as any,
    },
    allowedSchemesByTag: { img: ['http', 'https'] },
    allowedSchemesAppliedToAttributes: ['href', 'src'],
    allowedAttributes: { ...SANITIZE.allowedAttributes, img: ['src', 'alt', 'class', 'loading'] },
  })
}
function splitHash(h: string): [string, string] { const i = h.indexOf('#'); return i < 0 ? [h, ''] : [h.slice(0, i), h.slice(i + 1)] }
export function joinRel(dir: string, rel: string): string | null {
  let p: string
  try { p = decodeURIComponent(rel.split('?')[0]) } catch { return null }
  if (p.includes('\0')) return null
  const joined = p.startsWith('/') ? posix.normalize(p.slice(1)) : posix.normalize(posix.join(dir, p))
  if (joined.startsWith('..') || joined === '.' || joined.startsWith('/')) return null
  return joined
}

/** Sanitize arbitrary preview HTML for the editor (same allowlist, links neutralized). */
export function renderPreview(path: string, text: string) {
  return renderDocument(path, text, { document: () => null, asset: () => null })
}
