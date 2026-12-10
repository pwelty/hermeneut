// Server-rendered HTML templates (hono/html tagged templates escape interpolations by default).
// Two shells (library, reading) and three result templates (list, cards, table) are registered here.
// Extend: add a function to RESULT_TEMPLATES with the ResultProps contract and list it in a theme manifest.
import { html, raw } from 'hono/html'
import type { HtmlEscapedString } from 'hono/utils/html'
import type { SearchItem } from '../search.ts'
import type { Resolved } from './theme.ts'
import { ago } from '../freshness.ts'

type H = HtmlEscapedString | Promise<HtmlEscapedString>
export interface NavGroup { id: string; label: string; items: { href: string; label: string; count?: number; current?: boolean; project?: string; title?: string }[] }
export interface PageProps {
  title: string; appearance: Resolved; who?: string; role?: string; admin?: boolean; nav: NavGroup[]; body: H; csrf?: string; coverage?: { stale: number; failed: number; total: number }; flash?: { kind: string; text: any }
}

const shortRev = (r?: string | null) => (r ? r.slice(0, 10) : '—')
export const fmtTime = (t?: string | null) => (t ? t.replace('T', ' ').replace(/\.\d+Z$/, 'Z') : '—')
/** A relative time ("5 minutes ago") with the exact time on hover and in the markup. */
export const timeAgo = (t?: string | null) => (t ? html`<time datetime="${t}" title="${fmtTime(t)}">${ago(t)}</time>` : html`never`)
/** The marker on a document that hasn't changed in longer than the stale threshold. */
export const staleBadge = (span?: string) => html`<span class="badge stale" title="${span ? `Not changed in over ${span}` : 'Not changed in a long time'}">stale</span>`

// For admins, project rows carry their id so app.js can offer a context menu (right-click, long-press, or the ⋯ button).
function navBlock(nav: NavGroup[], admin = false) {
  return html`<div class="groups">${nav.map(g => html`<section aria-labelledby="nav-${g.id}"><h2 id="nav-${g.id}">${g.label}</h2><ul>${g.items.map(i => {
    const menu = admin && i.project
    return html`<li${menu ? html` class="has-menu" data-project="${i.project}" data-project-label="${i.label}"` : ''}><a href="${i.href}"${i.current ? raw(' aria-current="page"') : ''}${i.title ? html` title="${i.title}"` : ''}>${i.label}${i.count !== undefined ? html` <span class="count">${i.count}</span>` : ''}</a>${menu ? html`<button type="button" class="row-menu" data-project-menu aria-haspopup="menu" aria-label="More actions for ${i.label}" title="More actions">⋯</button>` : ''}</li>`
  })}</ul></section>`)}</div>`
}

export function page(p: PageProps) {
  const shell = p.appearance.theme.shell
  const nav = navBlock(p.nav, p.admin)
  const cov = p.coverage
  return html`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${p.title} · Hermeneut</title>
<link rel="stylesheet" href="/static/vendor/autocomplete-theme-classic.min.css"><link rel="stylesheet" href="/static/app.css"><link rel="stylesheet" href="/theme.css?t=${p.appearance.theme.id}&amp;d=${p.appearance.density}">
<meta name="htmx-config" content='{"includeIndicatorStyles":false,"allowEval":false,"allowScriptTags":false}'>
<script src="/static/htmx.js" defer></script><script src="/static/vendor/autocomplete-js.min.js" defer></script><script src="/static/app.js" defer></script>
${p.csrf ? html`<meta name="csrf-token" content="${p.csrf}">` : ''}
</head>
<body class="shell-${shell} density-${p.appearance.density}" hx-headers='${raw(JSON.stringify({ 'X-CSRF-Token': p.csrf ?? '' }).replace(/'/g, '&#39;'))}'>
<a class="skip" href="#main">Skip to content</a>
<header class="topbar">
  <a class="brand" href="/"><span class="mark" aria-hidden="true">H</span>Hermeneut</a>
  <div id="quick-search" class="quick-search"></div>
  <nav class="primary" aria-label="Primary"><a href="/search">Search</a><a href="/views">Views</a><a href="/sources">Sources</a><a href="/appearance">Appearance</a></nav>
  ${cov ? html`<a class="coverage" href="/sources" title="Source coverage">${cov.total} sources${cov.stale ? html` · <span class="badge warn">${cov.stale} stale</span>` : ''}${cov.failed ? html` · <span class="badge bad">${cov.failed} unavailable</span>` : ''}</a>` : ''}
  ${p.who ? html`<span class="who">${p.who} (${p.role})</span>` : ''}
</header>
<div class="layout">
${shell === 'library'
    ? html`<button class="nav-toggle secondary" type="button" data-toggle-nav aria-controls="sidenav" aria-expanded="false">Browse navigation</button><nav id="sidenav" class="sidenav" aria-label="Library navigation">${nav}</nav>`
    : html`<details class="navwrap"><summary>Browse projects, sources and views</summary><nav id="sidenav" class="sidenav" aria-label="Library navigation">${nav}</nav></details>`}
<main id="main" tabindex="-1">
${p.flash ? html`<div class="notice ${p.flash.kind}" role="status">${p.flash.text}</div>` : ''}
${p.body}
</main>
</div>
</body></html>`
}

