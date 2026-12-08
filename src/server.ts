// Web process. Binds to loopback by default; Tailscale Serve (or another verified proxy) fronts it.
import { serve } from '@hono/node-server'
import { createApp } from './app.ts'
import { runtime, env } from './runtime.ts'
import { startWorker, drain } from './worker.ts'
import { workerHeartbeat, queueAge } from './jobs.ts'
import { purgeUnconfigured } from './indexer.ts'

const { ctx, themes, csrfSecret } = runtime()
const authMode = env('HERMENEUT_AUTH_MODE', 'tailscale') as 'tailscale' | 'dev' | 'test'
if (authMode === 'test' && !ctx.testMode) throw new Error('HERMENEUT_AUTH_MODE=test requires HERMENEUT_TEST_MODE=1')
if (authMode === 'tailscale' && env('HERMENEUT_TRUSTED_PROXY', '') !== 'tailscale-serve') throw new Error('tailscale auth requires HERMENEUT_TRUSTED_PROXY=tailscale-serve and a loopback-only bind')
const host = env('HERMENEUT_HOST', '127.0.0.1')
if (authMode !== 'test' && !['127.0.0.1', '::1', 'localhost'].includes(host)) throw new Error('Identity headers are only trusted on a loopback bind; set HERMENEUT_HOST=127.0.0.1')
const embedded = env('HERMENEUT_EMBEDDED_WORKER', '0') === '1'
let running = false
const kick = embedded ? () => { if (running) return; running = true; setImmediate(async () => { try { await drain(ctx) } finally { running = false } }) } : undefined
const app = createApp(ctx, {
  authMode, csrfSecret, themes, buildSha: env('HERMENEUT_BUILD_SHA', ''), devIdentity: process.env.HERMENEUT_DEV_IDENTITY, kick,
  workerStatus: () => ({ heartbeat: workerHeartbeat(ctx.db)?.heartbeat ?? null, queue_age_ms: queueAge(ctx.db) }),
})
if (embedded) startWorker(ctx)
// Pick up edits to sources.yaml/views.yaml (the embedded worker's tick also does this).
else setInterval(() => { try { if (ctx.config.reload()) purgeUnconfigured(ctx) } catch (e: any) { console.error(JSON.stringify({ level: 'error', msg: 'config reload failed', error: String(e?.message ?? e).slice(0, 200) })) } }, 5000).unref()
const port = Number(env('HERMENEUT_PORT', '3000'))
serve({ fetch: app.fetch, hostname: host, port }, info => console.log(JSON.stringify({ level: 'info', msg: 'listening', host, port: info.port, auth: authMode, embedded_worker: embedded })))
