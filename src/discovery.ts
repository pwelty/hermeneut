// Discovery: enumerate candidate project directories under configured roots (never indexes them).
// A directory containing STOP_FILE at its root has opted out and is reported as excluded.
import { readdirSync, statSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { CONF_FILE } from './projectconf.ts'

export const STOP_FILE = 'hermeneut-exclude.txt'
export interface Candidate { path: string; name: string; git: boolean; excluded: boolean; conf: boolean }

/** Directories under `root` down to `maxDepth` (1 = immediate children). Hidden dirs and node_modules are skipped;
 *  a Git repository or opted-out directory is not descended into. */
export function discoverCandidates(root: string, maxDepth = 1, limit = 500): Candidate[] {
  const out: Candidate[] = []
  const walk = (dir: string, depth: number) => {
    if (depth > maxDepth || out.length >= limit) return
    let names: string[] = []
    try { names = readdirSync(dir).sort() } catch { return }
    for (const n of names) {
      if (n.startsWith('.') || n === 'node_modules' || out.length >= limit) continue
      const full = join(dir, n)
      try { if (!statSync(full).isDirectory()) continue } catch { continue }
      const git = existsSync(join(full, '.git'))
      const excluded = existsSync(join(full, STOP_FILE))
      out.push({ path: full, name: n, git, excluded, conf: existsSync(join(full, CONF_FILE)) })
      if (!git && !excluded) walk(full, depth + 1)
    }
  }
  walk(root, 1)
  return out
}
