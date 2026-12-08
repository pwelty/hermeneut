// Machine metrics: bearer-only, independent of sign-in, bounded labels, no private data.
import test from 'node:test'
import assert from 'node:assert/strict'
import { writeFileSync, mkdtempSync, utimesSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { makeFixture, scanAll } from './fixtures.ts'

test('metrics: 404 without a token file, 401 without the right bearer, Prometheus text with the right one', async t => {
  const f = makeFixture(); t.after(f.cleanup)
  await scanAll(f.ctx)
  const dir = mkdtempSync(join(tmpdir(), 'hermeneut-metrics-'))
  const prev = { token: process.env.HERMENEUT_METRICS_TOKEN_FILE, stamp: process.env.HERMENEUT_MIRROR_STAMP }
  const restore = (k: string, v?: string) => { if (v === undefined) delete process.env[k]; else process.env[k] = v }
  t.after(() => { restore('HERMENEUT_METRICS_TOKEN_FILE', prev.token); restore('HERMENEUT_MIRROR_STAMP', prev.stamp) })

  delete process.env.HERMENEUT_METRICS_TOKEN_FILE
  assert.equal((await f.app.request('/metrics')).status, 404)

  const tokenFile = join(dir, 'token'); writeFileSync(tokenFile, 'secret-metrics-token\n')
  const stamp = join(dir, '.last-sync'); writeFileSync(stamp, 'x'); const past = new Date(Date.now() - 90_000); utimesSync(stamp, past, past)
  process.env.HERMENEUT_METRICS_TOKEN_FILE = tokenFile
  process.env.HERMENEUT_MIRROR_STAMP = stamp
  assert.equal((await f.app.request('/metrics')).status, 401)
  assert.equal((await f.app.request('/metrics', { headers: { Authorization: 'Bearer wrong' } })).status, 401)
  // A signed-in person is not enough: metrics are for machines.
  assert.equal((await f.get('/metrics', 'admin@example.test')).status, 401)

  const r = await f.app.request('/metrics', { headers: { Authorization: 'Bearer secret-metrics-token' } })
  assert.equal(r.status, 200)
  assert.match(r.headers.get('content-type') ?? '', /^text\/plain; version=0\.0\.4/)
  const body = await r.text()
  assert.match(body, /^hermeneut_build_info\{sha="test-sha"\} 1$/m)
  assert.match(body, /^hermeneut_database_up 1$/m)
  assert.match(body, /^hermeneut_sources\{status="fresh"\} [1-9]\d*$/m)
  assert.match(body, /^hermeneut_documents [1-9]\d*$/m)
  assert.match(body, /^hermeneut_worker_heartbeat_age_seconds -?\d/m)
  const mirror = Number(/^hermeneut_mirror_last_sync_age_seconds (\S+)$/m.exec(body)?.[1])
  assert.ok(mirror >= 89 && mirror < 120, `mirror age ${mirror}`)
  assert.match(body, /^hermeneut_http_responses_total\{class="4xx"\} [1-9]\d*$/m)
  // Bounded labels only: no source ids, paths or identities.
  for (const line of body.split('\n').filter(l => l && !l.startsWith('#'))) assert.match(line, /^hermeneut_[a-z_]+(\{(sha|status|class)="[^"]*"\})? -?[\d.e+]+$/, line)
  assert.doesNotMatch(body, /example\.test|alpha|beta|\.md/)
})
