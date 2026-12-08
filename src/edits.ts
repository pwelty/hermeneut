// Edit operations: idempotent submission, durable phases and Git direct/branch write-back with
// remote readback (SOURCE-PROTOCOL.md "Git transaction" and "Recovery state machine").
import { randomUUID } from 'node:crypto'
import { type DB, tx, now } from './db.ts'
import { sha256 } from './config.ts'
import { type Principal, refreshPrincipal, sourceAccess } from './auth.ts'
import { type Ctx, gitFor, policyHash, scanSource, editability } from './indexer.ts'
import { mediaFor } from './parse.ts'
import { GitError } from './sources/git.ts'
import { acquireLease, releaseLease, enqueue, WORKER_ID } from './jobs.ts'

export class EditError extends Error {
  status: number; code: string; detail?: any
  constructor(status: number, code: string, message: string, detail?: any) { super(message); this.status = status; this.code = code; this.detail = detail }
}

export const TERMINAL = new Set(['indexed', 'review_required', 'conflict', 'validation_failed', 'cancelled_before_publication', 'published_before_revocation', 'abandoned'])
export const PHASE_LABEL: Record<string, string> = {
  prepared: 'Queued for saving', committed: 'Commit prepared, publishing', verification_pending: 'Publication uncertain, verifying with the remote',
  published: 'Saved to source; search index refresh pending', indexed: 'Saved to source and indexed', review_required: 'Pushed to a review branch; target branch unchanged until merged',
  conflict: 'Conflict: the source changed since you opened it', push_blocked: 'The remote refused the push; nothing was published', source_unavailable: 'Source unavailable; will need a retry',
  validation_failed: 'Rejected by validation', recovery_required: 'Needs reconciliation before anything else is written', cancelled_before_publication: 'Cancelled before publication (access changed)',
  published_before_revocation: 'Published before access was revoked', abandoned: 'Abandoned by the author',
}

export function versionToken(doc: any, src: any) {
  return sha256(JSON.stringify([doc.source, doc.path, doc.revision, doc.blob, doc.hash, policyHash(src)])).slice(0, 32)
}

export interface EditRequest { expected_version: string; content: string; commit_message: string; idempotency_key: string }

export function submitEdit(ctx: Ctx, p: Principal, documentId: string, req: EditRequest) {
  const { db } = ctx
  if (typeof req.content !== 'string' || typeof req.expected_version !== 'string' || typeof req.idempotency_key !== 'string' || typeof req.commit_message !== 'string') throw new EditError(400, 'malformed', 'expected_version, content, commit_message and idempotency_key are required strings')
  if (!/^[\w.:-]{8,128}$/.test(req.idempotency_key)) throw new EditError(400, 'malformed', 'idempotency_key must be 8–128 URL-safe characters')
  const msg = req.commit_message.trim()
  if (!msg || msg.length > 500) throw new EditError(400, 'malformed', 'commit_message must be 1–500 characters')
  const doc = db.prepare('SELECT * FROM documents WHERE id=?').get(documentId) as any
  const src = doc && ctx.config.source(doc.source)
  if (!doc || !src || sourceAccess(db, p, doc.source) === 'none') throw new EditError(404, 'not_found', 'Document not found')
  if (sourceAccess(db, p, doc.source) !== 'write') throw new EditError(403, 'forbidden', 'You do not have write access to this source')
  const editable = editability(src, doc.path, doc.media)
  if (editable !== 'yes') throw new EditError(422, 'read_only', editable)
  const bytes = Buffer.from(req.content, 'utf8')
  if (bytes.length > ctx.config.sources.scan.max_text_bytes) throw new EditError(413, 'too_large', 'Content exceeds the source size limit')
  if (req.content.includes('\0')) throw new EditError(422, 'invalid_content', 'NUL bytes are not allowed in text documents')
  const payloadHash = sha256(JSON.stringify([documentId, req.expected_version, req.content, msg]))
  const prior = db.prepare('SELECT * FROM operations WHERE actor=? AND idempotency_key=?').get(p.actor, req.idempotency_key) as any
  if (prior) {
    if (prior.payload_hash !== payloadHash) throw new EditError(409, 'idempotency_mismatch', 'This idempotency key was already used with a different payload', { operation_id: prior.id })
    return { replay: true, operation: publicOperation(ctx, prior.id, p) }
  }
  if (req.expected_version !== versionToken(doc, src)) {
    throw new EditError(409, 'stale_version', 'The document changed since you opened it', { current_version: versionToken(doc, src), current: Buffer.from(doc.original).toString('utf8') })
  }
  if (Buffer.compare(bytes, Buffer.from(doc.original)) === 0) return { unchanged: true }
  const id = 'op_' + randomUUID()
  tx(db, () => {
    db.prepare(`INSERT INTO operations(id,actor,token,workspace,source,path,document,base_version,base_blob,payload_hash,idempotency_key,commit_message,policy_hash,phase,mode,target_ref,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,'prepared',?,?,?,?)`).run(id, p.actor, p.token?.id ?? null, p.workspace, doc.source, doc.path, documentId, req.expected_version, doc.blob, payloadHash, req.idempotency_key, msg, policyHash(src), src.write.mode,
      src.write.mode === 'branch' ? `${src.write.branch_prefix}${id}` : src.branch, now(), now())
    db.prepare('INSERT INTO operation_payloads VALUES(?,?,NULL)').run(id, bytes)
    event(db, id, 'prepared', { actor: p.actor, token: p.token?.id ?? null, base_revision: doc.revision })
    enqueue(db, 'edit', { operation: id }, `edit:${id}`)
  })
  return { accepted: true, operation: publicOperation(ctx, id, p) }
}

