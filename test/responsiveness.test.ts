// The web process keeps answering while the worker runs: jobs yield to the event loop, and stalls are measured.
import test from 'node:test'
import assert from 'node:assert/strict'
import { makeFixture } from './fixtures.ts'
import { enqueue } from '../src/jobs.ts'
import { drain } from '../src/worker.ts'
import { worstStallMs } from '../src/metrics.ts'

test('worker: other work runs between jobs instead of after all of them', async t => {
  const f = makeFixture(); t.after(f.cleanup)
  // Jobs that finish without any I/O of their own, like a run of folder scans.
  for (let i = 0; i < 5; i++) enqueue(f.ctx.db, 'no-such-kind', {}, `noop:${i}`)
  let ran = 0, stop = false
  const tick = () => { if (stop) return; ran++; setImmediate(tick) }
  setImmediate(tick)
  assert.equal(await drain(f.ctx), 5)
  stop = true
  assert.ok(ran >= 4, `event loop got ${ran} turns during 5 jobs`)
})

test('metrics: the event-loop stall gauge reports a recent block', async () => {
  await new Promise(r => setTimeout(r, 120))
  const t0 = performance.now(); while (performance.now() - t0 < 300) { /* block the event loop */ }
  await new Promise(r => setTimeout(r, 120))
  const ms = worstStallMs()
  assert.ok(ms >= 200 && ms < 2000, `worst stall ${ms} ms`)
})