// --- result templates ----------------------------------------------------------------------
export interface ResultProps { items: SearchItem[]; sourceLabels: Record<string, string>; projectLabels: Record<string, string>; soleSources?: Set<string>; staleSpan?: string }
// "Project / source", or just the project when it has a single source (the source level adds nothing).
const where = (r: SearchItem, p: ResultProps) => p.soleSources?.has(r.source) ? html`${p.projectLabels[r.project] ?? r.project}` : html`${p.projectLabels[r.project] ?? r.project} / ${p.sourceLabels[r.source] ?? r.source}`
// Folder documents show when the file last changed; Git documents (no per-file time) show when they were last read.
const changed = (r: SearchItem, p: ResultProps) => r.last_changed ? html`changed ${timeAgo(r.last_changed)}${r.stale ? html` ${staleBadge(p.staleSpan)}` : ''}` : html`observed ${timeAgo(r.observed_at)}`
const origin = (r: SearchItem, p: ResultProps) => html`<span class="origin">${where(r, p)} / <code>${r.path}</code> · rev ${shortRev(r.revision ?? r.hash)} · ${changed(r, p)}${r.unstable ? html` · <span class="badge warn">unstable</span>` : ''}</span>`
const titleOf = (r: SearchItem) => html`<a class="result-title" href="/documents/${r.id}">${r.title}</a>${r.title_origin === 'filename' ? html` <span class="badge" title="No title in source; showing filename">filename</span>` : ''}`
const tagsOf = (r: SearchItem) => html`${r.tags.map(t => html`<span class="tag">#${t}</span>`)}${r.categories.map(c => html`<span class="tag">${c}</span>`)}`
const dateOf = (r: SearchItem) => r.dates.length ? html` <span class="small muted">${r.dates.map((d: any) => `${d.key}: ${d.raw}`).join(', ')}</span>` : ''

export const RESULT_TEMPLATES: Record<string, (p: ResultProps) => H> = {
  list: p => html`<ul class="results list">${p.items.map(r => html`<li>${titleOf(r)}<div>${origin(r, p)}</div><p class="snippet">${raw(r.snippet)}</p><div>${tagsOf(r)}${dateOf(r)}</div></li>`)}</ul>`,
  cards: p => html`<ul class="results cards">${p.items.map(r => html`<li>${titleOf(r)}<p class="snippet">${raw(r.snippet)}</p><div>${tagsOf(r)}</div><div>${origin(r, p)}</div></li>`)}</ul>`,
  table: p => html`<div class="table-wrap"><table class="results-table"><caption class="muted small">Results</caption><thead><tr><th scope="col">Title</th><th scope="col">Project / source</th><th scope="col">Path</th><th scope="col">Tags</th><th scope="col">Native dates</th><th scope="col">Changed</th></tr></thead>
    <tbody>${p.items.map(r => html`<tr><td>${titleOf(r)}</td><td>${where(r, p)}</td><td><code>${r.path}</code></td><td>${tagsOf(r)}</td><td>${r.dates.map((d: any) => `${d.key}: ${d.raw}`).join(', ')}</td><td class="small">${r.last_changed ? html`${timeAgo(r.last_changed)}${r.stale ? html` ${staleBadge(p.staleSpan)}` : ''}` : '—'}</td></tr>`)}</tbody></table></div>`,
}

export function grouped(items: SearchItem[], by: string, render: (items: SearchItem[]) => H, labels: { project: Record<string, string>; source: Record<string, string> }) {
  if (by === 'none') return render(items)
  const groups = new Map<string, SearchItem[]>()
  for (const it of items) {
    const keys = by === 'project' ? [labels.project[it.project] ?? it.project] : by === 'source' ? [labels.source[it.source] ?? it.source]
      : by === 'tag' ? (it.tags.length ? it.tags : ['(unspecified)']) : (it.categories.length ? it.categories : ['(unspecified)'])
    for (const k of keys) { if (!groups.has(k)) groups.set(k, []); groups.get(k)!.push(it) }
  }
  return html`${[...groups.entries()].map(([k, v]) => html`<h3 class="group-heading">${k} <span class="count muted small">${v.length} on this page</span></h3>${render(v)}`)}`
}

export function diffView(patch: string) {
  const lines = patch.split('\n').slice(2) // drop file headers
  return html`<pre class="diff" aria-label="Changes">${lines.map(l => html`<span class="${l.startsWith('+') ? 'add' : l.startsWith('-') ? 'del' : l.startsWith('@@') ? 'hunk' : ''}">${l}</span>\n`)}</pre>`
}
