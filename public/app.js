// Small progressive enhancements. Everything works without JavaScript except live previews.
(function () {
  'use strict'
  document.addEventListener('click', function (e) {
    var t = e.target.closest('[data-toggle-nav]')
    if (t) { var nav = document.getElementById('sidenav'); var open = nav.classList.toggle('open'); t.setAttribute('aria-expanded', String(open)) }
  })
  // Dirty-buffer guard for the editor.
  var dirty = false
  document.addEventListener('input', function (e) { if (e.target.matches('textarea.source')) { dirty = e.target.value !== e.target.defaultValue; var s = document.getElementById('dirty-state'); if (s) s.textContent = dirty ? 'Unsaved changes' : '' } })
  window.addEventListener('beforeunload', function (e) { if (dirty) { e.preventDefault(); e.returnValue = '' } })
  document.addEventListener('submit', function (e) { if (e.target.matches('form.editor') && e.submitter && e.submitter.value === 'save') dirty = false })
  // Appearance live preview: update CSS variables as tokens change (not saved until submitted).
  document.addEventListener('input', function (e) {
    var el = e.target
    if (!el.matches('[data-token]')) return
    var name = el.getAttribute('data-token'), v = el.value, unit = el.getAttribute('data-unit') || ''
    if (el.type === 'color' || /^#/.test(v)) document.documentElement.style.setProperty('--' + name, v)
    else if (name === 'font_size') document.documentElement.style.setProperty('--font-size', v + 'px')
    else if (name === 'line_height') document.documentElement.style.setProperty('--line-height', v)
    else if (name === 'content_width') document.documentElement.style.setProperty('--content-width', v + 'rem')
    else if (name === 'radius') document.documentElement.style.setProperty('--radius', v + 'px')
    else if (name === 'spacing') document.documentElement.style.setProperty('--space', v + 'rem')
    var out = document.querySelector('output[for="' + el.id + '"]'); if (out) out.textContent = v + unit
  })
  // Restore focus to the results heading after htmx swaps search results.
  document.addEventListener('htmx:afterSwap', function (e) { if (e.target.id === 'results-region') { var h = document.getElementById('results-heading'); if (h && document.activeElement === document.body) h.focus() } })
  // Never let a background swap replace a dirty editor buffer.
  document.addEventListener('htmx:beforeSwap', function (e) { if (dirty && e.detail.target && e.detail.target.querySelector && e.detail.target.querySelector('textarea.source')) e.detail.shouldSwap = false })

  // Project context menu (admins): right-click, the keyboard context-menu key, a long-press on touch, or the ⋯ button.
  // It holds an ordinary form, so ignoring is a normal CSRF-protected POST and the server answers with a redirect.
  var menu = null, menuFor = null, returnFocus = null
  function closeMenu() {
    if (!menu) return
    menu.remove(); menu = null
    if (menuFor) menuFor.classList.remove('menu-open')
    menuFor = null
    if (returnFocus && document.contains(returnFocus)) returnFocus.focus()
    returnFocus = null
  }
  function openMenu(row, x, y, opener) {
    closeMenu()
    var id = row.getAttribute('data-project'), label = row.getAttribute('data-project-label') || id
    var csrf = (document.querySelector('meta[name="csrf-token"]') || {}).content || ''
    var link = row.querySelector('a')
    menu = document.createElement('div')
    menu.className = 'ctxmenu'
    menu.setAttribute('role', 'menu')
    menu.setAttribute('aria-label', 'Actions for ' + label)
    var title = document.createElement('div'); title.className = 'ctxmenu-title'; title.textContent = label; menu.appendChild(title)
    var open = document.createElement('a'); open.href = link ? link.href : '#'; open.textContent = 'Show its documents'; open.setAttribute('role', 'menuitem'); menu.appendChild(open)
    var form = document.createElement('form'); form.method = 'post'; form.action = '/projects/' + encodeURIComponent(id) + '/ignore'
    var tok = document.createElement('input'); tok.type = 'hidden'; tok.name = '_csrf'; tok.value = csrf; form.appendChild(tok)
    var btn = document.createElement('button'); btn.type = 'submit'; btn.setAttribute('role', 'menuitem'); btn.textContent = 'Ignore this project'; form.appendChild(btn)
    var hint = document.createElement('div'); hint.className = 'ctxmenu-hint'; hint.textContent = 'Hides it from search. Undo any time from Sources.'; form.appendChild(hint)
    menu.appendChild(form)
    document.body.appendChild(menu)
    row.classList.add('menu-open'); menuFor = row; returnFocus = opener || link
    // Keep the menu on screen (phones especially).
    var r = menu.getBoundingClientRect(), pad = 8
    var left = Math.min(Math.max(pad, x), window.innerWidth - r.width - pad)
    var top = y + r.height + pad > window.innerHeight ? Math.max(pad, y - r.height) : y
    menu.style.left = (left + window.scrollX) + 'px'
    menu.style.top = (top + window.scrollY) + 'px'
    open.focus()
  }
  function rowAt(el) { return el && el.closest ? el.closest('li[data-project]') : null }
  document.addEventListener('contextmenu', function (e) {
    var row = rowAt(e.target)
    if (!row) return
    e.preventDefault()
    var x = e.clientX, y = e.clientY
    if (!x && !y) { var b = row.getBoundingClientRect(); x = b.left + 16; y = b.bottom } // keyboard-invoked
    openMenu(row, x, y)
  })
  document.addEventListener('click', function (e) {
    var b = e.target.closest('[data-project-menu]')
    if (b) { e.preventDefault(); var r = b.getBoundingClientRect(); if (menuFor === rowAt(b)) closeMenu(); else openMenu(rowAt(b), r.right - 200, r.bottom + 4, b); return }
    if (menu && !menu.contains(e.target)) closeMenu()
  })
  // Long-press for touch screens, where there is no right-click. A small move cancels it (that's a scroll).
  var press = null, suppressClick = false
  document.addEventListener('touchstart', function (e) {
    var row = rowAt(e.target)
    if (!row || e.target.closest('[data-project-menu]') || e.touches.length !== 1) return
    var t = e.touches[0], sx = t.clientX, sy = t.clientY
    press = { sx: sx, sy: sy, timer: setTimeout(function () { press = null; suppressClick = true; if (navigator.vibrate) navigator.vibrate(10); openMenu(row, sx, sy + 12) }, 500) }
  }, { passive: true })
  document.addEventListener('touchmove', function (e) {
    if (!press) return
    var t = e.touches[0]
    if (Math.abs(t.clientX - press.sx) > 10 || Math.abs(t.clientY - press.sy) > 10) { clearTimeout(press.timer); press = null }
  }, { passive: true })
  document.addEventListener('touchend', function () { if (press) { clearTimeout(press.timer); press = null } })
  document.addEventListener('click', function (e) { if (suppressClick) { suppressClick = false; if (rowAt(e.target)) { e.preventDefault(); e.stopPropagation() } } }, true)
  document.addEventListener('keydown', function (e) {
    if (!menu) return
    var items = Array.prototype.slice.call(menu.querySelectorAll('[role="menuitem"]')), i = items.indexOf(document.activeElement)
    if (e.key === 'Escape') { e.preventDefault(); closeMenu() }
    else if (e.key === 'ArrowDown') { e.preventDefault(); items[(i + 1) % items.length].focus() }
    else if (e.key === 'ArrowUp') { e.preventDefault(); items[(i - 1 + items.length) % items.length].focus() }
    else if (e.key === 'Tab') closeMenu()
  })
  window.addEventListener('resize', closeMenu)
})()

// Quick search: type-ahead results in a ⌘K / Ctrl K box on every page, using Algolia's open-source Autocomplete
// library (MIT, served from /static/vendor) over Hermeneut's own index at /search/suggest. Nothing leaves the server.
// Without JavaScript the box is absent and the Search page works as before.
;(function () {
  'use strict'
  var lib = window['@algolia/autocomplete-js']
  var container = document.getElementById('quick-search')
  if (!lib || !container) return
  var mac = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent)
  var shortcut = mac ? '⌘K' : 'Ctrl K'

  // One request per pause in typing; a newer keystroke cancels the older request.
  var timer = null, inflight = null, cache = {}
  function fetchSuggest(query) {
    if (cache[query]) return Promise.resolve(cache[query])
    return new Promise(function (resolve) {
      clearTimeout(timer)
      timer = setTimeout(function () {
        if (inflight) inflight.abort()
        inflight = new AbortController()
        fetch('/search/suggest?q=' + encodeURIComponent(query), { signal: inflight.signal, credentials: 'same-origin', headers: { Accept: 'application/json' } })
          .then(function (r) { return r.ok ? r.json() : null })
          .then(function (data) { if (data) cache[query] = data; resolve(data) })
          .catch(function () { resolve(null) })
      }, 90)
    })
  }
  function marked(parts, html) { return (parts || []).map(function (p) { return p.m ? html`<mark>${p.t}</mark>` : p.t }) }
  function header(title) { return function (o) { return o.items.length ? o.html`<span class="aa-SourceHeaderTitle">${title}</span><div class="aa-SourceHeaderLine"></div>` : null } }
  var url = function (o) { return o.item.url }
  var go = function (o) { window.location.assign(o.item.url) }

  var ac = lib.autocomplete({
    container: container,
    placeholder: 'Search documents',
    detachedMediaQuery: '',
    openOnFocus: false,
    defaultActiveItemId: 0,
    insights: false,
    translations: { detachedSearchButtonTitle: 'Search (' + shortcut + ')', detachedCancelButtonText: 'Close', clearButtonTitle: 'Clear', submitButtonTitle: 'Search' },
    onSubmit: function (o) {
      var d = o.state.context.data
      window.location.assign(d ? d.all_url : '/search?q=' + encodeURIComponent(o.state.query))
    },
    getSources: function (o) {
      var query = o.query
      if (!query.trim()) { o.setContext({ data: null }); return [] }
      return fetchSuggest(query).then(function (data) {
        o.setContext({ data: data })
        if (!data) return []
        return [
          { sourceId: 'documents', getItems: function () { return data.documents }, getItemUrl: url, onSelect: go,
            templates: {
              header: header('Documents'),
              item: function (p) {
                var it = p.item, html = p.html
                return html`<a class="aa-ItemLink qs-doc" href="${it.url}"><span class="qs-title">${marked(it.title, html)}</span><span class="qs-where">${it.where} · <code>${it.path}</code></span>${it.snippet.length ? html`<span class="qs-snippet">${marked(it.snippet, html)}</span>` : ''}</a>`
              },
            } },
          { sourceId: 'tags', getItems: function () { return data.tags }, getItemUrl: url, onSelect: go,
            templates: { header: header('Tags'), item: function (p) { return p.html`<a class="aa-ItemLink qs-chip" href="${p.item.url}"><span class="tag">#${p.item.value}</span><span class="qs-count">${p.item.n} documents</span></a>` } } },
          { sourceId: 'projects', getItems: function () { return data.projects }, getItemUrl: url, onSelect: go,
            templates: { header: header('Projects'), item: function (p) { return p.html`<a class="aa-ItemLink qs-chip" href="${p.item.url}"><span class="qs-project">${p.item.label}</span><span class="qs-count">all its documents</span></a>` } } },
          { sourceId: 'all', getItems: function () { return [{ url: data.all_url, q: data.page_query }] }, getItemUrl: url, onSelect: go,
            templates: { item: function (p) { return p.html`<a class="aa-ItemLink qs-all" href="${p.item.url}">See every result for <strong>${p.item.q}</strong> on the Search page →</a>` } } },
        ]
      })
    },
    render: function (o, root) {
      var d = o.state.context.data, html = o.html
      var fixes = d && d.corrections && d.corrections.length
        ? html`<div class="qs-note">Including results for ${d.corrections.map(function (k, i) { return html`${i ? ', ' : ''}<strong>${k.to[0]}</strong> (you typed ${k.from})` })}</div>` : ''
      var empty = d && !d.documents.length && !d.tags.length && !d.projects.length ? html`<div class="qs-note">No documents match <strong>${o.state.query}</strong> yet.</div>` : ''
      o.render(html`<div class="aa-PanelLayout aa-Panel--scrollable">${fixes}${empty}${o.children}</div><div class="qs-keys" aria-hidden="true"><span><kbd>↑</kbd><kbd>↓</kbd> move</span><span><kbd>↵</kbd> open</span><span><kbd>esc</kbd> close</span></div>`, root)
    },
  })

  // Show the shortcut on the button, and open the box with ⌘K / Ctrl K, or / when not typing elsewhere.
  var button = container.querySelector('.aa-DetachedSearchButton')
  if (button) { var k = document.createElement('kbd'); k.className = 'qs-shortcut'; k.textContent = shortcut; button.appendChild(k) }
  function open() { var b = container.querySelector('.aa-DetachedSearchButton'); if (b && !document.querySelector('.aa-DetachedOverlay')) b.click() }
  document.addEventListener('keydown', function (e) {
    var typing = /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName) || e.target.isContentEditable
    if ((e.metaKey || e.ctrlKey) && !e.altKey && (e.key === 'k' || e.key === 'K')) { e.preventDefault(); open() }
    else if (e.key === '/' && !typing && !e.metaKey && !e.ctrlKey) { e.preventDefault(); open() }
  })
  window.hermeneutQuickSearch = ac
})()