function event(db: DB, op: string, phase: string, detail: object = {}) {
  db.prepare('INSERT INTO operation_events(operation,at,phase,detail) VALUES(?,?,?,?)').run(op, now(), phase, JSON.stringify(detail))
}
function setPhase(db: DB, op: string, phase: string, fields: Record<string, any> = {}, detail: object = {}) {
  const cols = Object.keys(fields)
  db.prepare(`UPDATE operations SET phase=?, updated_at=?${cols.map(c => `, ${c}=?`).join('')} WHERE id=?`).run(phase, now(), ...cols.map(c => fields[c]), op)
  event(db, op, phase, detail)
  if (TERMINAL.has(phase) && !['conflict', 'recovery_required'].includes(phase)) db.prepare('UPDATE operation_payloads SET retained_until=? WHERE operation=?').run(new Date(Date.now() + 7 * 86400_000).toISOString(), op)
}

/** Reconstruct the submitting principal and re-check current authority at a checkpoint. */
function authorityOk(ctx: Ctx, op: any): boolean {
  const m = ctx.db.prepare('SELECT a.identity, a.kind, a.display, m.role FROM actors a JOIN memberships m ON m.actor=a.id AND m.workspace=? WHERE a.id=?').get(op.workspace, op.actor) as any
  if (!m) return false
  let p: Principal | null = { actor: op.actor, identity: m.identity, kind: m.kind, display: m.display, workspace: op.workspace, role: m.role }
  if (op.token) {
    const t = ctx.db.prepare('SELECT * FROM api_tokens WHERE id=?').get(op.token) as any
    if (!t) return false
    p.token = { id: t.id, scopes: JSON.parse(t.scopes), sources: t.sources ? JSON.parse(t.sources) : null }
  }
  p = refreshPrincipal(ctx.db, p)
  if (!p || sourceAccess(ctx.db, p, op.source) !== 'write') return false
  const src = ctx.config.source(op.source)
  if (!src || policyHash(src) !== op.policy_hash || editability(src, op.path, mediaFor(op.path) ?? 'markdown') !== 'yes') return false
  return true
}

