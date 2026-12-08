// What projects mode walks: which folders are projects, which file types are read, and which folders and files are
// skipped. Every setting comes from an environment variable with a default that suits most machines; the Docker
// deployment's copier (deploy/tailscale/mirror/mirror.sh) reads the same variables, so the two never disagree.
// docs/CONFIGURATION.md ("Projects mode settings") is the reference. A list value replaces the default; a value that
// starts with + is added to it; `none` empties it. Hidden folders, .env files and secret folders are never read.
import { existsSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { minimatch } from 'minimatch'
import type { Media } from './parse.ts'
import { STOP_FILE } from './discovery.ts'

export const DEFAULTS = {
  HERMENEUT_FILE_TYPES: ['md', 'html', 'txt'],
  // Build output, dependencies, virtualenvs, test reports and translations rather than the project's own docs.
  HERMENEUT_SKIP_DIRS: ['node_modules', 'bower_components', 'vendor', 'dist', 'build', 'build-*', 'out', 'public', 'target', '_site',
    'coverage', 'htmlcov', 'playwright-report', 'test-results', 'venv', '__pycache__', 'site-packages', 'SourcePackages', 'DerivedData', 'i18n'],
  // Text files that are tool inputs rather than documents.
  HERMENEUT_EXCLUDE: ['**/requirements*.txt', '**/robots.txt', '**/CMakeLists.txt', '**/LICENSE.txt', '**/llms.txt'],
  // Top-level folders that aren't projects (unpacked archives).
  HERMENEUT_SKIP_PROJECTS: ['*.zip'],
}
export const FILE_TYPES: Record<string, Media> = { md: 'markdown', markdown: 'markdown', html: 'html', htm: 'html', txt: 'text' }
/** Never indexed, whatever the settings say. */
export const ALWAYS_EXCLUDE = ['.env*', '**/.env*', '**/secrets/**', '**/credentials/**']

export interface WalkSettings {
  fileTypes: string[]; skipDirs: string[]; exclude: string[]; skipProjects: string[]; skipWorktrees: boolean
}
type Env = Record<string, string | undefined>

/** A comma-separated list: empty or unset means the default, `+a,b` adds to it, `none` empties it. */
export function list(env: Env, name: keyof typeof DEFAULTS): string[] {
  const raw = (env[name] ?? '').trim()
  const parse = (s: string) => s.split(',').map(x => x.trim()).filter(Boolean)
  if (!raw) return [...DEFAULTS[name]]
  if (raw === 'none') return []
  if (raw.startsWith('+')) return [...new Set([...DEFAULTS[name], ...parse(raw.slice(1))])]
  return parse(raw)
}

export function walkSettings(env: Env = process.env): WalkSettings {
  const fileTypes = list(env, 'HERMENEUT_FILE_TYPES').map(t => t.replace(/^\*?\./, '').toLowerCase())
  const unknown = fileTypes.filter(t => !FILE_TYPES[t])
  if (unknown.length) throw new Error(`HERMENEUT_FILE_TYPES: ${unknown.join(', ')} not supported (use any of ${Object.keys(FILE_TYPES).join(', ')})`)
  if (!fileTypes.length) throw new Error('HERMENEUT_FILE_TYPES: at least one file type is needed')
  const skipDirs = list(env, 'HERMENEUT_SKIP_DIRS')
  for (const d of skipDirs) if (d.includes('/')) throw new Error(`HERMENEUT_SKIP_DIRS: ${d} is a path; give folder names (globs allowed), or use HERMENEUT_EXCLUDE for paths`)
  const wt = (env.HERMENEUT_SKIP_WORKTREES ?? '').trim().toLowerCase()
  if (wt && !['true', 'false', '1', '0', 'yes', 'no'].includes(wt)) throw new Error('HERMENEUT_SKIP_WORKTREES must be true or false')
  return { fileTypes, skipDirs, exclude: list(env, 'HERMENEUT_EXCLUDE'), skipProjects: list(env, 'HERMENEUT_SKIP_PROJECTS'), skipWorktrees: !['false', '0', 'no'].includes(wt) }
}

/** A git worktree: a folder whose .git is a file pointing at another checkout, so its docs repeat that checkout's. */
export function isWorktree(dir: string) {
  try { return statSync(join(dir, '.git')).isFile() } catch { return false }
}

/** Whether a top-level folder under a root is skipped by the settings (not counting hermeneut-exclude.txt). */
export function skipProject(s: WalkSettings, name: string, path: string) {
  return s.skipProjects.some(g => minimatch(name, g, { dot: true })) || (s.skipWorktrees && isWorktree(path))
}

/** The folder source's rules for one project. Worktrees one level down are left out by name. */
export function projectRules(s: WalkSettings, projectDir: string) {
  const include = s.fileTypes.map(t => `**/*.${t}`)
  const exclude = [...ALWAYS_EXCLUDE, ...s.skipDirs.map(d => `**/${d}/**`), STOP_FILE, ...s.exclude]
  if (s.skipWorktrees && existsSync(projectDir)) {
    let names: string[] = []
    try { names = readdirSync(projectDir) } catch { }
    for (const n of names.sort()) if (!n.startsWith('.') && isWorktree(join(projectDir, n))) exclude.push(`${n.replace(/[*?[\]{}()!+@\\]/g, c => `\\${c}`)}/**`)
  }
  const formats = [...new Set(s.fileTypes.map(t => FILE_TYPES[t]))]
  return { include, exclude, formats }
}
