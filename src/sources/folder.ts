// Folder adapter: read-only filesystem observation of a registered root. Symlinks are skipped,
// realpaths must stay inside the root, and reads compare stat before/after to avoid torn bytes.
import { lstatSync, readdirSync, realpathSync, openSync, readSync, fstatSync, closeSync, constants } from 'node:fs'
import { join, sep } from 'node:path'

export interface FolderEntry { path: string; size: number; mtimeMs: number }
export interface Enumeration { entries: FolderEntry[]; complete: boolean; errors: { path: string; reason: string }[]; skipped: { path: string; reason: string }[] }

/** `descend(relDir)` may prune directories that cannot contain an included path. */
export function enumerateFolder(root: string, limit: number, descend: (rel: string) => boolean = () => true): Enumeration {
  const out: Enumeration = { entries: [], complete: true, errors: [], skipped: [] }
  let realRoot: string
  try { realRoot = realpathSync(root) } catch (e: any) { return { entries: [], complete: false, errors: [{ path: '', reason: e.code ?? 'unavailable' }], skipped: [] } }
  const walk = (rel: string) => {
    let names: string[]
    try { names = readdirSync(join(realRoot, rel)) } catch (e: any) { out.complete = false; out.errors.push({ path: rel, reason: e.code ?? 'unreadable' }); return }
    for (const name of names.sort()) {
      const r = rel ? `${rel}/${name}` : name
      let st
      try { st = lstatSync(join(realRoot, r)) } catch (e: any) { out.complete = false; out.errors.push({ path: r, reason: e.code ?? 'unreadable' }); continue }
      if (st.isSymbolicLink()) { out.skipped.push({ path: r, reason: 'symlink' }); continue }
      if (st.isDirectory()) {
        if (name === '.git' || name === 'node_modules') { out.skipped.push({ path: r, reason: 'excluded-directory' }); continue }
        if (!descend(r)) continue
        walk(r)
      } else if (st.isFile()) {
        if (out.entries.length >= limit) { out.complete = false; out.errors.push({ path: r, reason: 'document-limit' }); return }
        out.entries.push({ path: r, size: st.size, mtimeMs: st.mtimeMs })
      } else out.skipped.push({ path: r, reason: 'not-regular-file' })
    }
  }
  walk('')
  return out
}

/** Read a file without following symlinks; retry if it changes while being read. */
export function readStable(root: string, rel: string, maxBytes: number): { bytes: Buffer; mtimeMs: number; unstable: boolean } | { error: string } {
  const realRoot = realpathSync(root)
  const full = join(realRoot, rel)
  for (let attempt = 0; attempt < 3; attempt++) {
    let fd: number
    try { fd = openSync(full, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)) } catch (e: any) { return { error: e.code ?? 'unreadable' } }
    try {
      const real = realpathSync(full)
      if (real !== full && !real.startsWith(realRoot + sep)) return { error: 'outside-root' }
      const before = fstatSync(fd)
      if (!before.isFile()) return { error: 'not-regular-file' }
      if (before.size > maxBytes) return { error: 'too-large' }
      const buf = Buffer.alloc(before.size)
      let off = 0
      while (off < before.size) { const n = readSync(fd, buf, off, before.size - off, off); if (n === 0) break; off += n }
      const after = fstatSync(fd)
      const st2 = lstatSync(full)
      if (after.size === before.size && after.mtimeMs === before.mtimeMs && st2.ino === before.ino && off === before.size) return { bytes: buf, mtimeMs: before.mtimeMs, unstable: false }
    } finally { closeSync(fd) }
  }
  return { error: 'unstable' }
}