/** Drive one operation forward. Safe to call repeatedly (recovery after restart). */
export async function executeOperation(ctx: Ctx, opId: string, hooks: { beforePush?: () => Promise<void> | void; afterPush?: () => Promise<void> | void } = {}) {
  const { db } = ctx
  const first = db.prepare('SELECT * FROM operations WHERE id=?').get(opId) as any
  if (!first) throw new Error('unknown operation')
  if (TERMINAL.has(first.phase)) return first.phase
  const lock = `write:${first.source}:${first.target_ref}`
  // Each acquisition gets its own holder so concurrent coroutines in one process still exclude each other.
  const holder = `${WORKER_ID}:${randomUUID()}`
  if (!acquireLease(db, lock, holder, 300_000)) return 'locked'
  try {
   try {
    const src = ctx.config.source(first.source)
    const git = src && src.kind === 'git' ? gitFor(ctx, src) : null
    const payload = Buffer.from((db.prepare('SELECT content FROM operation_payloads WHERE operation=?').get(opId) as any).content)
    const reload = () => db.prepare('SELECT * FROM operations WHERE id=?').get(opId) as any
    let op = reload()
    const publishedBefore = async () => {
      // Read-only reconciliation: did an earlier dispatch already arrive?
      if (!git || !op.candidate_commit) return false
      try {
        const tip = op.mode === 'branch' ? await git.fetchBranch(op.target_ref, `refs/hermeneut/ops/${op.id}`) : await git.fetch()
        return await git.isAncestor(op.candidate_commit, tip)
      } catch { return false }
    }
    if (!git) { setPhase(db, opId, 'source_unavailable', { failure: 'source disabled or not a Git source' }); return 'source_unavailable' }

    // Authorization checkpoint before any (further) side effect.
    if (!authorityOk(ctx, op)) {
      if (await publishedBefore()) { setPhase(db, opId, 'published_before_revocation', { verified_commit: op.candidate_commit }); return 'published_before_revocation' }
      setPhase(db, opId, 'cancelled_before_publication', { failure: 'authorization or policy changed before publication' }); return 'cancelled_before_publication'
    }

    if (op.phase === 'prepared' || op.phase === 'source_unavailable') {
      let tip: string
      try { tip = await git.fetch() } catch (e: any) { setPhase(db, opId, 'source_unavailable', { failure: `${e.kind ?? 'error'}: ${String(e.message).slice(0, 200)}` }); return 'source_unavailable' }
      const cur = await git.entryAt(tip, op.path)
      if (!cur || cur.blob !== op.base_blob) {
        const current = cur ? (await git.blob(cur.blob)).toString('utf8') : null
        setPhase(db, opId, 'conflict', { conflict: JSON.stringify({ reason: cur ? 'changed' : 'deleted_or_moved', current_blob: cur?.blob ?? null, current_revision: tip, current }) })
        return 'conflict'
      }
      const { commit, blob } = await git.buildCommit(tip, op.path, payload, op.commit_message, { 'Hermeneut-Operation': op.id, 'Hermeneut-Actor': actorLabel(db, op.actor) })
      setPhase(db, opId, 'committed', { parent_commit: tip, candidate_commit: commit, candidate_blob: blob })
      op = reload()
    }

    if (op.phase === 'committed' || op.phase === 'verification_pending' || op.phase === 'push_blocked' || op.phase === 'recovery_required') {
      // Always reconcile first: a previous dispatch may have arrived before a crash/timeout.
      if (await publishedBefore()) return await verifyAndIndex(ctx, git, reload())
      for (let attempt = 0; attempt < 2; attempt++) {
        op = reload()
        if (!authorityOk(ctx, op)) { setPhase(db, opId, 'cancelled_before_publication', { failure: 'authorization or policy changed before push' }); return 'cancelled_before_publication' }
        // Check the remote target still has our base bytes; rebuild once on a moved tip.
        let tip: string | null = null
        if (op.mode === 'direct') {
          try { tip = await git.fetch() } catch (e: any) { setPhase(db, opId, 'verification_pending', { failure: `fetch failed: ${e.kind}` }); return 'verification_pending' }
          if (tip !== op.parent_commit) {
            const cur = await git.entryAt(tip, op.path)
            if (!cur || cur.blob !== op.base_blob) {
              const current = cur ? (await git.blob(cur.blob)).toString('utf8') : null
              setPhase(db, opId, 'conflict', { conflict: JSON.stringify({ reason: cur ? 'changed' : 'deleted_or_moved', current_blob: cur?.blob ?? null, current_revision: tip, current }) }); return 'conflict'
            }
            const { commit, blob } = await git.buildCommit(tip, op.path, payload, op.commit_message, { 'Hermeneut-Operation': op.id, 'Hermeneut-Actor': actorLabel(db, op.actor) })
            setPhase(db, opId, 'committed', { parent_commit: tip, candidate_commit: commit, candidate_blob: blob }, { rebuilt_on: tip })
            op = reload()
          }
        }
        await crashHook(hooks.beforePush)
        // Final authorization check immediately before dispatch (serialized by the source/ref lease).
        if (!authorityOk(ctx, op)) { setPhase(db, opId, 'cancelled_before_publication', { failure: 'authorization or policy changed before push' }); return 'cancelled_before_publication' }
        event(db, opId, 'push_dispatched', { commit: op.candidate_commit, ref: op.target_ref })
        try {
          await git.push(op.candidate_commit, op.target_ref)
        } catch (e: any) {
          if (e instanceof GitError && e.kind === 'rejected') {
            if (await publishedBefore()) return await verifyAndIndex(ctx, git, reload())
            // A rejection while the target did not move is a policy refusal (protected branch, hook), not a race.
            let moved = true
            try { moved = op.mode === 'direct' && (await git.fetch()) !== op.parent_commit } catch { moved = false }
            if (!moved) { setPhase(db, opId, 'push_blocked', { failure: 'push rejected by remote policy' }); return 'push_blocked' }
            if (op.mode === 'branch' || attempt === 1) { setPhase(db, opId, attempt === 1 ? 'conflict' : 'push_blocked', attempt === 1 ? { conflict: JSON.stringify({ reason: 'branch_moved_repeatedly' }) } : { failure: 'push rejected by remote' }); return attempt === 1 ? 'conflict' : 'push_blocked' }
            continue // target moved: loop re-fetches and rebuilds once
          }
          if (e instanceof GitError && e.kind === 'auth') { setPhase(db, opId, 'push_blocked', { failure: 'remote authentication or permission failure' }); return 'push_blocked' }
          setPhase(db, opId, 'verification_pending', { failure: `push outcome uncertain: ${e.kind ?? 'error'}` })
          return 'verification_pending'
        }
        await crashHook(hooks.afterPush)
        return await verifyAndIndex(ctx, git, reload())
      }
    }
    if (op.phase === 'published') return await verifyAndIndex(ctx, git, op)
    return op.phase
   } catch (e: any) {
    if (e?.[HOOK_CRASH]) throw e // a test hook simulating process death: leave state exactly as a crash would
    // An unexpected Git/disk error must not strand the operation in a non-retryable phase.
    const cur = db.prepare('SELECT phase FROM operations WHERE id=?').get(opId) as any
    const failure = `${e?.kind ?? 'error'}: ${String(e?.message ?? e).slice(0, 200)}`
    if (cur?.phase === 'prepared') { setPhase(db, opId, 'source_unavailable', { failure }); return 'source_unavailable' }
    if (cur && !TERMINAL.has(cur.phase) && cur.phase !== 'review_required') { setPhase(db, opId, 'verification_pending', { failure }); return 'verification_pending' }
    throw e
   }
  } finally { releaseLease(db, lock, holder) }
}

