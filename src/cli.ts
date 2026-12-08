// Operator CLI: worker, scans, rebuild, config validation, migration and identity administration.
// Usage: node src/cli.ts <command> [...]; see README "Commands".
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { parseSourcesConfig, parseViewsConfig, ConfigError } from './config.ts'
import { loadThemes } from './ui/theme.ts'
import { bootstrap, memberAdd, memberRemove, grantSet, grantRemove, tokenIssue, tokenRevoke, tokenList, principalForIdentity, type Scope } from './auth.ts'

const [cmd, ...rest] = process.argv.slice(2)
function flags(args: string[]) {
  const out: Record<string, string | true> = {}, pos: string[] = []
  for (let i = 0; i < args.length; i++) { const a = args[i]; if (a.startsWith('--')) { const k = a.slice(2); if (args[i + 1] && !args[i + 1].startsWith('--')) out[k] = args[++i]; else out[k] = true } else pos.push(a) }
  return { f: out, pos }
}
const need = (f: Record<string, any>, k: string) => { if (typeof f[k] !== 'string') { console.error(`--${k} is required`); process.exit(2) } return f[k] as string }
const print = (o: unknown) => console.log(JSON.stringify(o, null, 2))

async function main() {
  if (cmd === 'config:validate') {
    const dir = resolve(process.env.HERMENEUT_CONFIG_DIR ?? 'config')
    const themes = [...loadThemes().keys()]
    const files = rest.length ? rest : [join(dir, 'sources.yaml'), join(dir, 'views.yaml')]
    let ok = true
    for (const f of files) {
      try { const t = readFileSync(f, 'utf8'); if (/views/.test(f)) parseViewsConfig(t, f, themes); else parseSourcesConfig(t, f, { testMode: process.env.HERMENEUT_TEST_MODE === '1' }); console.log(`ok  ${f}`) }
      catch (e: any) { ok = false; console.error(`ERR ${f}\n  ${(e instanceof ConfigError ? e.issues : [e.message]).join('\n  ')}`) }
    }
    process.exit(ok ? 0 : 1)
  }
  if (cmd === 'restore') {
    const { f } = flags(rest); const { restoreBackup } = await import('./backup.ts')
    print(restoreBackup(need(f, 'from'), need(f, 'into'))); console.error('Restored. Start it with HERMENEUT_DATA_DIR/HERMENEUT_CONFIG_DIR pointing at the target, keep writes disabled, run `rebuild --scratch`, and reconcile pending operations before reconnecting writes.'); return
  }
  const { runtime } = await import('./runtime.ts')
  const { ctx } = runtime()
  const ws = ctx.config.sources.workspace
  if (cmd === 'migrate') { print({ migrated: true, applied: ctx.db.prepare('SELECT name, applied_at FROM schema_migrations').all() }); return }
  if (cmd === 'worker') {
    const { startWorker } = await import('./worker.ts')
    startWorker(ctx); console.log(JSON.stringify({ level: 'info', msg: 'worker started' })); return
  }
  if (cmd === 'scan') {
    const { f } = flags(rest); const { scanSource } = await import('./indexer.ts')
    const ids = f.source ? [need(f, 'source')] : ctx.config.sources.sources.filter(s => s.enabled).map(s => s.id)
    for (const id of ids) print({ source: id, ...(await scanSource(ctx, id)) }); return
  }
  if (cmd === 'backup') {
    const { f } = flags(rest); const { createBackup } = await import('./backup.ts'); const { THEMES_DIR } = await import('./ui/theme.ts')
    const r = await createBackup(ctx.db, { out: need(f, 'out'), configDir: ctx.config.dir, themesDir: THEMES_DIR, buildSha: process.env.HERMENEUT_BUILD_SHA })
    // Heartbeat only after a verified backup (external absence monitoring).
    if (process.env.HERMENEUT_BACKUP_HEARTBEAT_URL) await fetch(process.env.HERMENEUT_BACKUP_HEARTBEAT_URL, { method: 'POST' }).catch(() => console.error('heartbeat failed'))
    print({ dir: r.dir, integrity: r.manifest.integrity, unresolved_operations: r.manifest.unresolved_operations, files: r.manifest.files.length }); return
  }
  if (cmd === 'rebuild') { const { f } = flags(rest); const { rebuild } = await import('./indexer.ts'); print(await rebuild(ctx, { scratch: !!f.scratch })); return }
  if (cmd === 'admin') {
    const [sub] = rest
    const action = sub === 'bootstrap' ? undefined : rest[1]
    const { f } = flags(rest.slice(sub === 'bootstrap' ? 1 : 2))
    // Ordinary administration acts as an enrolled admin identity; --break-glass uses the OS account with an audit reason.
    const actor = sub === 'bootstrap' ? null : f['break-glass'] ? (need(f, 'reason'), 'break-glass' as const) : principalForIdentity(ctx.db, ws, need(f, 'as'))
    if (sub !== 'bootstrap' && !actor) { console.error('--as must name a current workspace admin, or use --break-glass --reason "…"'); process.exit(3) }
    const w = (f.workspace as string) ?? ws
    if (sub === 'bootstrap') { print({ actor: bootstrap(ctx.db, (f.workspace as string) ?? ws, need(f, 'identity'), (f.reason as string) ?? 'initial bootstrap') }); return }
    if (sub === 'member' && action === 'add') { print({ actor: memberAdd(ctx.db, actor!, w, need(f, 'identity'), need(f, 'role') as any, f.agent ? 'agent' : 'human') }); return }
    if (sub === 'member' && action === 'role') { print({ actor: memberAdd(ctx.db, actor!, w, need(f, 'identity'), need(f, 'role') as any) }); return }
    if (sub === 'member' && action === 'remove') { memberRemove(ctx.db, actor!, w, need(f, 'identity')); print({ removed: true }); return }
    if (sub === 'source-grant' && action === 'set') { grantSet(ctx.db, actor!, w, need(f, 'identity'), need(f, 'source'), need(f, 'access') as any); print({ granted: true }); return }
    if (sub === 'source-grant' && action === 'remove') { grantRemove(ctx.db, actor!, w, need(f, 'identity'), need(f, 'source')); print({ removed: true }); return }
    if (sub === 'token' && action === 'issue') {
      const t = tokenIssue(ctx.db, actor!, w, need(f, 'identity'), need(f, 'scopes').split(',') as Scope[], { sources: f.sources ? String(f.sources).split(',') : undefined, days: f.days ? Number(f.days) : undefined, label: f.label as string })
      // The secret goes to stderr only (shown once); stdout carries non-secret JSON.
      process.stderr.write(`\nToken (shown once, store it securely):\n${t.secret}\n\n`)
      print({ id: t.id, expires_at: t.expires_at }); return
    }
    if (sub === 'token' && action === 'revoke') { print({ revoked: tokenRevoke(ctx.db, actor!, need(f, 'id')) }); return }
    if (sub === 'token' && action === 'list') { print(tokenList(ctx.db, actor!, w)); return }
  }
  console.error('Unknown command. See README "Commands".'); process.exit(2)
}
main().catch(e => { console.error(JSON.stringify({ level: 'error', error: String(e?.message ?? e) })); process.exit(1) })
