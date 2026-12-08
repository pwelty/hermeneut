// Type-ahead (quick search): completion of the word being typed, typo tolerance, title-first ranking, marked
// snippets, lenient mid-typing parsing and the same source isolation as search.
import test from 'node:test'
import assert from 'node:assert/strict'
import { makeFixture, scanAll } from './fixtures.ts'
import { editDistance, snippetParts, matcher, parseQuery } from '../src/search.ts'

const E = 'editor@example.test'

test('type-ahead helpers: bounded edit distance with swaps, snippets mark matched words', () => {
  assert.equal(editDistance('kitten', 'kitten', 1), 0)
  assert.equal(editDistance('instal', 'install', 1), 1)
  assert.equal(editDistance('teh', 'the', 1), 1) // a swap counts once
  assert.equal(editDistance('setup', 'sunset', 1), 2)
  const parts = snippetParts('One two three. The zebra-stripe output is checked here.', matcher(parseQuery('zebra')))
  assert.deepEqual(parts.filter(p => p.m).map(p => p.t), ['zebra'])
  assert.ok(parts.map(p => p.t).join('').includes('zebra-stripe output'))
})

test('quick search: completes the last word, tolerates typos, puts title matches first, isolates sources', async t => {
  const f = makeFixture(); t.after(f.cleanup)
  await scanAll(f.ctx)
  const s = async (q: string, who = E) => { const r = await f.get('/search/suggest?q=' + encodeURIComponent(q), who); assert.equal(r.status, 200); return r.json() as Promise<any> }
  const paths = (r: any) => r.documents.map((d: any) => d.path)
  // the word still being typed matches the words it could become
  const partial = await s('runbo')
  assert.ok(paths(partial).includes('docs/setup.md'))
  assert.equal(partial.page_query, 'runbo*')
  assert.ok(partial.documents.find((d: any) => d.path === 'docs/setup.md').snippet.some((p: any) => p.m && p.t === 'runbook'))
  // a finished word (followed by a space) is not completed
  assert.equal((await s('runbo ')).documents.length, 0)
  // typos: one in a 4–7 letter word, in a finished word and in the word being typed
  const typo = await s('runbok ')
  assert.ok(paths(typo).includes('docs/setup.md'))
  assert.deepEqual(typo.corrections, [{ from: 'runbok', to: ['runbook'] }])
  assert.ok(paths(await s('isntall')).includes('docs/setup.md'))
  // words in the title rank first, with the title marked
  const setup = await s('setup gui')
  assert.equal(paths(setup)[0], 'docs/setup.md')
  assert.deepEqual(setup.documents[0].title.filter((p: any) => p.m).map((p: any) => p.t), ['Setup', 'guide'])
  // tags and projects that start with the last word
  assert.ok((await s('proced')).tags.some((x: any) => x.value.toLowerCase() === 'procedure'))
  assert.ok((await s('alph')).projects.some((x: any) => x.id === 'alpha'))
  // mid-typing states the full grammar rejects don't error
  for (const q of ['"how to', 'deploy -', 'deploy OR', '(setup', '']) assert.ok(Array.isArray((await s(q)).documents), q)
  // hostile text arrives as plain parts, never markup
  assert.ok(!JSON.stringify(await s('hostile')).includes('<script'))
  // the same source permissions as search
  const O = 'outsider@example.test' // read grant on beta-git only
  const out = await s('deploy', O)
  assert.ok(out.documents.every((d: any) => !d.where.toLowerCase().includes('alpha')))
  assert.equal((await s('alph', O)).projects.length, 0)
  assert.equal((await s('onboard', O)).tags.length, 0)
  assert.equal((await s('onboard')).tags.length, 1)
})

test('search page: a query that finds nothing is retried with the nearest spellings, and says so', async t => {
  const f = makeFixture(); t.after(f.cleanup)
  await scanAll(f.ctx)
  const html = await (await f.get('/search?q=' + encodeURIComponent('zebra runbok'), E)).text()
  assert.match(html, /No exact matches for <strong>runbok<\/strong>\. Showing results for <strong>runbook<\/strong>/)
  assert.match(html, /1 matching document/)
  // the agent API keeps exact semantics
  assert.equal((await (await f.get('/api/v1/search?q=runbok', E)).json()).total, 0)
})