// Test seams simulate a crash at a durable boundary; their errors bypass the stranded-operation handler.
const HOOK_CRASH = Symbol('hook-crash')
async function crashHook(h?: () => unknown) { try { await h?.() } catch (e: any) { throw Object.assign(e instanceof Error ? e : new Error(String(e)), { [HOOK_CRASH]: true }) } }

function actorLabel(db: DB, actor: string) { return (db.prepare('SELECT identity FROM actors WHERE id=?').get(actor) as any)?.identity ?? actor }

async function verifyAndIndex(ctx: Ctx, git: ReturnType<typeof gitFor>, op: any) {
  const { db } = ctx
  let tip: string
  try {
    tip = op.mode === 'branch' ? await git.fetchBranch(op.target_ref, `refs/hermeneut/ops/${op.id}`) : await git.fetch()
  } catch (e: any) { setPhase(db, op.id, 'verification_pending', { failure: `verification fetch failed: ${e.kind}` }); return 'verification_pending' }
  if (!(await git.isAncestor(op.candidate_commit, tip))) { setPhase(db, op.id, 'verification_pending', { failure: 'candidate commit not found on remote' }); return 'verification_pending' }
  const atCandidate = await git.entryAt(op.candidate_commit, op.path)
  if (!atCandidate || atCandidate.blob !== op.candidate_blob) { setPhase(db, op.id, 'recovery_required', { failure: 'remote content does not match submitted bytes' }); return 'recovery_required' }
  const atTip = await git.entryAt(tip, op.path)
  const subsequentlyChanged = atTip?.blob !== op.candidate_blob
  if (op.mode === 'branch') { setPhase(db, op.id, 'review_required', { verified_commit: op.candidate_commit }, { branch: op.target_ref, tip }); return 'review_required' }
  setPhase(db, op.id, 'published', { verified_commit: op.candidate_commit }, { tip, subsequently_changed: subsequentlyChanged })
  // Fence any in-flight older scan, then refresh from the verified remote tip.
  db.prepare('UPDATE source_state SET content_epoch=content_epoch+1 WHERE source=?').run(op.source)
  try {
    const r: any = await scanSource(ctx, op.source)
    if (r.status === 'fresh' || r.status === 'degraded') { setPhase(db, op.id, 'indexed', { index_receipt: JSON.stringify({ revision: r.revision, status: r.status, subsequently_changed: subsequentlyChanged }) }); return 'indexed' }
    db.prepare('UPDATE operations SET index_receipt=? WHERE id=?').run(JSON.stringify({ pending: true, reason: r.status }), op.id)
  } catch (e: any) { db.prepare('UPDATE operations SET index_receipt=? WHERE id=?').run(JSON.stringify({ pending: true, reason: 'refresh failed' }), op.id) }
  return 'published'
}

