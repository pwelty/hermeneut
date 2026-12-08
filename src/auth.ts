// Workspace membership, source grants and scoped agent tokens (ARCHITECTURE.md "Identity
// administration contract"). Effective permission = membership ∩ source grant ∩ source
// capability ∩ token restriction. Absence of a grant denies.
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { type DB, tx, now } from './db.ts'
import { sha256 } from './config.ts'

export type Role = 'reader' | 'editor' | 'admin'
export type Scope = 'read' | 'write' | 'manage'
export interface Principal {
  actor: string; identity: string; kind: 'human' | 'agent'; display: string; workspace: string; role: Role
  token?: { id: string; scopes: Scope[]; sources: string[] | null }
}
export class AuthError extends Error {
  status: number; code: string
  constructor(status: number, code: string, message: string) { super(message); this.status = status; this.code = code }
}

export function ensureWorkspace(db: DB, ws: string) { db.prepare('INSERT OR IGNORE INTO workspaces VALUES(?,?)').run(ws, now()) }

export function actorByIdentity(db: DB, identity: string) {
  return db.prepare('SELECT * FROM actors WHERE identity=?').get(identity) as any
}
function ensureActor(db: DB, identity: string, kind: 'human' | 'agent' = 'human', display = identity) {
  const existing = actorByIdentity(db, identity)
  if (existing) return existing.id as string
  const id = 'act_' + randomUUID()
  db.prepare('INSERT INTO actors VALUES(?,?,?,?,?)').run(id, identity, kind, display, now())
  return id
}
function audit(db: DB, admin: string, action: string, detail: object) {
  db.prepare('INSERT INTO audit(at,administrator,action,detail) VALUES(?,?,?,?)').run(now(), admin, action, JSON.stringify(detail))
}
const adminCount = (db: DB, ws: string) => Number((db.prepare("SELECT count(*) n FROM memberships WHERE workspace=? AND role='admin'").get(ws) as any).n)

/** Break-glass bootstrap: OS-authorized operator enrolls the first admin of an empty workspace. */
export function bootstrap(db: DB, ws: string, identity: string, reason: string) {
  if (!identity || !/^[^\s]{3,200}$/.test(identity)) throw new AuthError(400, 'invalid_identity', 'An explicit verified identity is required')
  return tx(db, () => {
    ensureWorkspace(db, ws)
    if (adminCount(db, ws) > 0) throw new AuthError(409, 'already_bootstrapped', 'Workspace already has an admin')
    const actor = ensureActor(db, identity)
    db.prepare('INSERT INTO memberships VALUES(?,?,?,?)').run(ws, actor, 'admin', now())
    audit(db, `os:${process.env.USER ?? 'operator'}`, 'bootstrap', { workspace: ws, actor, reason })
    return actor
  })
}

function requireAdmin(db: DB, admin: Principal | 'break-glass') {
  if (admin === 'break-glass') return `break-glass:${process.env.USER ?? 'operator'}`
  if (admin.role !== 'admin' || !currentMembership(db, admin)) throw new AuthError(403, 'forbidden', 'Workspace admin required')
  if (admin.token && !admin.token.scopes.includes('manage')) throw new AuthError(403, 'forbidden', 'Token lacks manage scope')
  return admin.actor
}

