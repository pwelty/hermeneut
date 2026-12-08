// hermeneut.conf: an optional file at a project's root that widens (or narrows) what Hermeneut indexes there.
// One glob per line, relative to the project root. A line starting with ! leaves matching files out; anything else
// adds files. Blank lines and lines starting with # are ignored. The source's own include/exclude rules still apply,
// and ! lines apply to them too, so `!**` on its own drops the whole project. Hidden folders, secrets and anything that
// isn't Markdown, HTML or plain text are never indexed, whatever the file says.
import { readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import type { SourceConfig } from './config.ts'

export const CONF_FILE = 'hermeneut.conf'
export const CONF_MAX_BYTES = 16 * 1024
export const CONF_MAX_RULES = 200

export interface ProjectConf { include: string[]; exclude: string[]; issues: string[] }

export function parseProjectConf(text: string): ProjectConf {
  const out: ProjectConf = { include: [], exclude: [], issues: [] }
  for (const [i, rawLine] of text.split(/\r?\n/).entries()) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    if (out.include.length + out.exclude.length >= CONF_MAX_RULES) { out.issues.push(`line ${i + 1}: more than ${CONF_MAX_RULES} rules; the rest are ignored`); break }
    const neg = line.startsWith('!')
    let g = (neg ? line.slice(1) : line).trim().replace(/^\.\//, '').replace(/^\/+/, '')
    if (g.endsWith('/')) g += '**'
    if (!g || g.includes('\0') || g.includes('\\') || g.split('/').includes('..')) { out.issues.push(`line ${i + 1}: not a relative pattern`); continue }
    ;(neg ? out.exclude : out.include).push(g)
  }
  return out
}

/** The project's conf, or null when it has none. An unreadable or oversized file counts as an issue, not as no rules. */
export function readProjectConf(root: string): ProjectConf | null {
  const file = join(root, CONF_FILE)
  let size: number
  try { const st = statSync(file); if (!st.isFile()) return null; size = st.size } catch { return null }
  if (size > CONF_MAX_BYTES) return { include: [], exclude: [], issues: [`${CONF_FILE} is larger than ${CONF_MAX_BYTES} bytes; ignored`] }
  try { return parseProjectConf(readFileSync(file, 'utf8')) } catch { return { include: [], exclude: [], issues: [`${CONF_FILE} could not be read`] } }
}

/** The source as the scan sees it once the project's conf is applied. */
export function withProjectConf(src: SourceConfig, conf: ProjectConf): SourceConfig {
  if (!conf.include.length && !conf.exclude.length) return src
  return { ...src, include: [...src.include, ...conf.include], exclude: [...src.exclude, ...conf.exclude] }
}