export function operationRow(db: DB, id: string) { return db.prepare('SELECT * FROM operations WHERE id=?').get(id) as any }

/** Receipt visible to an authorized actor: the submitter, or an editor/admin with current source access. */
export function publicOperation(ctx: Ctx, id: string, p: Principal) {
  const op = operationRow(ctx.db, id)
  if (!op) return null
  const access = sourceAccess(ctx.db, p, op.source)
  const own = op.actor === p.actor
  if (access === 'none' || (!own && !(p.role === 'admin' || p.role === 'editor'))) return null
  const conflict = op.conflict ? JSON.parse(op.conflict) : null
  const retained = access === 'write' || own ? (ctx.db.prepare('SELECT content FROM operation_payloads WHERE operation=?').get(id) as any)?.content : undefined
  return {
    id: op.id, state: op.phase, label: PHASE_LABEL[op.phase] ?? op.phase, terminal: TERMINAL.has(op.phase), document_id: op.document, source: op.source, path: op.path, mode: op.mode, target_ref: op.target_ref,
    actor: actorLabel(ctx.db, op.actor), base_version: op.base_version, payload_hash: op.payload_hash, parent_commit: op.parent_commit, candidate_commit: op.candidate_commit, verified_commit: op.verified_commit,
    index: op.index_receipt ? JSON.parse(op.index_receipt) : null, failure: op.failure, conflict: conflict && { reason: conflict.reason, current_revision: conflict.current_revision, current: conflict.current },
    submitted: retained !== undefined ? Buffer.from(retained).toString('utf8') : undefined, created_at: op.created_at, updated_at: op.updated_at,
    events: (ctx.db.prepare('SELECT at, phase, detail FROM operation_events WHERE operation=? ORDER BY id').all(id) as any[]).map(e => ({ at: e.at, phase: e.phase, detail: JSON.parse(e.detail) })),
  }
}

export function retryOperation(ctx: Ctx, id: string, p: Principal) {
  const op = operationRow(ctx.db, id)
  if (!op || !publicOperation(ctx, id, p)) throw new EditError(404, 'not_found', 'Operation not found')
  if (op.actor !== p.actor) throw new EditError(403, 'forbidden', 'Only the submitting actor can retry; submit a new edit instead')
  if (!['push_blocked', 'verification_pending', 'source_unavailable', 'recovery_required', 'published'].includes(op.phase)) throw new EditError(409, 'not_retryable', `Operation in state ${op.phase} cannot be retried`)
  return enqueue(ctx.db, 'edit', { operation: id }, `edit:${id}`)
}

/** Operations that may have side effects in flight; recovered on startup. */
export function pendingOperations(db: DB) {
  return (db.prepare("SELECT id FROM operations WHERE phase IN ('prepared','committed','verification_pending','published')").all() as any[]).map(r => r.id as string)
}

export function expireRetained(db: DB) {
  db.prepare("DELETE FROM operation_payloads WHERE retained_until IS NOT NULL AND retained_until < ?").run(now())
  db.prepare("DELETE FROM operation_events WHERE operation IN (SELECT id FROM operations WHERE updated_at < ? AND phase IN ('indexed','review_required','abandoned','cancelled_before_publication'))").run(new Date(Date.now() - 90 * 86400_000).toISOString())
}
