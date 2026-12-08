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
