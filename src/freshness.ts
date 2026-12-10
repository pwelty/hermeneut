// Freshness: when each source was last read, and which documents haven't changed in a long time.
// A document's "last changed" time is its file's modification time (folder sources). Git sources report the commit
// time of the branch they observe, which is not per file, so their documents are never marked stale.
// HERMENEUT_STALE_DAYS (default 180, 0 turns it off) is the age past which a document counts as stale.

export const DEFAULT_STALE_DAYS = 180

/** Days without a change before a document counts as stale; 0 means never. Throws on a value that isn't a whole number 0-36500. */
export function staleDays(env: Record<string, string | undefined> = process.env): number {
  const raw = (env.HERMENEUT_STALE_DAYS ?? '').trim()
  if (!raw) return DEFAULT_STALE_DAYS
  if (!/^\d{1,5}$/.test(raw) || Number(raw) > 36500) throw new Error(`HERMENEUT_STALE_DAYS must be a whole number of days from 0 to 36500 (0 turns stale marking off), not "${raw}"`)
  return Number(raw)
}

/** ISO time before which a document's last change makes it stale, or null when stale marking is off. */
export function staleBefore(days: number, nowMs = Date.now()): string | null {
  return days > 0 ? new Date(nowMs - days * 86_400_000).toISOString() : null
}

/** The time a document last changed, as far as Hermeneut can tell (folder sources only). */
export const lastChanged = (doc: { mtime?: string | null }) => doc.mtime ?? null

export const isStale = (doc: { mtime?: string | null }, cutoff: string | null) => !!(cutoff && doc.mtime && doc.mtime < cutoff)

/** "just now", "5 minutes ago", "yesterday", "3 months ago", "2 years ago". */
export function ago(iso: string | null | undefined, nowMs = Date.now()): string {
  if (!iso) return 'never'
  const t = Date.parse(iso)
  if (Number.isNaN(t)) return 'unknown'
  const s = Math.max(0, (nowMs - t) / 1000)
  const unit = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'} ago`
  if (s < 45) return 'just now'
  if (s < 3600) return unit(Math.max(1, Math.round(s / 60)), 'minute')
  if (s < 86_400) return unit(Math.round(s / 3600), 'hour')
  const d = Math.floor(s / 86_400)
  if (d === 1) return 'yesterday'
  if (d < 31) return unit(d, 'day')
  if (d < 365) return unit(Math.max(1, Math.floor(d / 30.44)), 'month')
  return unit(Math.floor(d / 365.25), 'year')
}

/** "6 months" / "1 year" / "45 days": how long the stale threshold is, for sentences. */
export function spanLabel(days: number): string {
  if (days % 365 === 0) return days === 365 ? 'a year' : `${days / 365} years`
  if (days % 30 === 0 && days >= 60) return `${days / 30} months`
  return days === 1 ? '1 day' : `${days} days`
}