export function memberAdd(db: DB, admin: Principal | 'break-glass', ws: string, identity: string, role: Role, kind: 'human' | 'agent' = 'human') {
  const by = requireAdmin(db, admin)
  return tx(db, () => {
    ensureWorkspace(db, ws)
    const actor = ensureActor(db, identity, kind)
    const before = (db.prepare('SELECT role FROM memberships WHERE workspace=? AND actor=?').get(ws, actor) as any)?.role ?? null
    if (before === 'admin' && role !== 'admin' && adminCount(db, ws) <= 1) throw new AuthError(409, 'last_admin', 'Cannot demote the last admin')
    db.prepare('INSERT INTO memberships VALUES(?,?,?,?) ON CONFLICT(workspace,actor) DO UPDATE SET role=excluded.role').run(ws, actor, role, now())
    audit(db, by, 'member.set', { workspace: ws, actor, before, after: role })
    return actor
  })
}
export function memberRemove(db: DB, admin: Principal | 'break-glass', ws: string, identity: string) {
  const by = requireAdmin(db, admin)
  return tx(db, () => {
    const a = actorByIdentity(db, identity)
    if (!a) throw new AuthError(404, 'not_found', 'Unknown actor')
    const m = db.prepare('SELECT role FROM memberships WHERE workspace=? AND actor=?').get(ws, a.id) as any
    if (!m) throw new AuthError(404, 'not_found', 'Not a member')
    if (m.role === 'admin' && adminCount(db, ws) <= 1) throw new AuthError(409, 'last_admin', 'Cannot remove the last admin')
    db.prepare('DELETE FROM memberships WHERE workspace=? AND actor=?').run(ws, a.id)
    audit(db, by, 'member.remove', { workspace: ws, actor: a.id, before: m.role })
  })
}
export function grantSet(db: DB, admin: Principal | 'break-glass', ws: string, identity: string, source: string, access: 'read' | 'write') {
  const by = requireAdmin(db, admin)
  return tx(db, () => {
    const a = actorByIdentity(db, identity)
    if (!a) throw new AuthError(404, 'not_found', 'Unknown actor')
    db.prepare('INSERT INTO source_grants VALUES(?,?,?,?,?) ON CONFLICT(workspace,actor,source) DO UPDATE SET access=excluded.access').run(ws, a.id, source, access, now())
    audit(db, by, 'grant.set', { workspace: ws, actor: a.id, source, access })
  })
}
export function grantRemove(db: DB, admin: Principal | 'break-glass', ws: string, identity: string, source: string) {
  const by = requireAdmin(db, admin)
  const a = actorByIdentity(db, identity)
  if (!a) throw new AuthError(404, 'not_found', 'Unknown actor')
  db.prepare('DELETE FROM source_grants WHERE workspace=? AND actor=? AND source=?').run(ws, a.id, source)
  audit(db, by, 'grant.remove', { workspace: ws, actor: a.id, source })
}

const TOKEN_PREFIX = 'hmn_'
export function tokenIssue(db: DB, admin: Principal | 'break-glass', ws: string, identity: string, scopes: Scope[], opts: { sources?: string[]; days?: number; label?: string } = {}) {
  const by = requireAdmin(db, admin)
  const days = opts.days ?? 30
  if (!(days > 0 && days <= 30)) throw new AuthError(400, 'invalid_expiry', 'Token expiry must be 1–30 days')
  if (!scopes.length || scopes.some(s => !['read', 'write', 'manage'].includes(s))) throw new AuthError(400, 'invalid_scope', 'Scopes must be read, write or manage')
  const a = actorByIdentity(db, identity)
  if (!a) throw new AuthError(404, 'not_found', 'Unknown actor')
  const secret = TOKEN_PREFIX + randomBytes(32).toString('base64url')
  const id = 'tok_' + randomBytes(8).toString('hex')
  const expires = new Date(Date.now() + days * 86400_000).toISOString()
  db.prepare('INSERT INTO api_tokens VALUES(?,?,?,?,?,?,?,?,?,NULL)').run(id, sha256(secret), a.id, ws, JSON.stringify(scopes), opts.sources ? JSON.stringify(opts.sources) : null, opts.label ?? 'agent token', now(), expires)
  audit(db, by, 'token.issue', { workspace: ws, actor: a.id, token: id, scopes, sources: opts.sources ?? null, expires })
  return { id, secret, expires_at: expires }
}
export function tokenRevoke(db: DB, admin: Principal | 'break-glass', id: string) {
  const by = requireAdmin(db, admin)
  const r = db.prepare('UPDATE api_tokens SET revoked_at=? WHERE id=? AND revoked_at IS NULL').run(now(), id)
  audit(db, by, 'token.revoke', { token: id })
  return Number(r.changes) > 0
}
export function tokenList(db: DB, admin: Principal | 'break-glass', ws: string) {
  requireAdmin(db, admin)
  return (db.prepare('SELECT t.id, a.identity, t.scopes, t.sources, t.label, t.created_at, t.expires_at, t.revoked_at FROM api_tokens t JOIN actors a ON a.id=t.actor WHERE t.workspace=? ORDER BY t.created_at').all(ws) as any[])
    .map(t => ({ ...t, scopes: JSON.parse(t.scopes), sources: t.sources ? JSON.parse(t.sources) : null }))
}

