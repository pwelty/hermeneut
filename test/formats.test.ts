// A04 per-format tags: Markdown frontmatter, HTML keywords meta, plain-text header block. Plain text read and rendered faithfully.
import test from 'node:test'
import assert from 'node:assert/strict'
import { parseSource, renderDocument, mediaFor, splitTextHeaders } from '../src/parse.ts'
import { parseSourcesConfig } from '../src/config.ts'
import type { Metadata } from '../src/config.ts'

const META: Metadata = { markdown_frontmatter: true, title_key: 'title', tags_key: 'tags', categories_key: 'categories', date_keys: ['date'], html_meta: { tags: 'keywords' }, html_meta_delimiter: ',', text_headers: true }
const none = { document: () => null, asset: () => null }

test('A04 .txt is a document format', () => {
  assert.equal(mediaFor('notes/todo.txt'), 'text')
  assert.equal(mediaFor('README.TXT'), 'text')
  assert.equal(mediaFor('data.csv'), null)
})

test('A04 Markdown tags come from frontmatter', () => {
  const p = parseSource('a.md', '---\ntags: [alpha, beta]\n---\n# Hello\n', META)
  assert.deepEqual(p.tags, ['alpha', 'beta'])
})

test('A04 HTML tags come from <meta name="keywords">, split on the configured delimiter', () => {
  const doc = '<html><head><title>T</title><meta name="keywords" content="alpha, beta ,, gamma"></head><body>x</body></html>'
  assert.deepEqual(parseSource('a.html', doc, META).tags, ['alpha', 'beta', 'gamma'])
  // Without a delimiter each meta element stays exactly one value (the previous, still-default behaviour).
  assert.deepEqual(parseSource('a.html', doc, { ...META, html_meta_delimiter: undefined }).tags, ['alpha, beta ,, gamma'])
  // No mapping, no tags: nothing is guessed from other meta names.
  assert.deepEqual(parseSource('a.html', doc, { ...META, html_meta: {} }).tags, [])
})

test('A04 plain-text tags come from a Tags: line in the header block at the top', () => {
  const txt = 'Title: Grocery plan\nTags: home, errands\nDate: 2026-11-20\n\nBuy milk.\nTags: not-a-tag, because this is body text\n'
  const p = parseSource('notes/plan.txt', txt, META)
  assert.deepEqual(p.tags, ['home', 'errands'])
  assert.equal(p.title, 'Grocery plan'); assert.equal(p.titleOrigin, 'text-header')
  assert.deepEqual(p.dates, [{ key: 'date', raw: '2026-11-20', iso: '2026-11-20' }])
  assert.match(p.text, /Buy milk/); assert.doesNotMatch(p.text, /errands/)
  // Key match is case-insensitive.
  assert.deepEqual(parseSource('a.txt', 'TAGS: one\n\nbody', META).tags, ['one'])
})

test('A04 plain text without a header block has no tags and a filename title', () => {
  for (const txt of [
    'Just some notes.\nTags: later\n',                // first line is prose
    'Note: buy milk\nand eggs too\n',                 // "Word:" line followed by prose, no blank line
    'Tags: lonely',                                    // a single line with no body is not a header block
    '\nTags: a\n\nbody',                               // header block must start on line 1
  ]) {
    const p = parseSource('n.txt', txt, META)
    assert.deepEqual(p.tags, [], JSON.stringify(txt)); assert.equal(p.titleOrigin, 'filename')
  }
  assert.deepEqual(parseSource('n.txt', 'Tags: a\n\nbody', { ...META, text_headers: false }).tags, [])
  assert.deepEqual(splitTextHeaders('Tags: a, b\n\nbody').headers, [{ key: 'Tags', value: 'a, b' }])
})

test('A07 plain text renders exactly as written, escaped', () => {
  const html = renderDocument('n.txt', 'Tags: x\n\n<script>alert(1)</script> & more', none)
  assert.equal(html, '<pre class="plain-text">Tags: x\n\n&lt;script&gt;alert(1)&lt;/script&gt; &amp; more</pre>')
})

test('A01 config accepts text format, html_meta_delimiter and text_headers; rejects odd delimiters', () => {
  const yaml = (extra: string) => `schema_version: 1
workspace: w
projects:
  - id: p
    label: P
    sources:
      - id: s
        label: S
        kind: folder
        root: /tmp
        include: ['*.txt']
        formats: [markdown, html, text]
        metadata:
          html_meta: {tags: keywords}
${extra}
`
  const c = parseSourcesConfig(yaml("          html_meta_delimiter: ','\n          text_headers: true"), 'x.yaml', { testMode: true })
  const s = c.sources[0]
  assert.deepEqual(s.formats, ['markdown', 'html', 'text'])
  assert.equal(s.metadata.html_meta_delimiter, ','); assert.equal(s.metadata.text_headers, true)
  assert.throws(() => parseSourcesConfig(yaml("          html_meta_delimiter: 'and'"), 'x.yaml', { testMode: true }))
})
