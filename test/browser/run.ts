// A21 browser lifecycle against a real server process on a disposable demo workspace.
// Requires Playwright with Chromium (`npm i -D playwright && npx playwright install chromium` locally).
// Writes screenshots and a JSON receipt to var/browser-proof/.
import { createRequire } from 'node:module'
import { spawn, execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import assert from 'node:assert/strict'

const require = createRequire(import.meta.url)
let chromium: any
try { ({ chromium } = require('playwright')) } catch { console.log('SKIP: playwright is not installed'); process.exit(0) }

const out = resolve('var/browser-proof'); mkdirSync(out, { recursive: true })
const demo = resolve('var/browser-demo')
rmSync(demo, { recursive: true, force: true })
const port = 3100 + Math.floor(Math.random() * 500)
const env = { ...process.env, HERMENEUT_DEMO_DIR: demo, HERMENEUT_PORT: String(port), NODE_NO_WARNINGS: '1' }
execFileSync(process.execPath, ['scripts/demo.ts', '--setup'], { env, stdio: 'ignore' })
const server = spawn(process.execPath, ['scripts/demo.ts'], { env, stdio: ['ignore', 'ignore', 'inherit'], detached: true })
const base = `http://127.0.0.1:${port}`
const receipt: any = { started: new Date().toISOString(), base, checks: [] as string[], console_errors: [] as string[], failed_requests: [] as string[] }
const ok = (name: string) => { receipt.checks.push(name); console.log('ok', name) }

async function waitUp() { for (let i = 0; i < 100; i++) { try { if ((await fetch(base + '/health/ready')).ok) return } catch { } await new Promise(r => setTimeout(r, 100)) } throw new Error('server did not start') }
const browser = await chromium.launch()
try {
  await waitUp()
  const shot = async (page: any, name: string) => page.screenshot({ path: join(out, name + '.png'), fullPage: true })
  const watch = (page: any) => {
    page.on('console', (m: any) => { if (m.type() === 'error') receipt.console_errors.push(m.text()) })
    page.on('pageerror', (e: any) => receipt.console_errors.push(String(e)))
    page.on('requestfailed', (r: any) => receipt.failed_requests.push(r.url()))
  }
  for (const [theme, label] of [['library-light', 'library'], ['reading-dark', 'reading']]) {
    for (const vp of [{ width: 1280, height: 900, name: 'desktop' }, { width: 390, height: 844, name: '390' }]) {
      const ctx = await browser.newContext({ viewport: { width: vp.width, height: vp.height }, deviceScaleFactor: 2 })
      const page = await ctx.newPage(); watch(page)
      await page.goto(base + '/appearance')
      await page.selectOption('select[name=theme]', theme)
      await Promise.all([page.waitForNavigation(), page.click('form[action="/preferences"] button')])
      await page.goto(base + '/search?q=' + encodeURIComponent('"how to" OR runbook'))
      assert.equal(await page.evaluate(() => document.body.className.split(' ')[0]), `shell-${label}`)
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
      assert.ok(overflow <= 0, `no horizontal page overflow (${theme} ${vp.name}: ${overflow}px)`)
      await shot(page, `search-${theme}-${vp.name}`)
      await page.click('.results a.result-title >> nth=0')
      await page.waitForSelector('article.doc')
      const docOverflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
      assert.ok(docOverflow <= 0, `document page fits (${theme} ${vp.name}: ${docOverflow}px)`)
      await shot(page, `document-${theme}-${vp.name}`)
      await page.goBack(); await page.waitForSelector('#results-region')
      assert.match(page.url(), /q=/)
      ok(`${theme} ${vp.name}: shell, search, document, back`)
      await ctx.close()
    }
  }
  // keyboard: skip link and visible focus
  {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } }); const page = await ctx.newPage(); watch(page)
    await page.goto(base + '/search')
    await page.keyboard.press('Tab')
    assert.equal(await page.evaluate(() => document.activeElement?.textContent), 'Skip to content')
    await page.keyboard.press('Enter')
    assert.equal(await page.evaluate(() => location.hash), '#main')
    await page.focus('#q'); await page.keyboard.type('garden')
    await page.waitForFunction(() => /garden/.test(location.search), null, { timeout: 5000 })
    const outline = await page.evaluate(() => getComputedStyle(document.activeElement!).outlineStyle)
    assert.notEqual(outline, 'none')
    ok('keyboard skip link, focus outline and debounced live search updating the URL')
    // delayed/superseded search responses never replace newer results
    let n = 0
    await page.route('**/search?*', async (route: any) => { const i = ++n; if (i === 1) await new Promise(r => setTimeout(r, 1200)); await route.continue() })
    await page.fill('#q', 'watering'); await page.waitForTimeout(350)
    await page.fill('#q', 'pests'); await page.waitForTimeout(1800)
    const heading = await page.textContent('#results-region')
    assert.match(heading!, /Pests/); assert.doesNotMatch(heading!, /Watering runbook/)
    await page.unroute('**/search?*')
    ok('superseded slow search response does not replace newer results')
    await ctx.close()
  }
  // no-JS basic path: browse, search, read and save
  {
    const ctx = await browser.newContext({ javaScriptEnabled: false }); const page = await ctx.newPage()
    await page.goto(base + '/search'); await page.fill('#q', 'watering'); await Promise.all([page.waitForNavigation(), page.click('form.search-form button[type=submit]')])
    assert.match(await page.textContent('#results-region') ?? '', /Watering runbook/)
    await page.click('text=Watering runbook'); await page.waitForSelector('article.doc')
    await page.click('text=Edit source')
    const v = await page.inputValue('textarea#content')
    await page.fill('textarea#content', v.replace('twice a week', 'three times a week'))
    await page.fill('#commit_message', 'No-JS edit from browser test')
    await Promise.all([page.waitForNavigation(), page.click('button[value=save]')])
    for (let i = 0; i < 30 && !/Pushed to a review branch/.test(await page.textContent('main') ?? ''); i++) { await page.waitForTimeout(500); await page.reload() }
    const text = await page.textContent('main')
    assert.match(text!, /Pushed to a review branch/)
    const branch = /hermeneut\/op_[0-9a-f-]+/.exec(text!)![0]
    const remoteText = execFileSync('git', ['--git-dir', join(demo, 'remotes/garden.git'), 'show', `${branch}:care/watering.md`], { encoding: 'utf8' })
    assert.match(remoteText, /three times a week/)
    receipt.no_js_review_branch = branch
    await shot(page, 'receipt-review-branch')
    ok('no-JS browse/search/read/edit with remote readback on the review branch')
    await ctx.close()
  }
  // enhanced edit: dirty buffer guard, preview/diff, direct save, remote readback, then a failed (stale) save
  {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 2 }); const page = await ctx.newPage(); watch(page)
    await page.goto(base + '/search?q=' + encodeURIComponent('"Product requirements"'))
    await page.click('.results a.result-title >> nth=0'); await page.click('text=Edit source')
    const original = await page.inputValue('textarea#content')
    await page.fill('textarea#content', original.replace('## Purpose', '## Purpose\n\nEdited in the browser acceptance run.'))
    await page.locator('textarea#content').dispatchEvent('input')
    assert.match(await page.textContent('#dirty-state') ?? '', /Unsaved/)
    let dialog = false
    page.once('dialog', async (d: any) => { dialog = d.type() === 'beforeunload'; await d.dismiss() })
    await page.click('a.brand').catch(() => {})
    await page.waitForTimeout(300)
    assert.ok(dialog, 'navigation with a dirty buffer is warned')
    assert.match(page.url(), /\/edit$/)
    await page.click('button[value=preview]'); await page.waitForSelector('#preview .diff')
    assert.match(await page.textContent('#preview .diff') ?? '', /\+Edited in the browser acceptance run\./)
    await shot(page, 'editor-preview')
    await Promise.all([page.waitForURL(/\/operations\//), page.click('button[value=save]')])
    for (let i = 0; i < 30 && !/Saved to source and indexed/.test(await page.textContent('main') ?? ''); i++) { await page.waitForTimeout(500); await page.reload() }
    assert.match(await page.textContent('main') ?? '', /Saved to source and indexed/)
    const remote = execFileSync('git', ['--git-dir', join(demo, 'remotes/hermeneut.git'), 'show', 'main:SPEC.md'], { encoding: 'utf8' })
    assert.match(remote, /Edited in the browser acceptance run\./)
    receipt.direct_commit = execFileSync('git', ['--git-dir', join(demo, 'remotes/hermeneut.git'), 'rev-parse', 'main'], { encoding: 'utf8' }).trim()
    await shot(page, 'receipt-direct')
    ok('dirty-buffer warning, preview diff, direct save, receipt and remote readback')
    // failed save: open editor, someone else pushes, saving again shows a conflict with the buffer preserved
    await page.goto(base + '/search?q=' + encodeURIComponent('"Product requirements"'))
    await page.click('.results a.result-title >> nth=0'); await page.click('text=Edit source')
    const work = join(demo, 'work', 'other'); rmSync(work, { recursive: true, force: true })
    execFileSync('git', ['clone', '-q', '-b', 'main', join(demo, 'remotes/hermeneut.git'), work])
    execFileSync('sh', ['-c', `cd ${work} && printf '\\nConcurrent edit.\\n' >> SPEC.md && git -c user.name=x -c user.email=x@example.invalid commit -qam concurrent && git push -q origin HEAD:main`])
    const mine = (await page.inputValue('textarea#content')) + '\nMy conflicting edit.\n'
    await page.fill('textarea#content', mine)
    await Promise.all([page.waitForURL(/\/operations\//), page.click('button[value=save]')])
    for (let i = 0; i < 30 && !/Conflict/.test(await page.textContent('main') ?? ''); i++) { await page.waitForTimeout(500); await page.reload() }
    assert.match(await page.textContent('main') ?? '', /Reload the current version and reapply my text/)
    await shot(page, 'conflict')
    await page.click('text=Reload the current version and reapply my text')
    assert.match(await page.inputValue('textarea#content'), /My conflicting edit\./)
    ok('failed save shows conflict with base/current/submitted and preserves the draft for reapply')
    await ctx.close()
  }
  // htmx logs the deliberate cancellation of the superseded search request; those are expected, not failures.
  receipt.expected_abort_messages = receipt.console_errors.filter((m: string) => /^htmx:(sendAbort|afterRequest)/.test(m))
  receipt.console_errors = receipt.console_errors.filter((m: string) => !/^htmx:(sendAbort|afterRequest)/.test(m))
  assert.deepEqual(receipt.console_errors, [], 'no console errors')
  receipt.finished = new Date().toISOString()
  receipt.app_revision = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
  writeFileSync(join(out, 'receipt.json'), JSON.stringify(receipt, null, 2))
  console.log(`browser acceptance passed: ${receipt.checks.length} checks; screenshots in ${out}`)
} finally {
  await browser.close()
  try { process.kill(-server.pid!, 'SIGTERM') } catch { server.kill() } // demo.ts and its server child
}
process.exit(0)