function currentMembership(db: DB, p: { actor: string; workspace: string }) {
  return db.prepare('SELECT role FROM memberships WHERE workspace=? AND actor=?').get(p.workspace, p.actor) as any
}

/** Resolve a verified human identity (from the trusted proxy boundary) into a principal. */
export function principalForIdentity(db: DB, ws: string, identity: string): Principal | null {
  const a = actorByIdentity(db, identity)
  if (!a) return null
  const m = currentMembership(db, { actor: a.id, workspace: ws })
  if (!m) return null
  return { actor: a.id, identity: a.identity, kind: a.kind, display: a.display, workspace: ws, role: m.role }
}

/** Resolve a bearer token; current membership is rechecked on every request. */
export function principalForToken(db: DB, ws: string, secret: string): Principal | null {
  if (!secret.startsWith(TOKEN_PREFIX) || secret.length > 200) return null
  const h = sha256(secret)
  const t = db.prepare('SELECT * FROM api_tokens WHERE hash=?').get(h) as any
  if (!t || !timingSafeEqual(Buffer.from(t.hash), Buffer.from(h))) return null
  if (t.revoked_at || t.expires_at <= now() || t.workspace !== ws) return null
  const a = db.prepare('SELECT * FROM actors WHERE id=?').get(t.actor) as any
  const m = currentMembership(db, { actor: t.actor, workspace: ws })
  if (!a || !m) return null
  return { actor: a.id, identity: a.identity, kind: a.kind, display: a.display, workspace: ws, role: m.role, token: { id: t.id, scopes: JSON.parse(t.scopes), sources: t.sources ? JSON.parse(t.sources) : null } }
}

/** Re-validate a stored principal (used by asynchronous operations before each side effect). */
export function refreshPrincipal(db: DB, p: Principal): Principal | null {
  const m = currentMembership(db, p)
  if (!m) return null
  if (p.token) {
    const t = db.prepare('SELECT * FROM api_tokens WHERE id=?').get(p.token.id) as any
    if (!t || t.revoked_at || t.expires_at <= now()) return null
  }
  return { ...p, role: m.role }
}

export function sourceAccess(db: DB, p: Principal, source: string): 'none' | 'read' | 'write' {
  if (p.token?.sources && !p.token.sources.includes(source)) return 'none'
  const g = db.prepare('SELECT access FROM source_grants WHERE workspace=? AND actor=? AND source=?').get(p.workspace, p.actor, source) as any
  if (!g) return 'none'
  let access: 'read' | 'write' = g.access
  if (p.role === 'reader') access = 'read'
  if (p.token && !p.token.scopes.includes('write')) access = 'read'
  if (p.token && !p.token.scopes.includes('read') && !p.token.scopes.includes('write')) return 'none'
  return access
}
export function readableSources(db: DB, p: Principal, enabled: string[]) {
  return enabled.filter(s => sourceAccess(db, p, s) !== 'none')
}
export function canManage(p: Principal) { return p.role === 'admin' && (!p.token || p.token.scopes.includes('manage')) }
export function canEditShared(p: Principal) { return (p.role === 'editor' || p.role === 'admin') && (!p.token || p.token.scopes.includes('write')) }
