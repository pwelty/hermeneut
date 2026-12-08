// Trusted theme manifests (themes/<id>/theme.yaml) and token → CSS variable resolution.
// Precedence: manifest → shared appearance override (views.yaml) → personal cookie (theme/density only).
import { readdirSync, readFileSync, existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseDocument } from 'yaml'
import { TOKEN_COLORS, FONT_IDS, type ViewsConfig, type Appearance } from '../config.ts'

export const THEMES_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'themes')
export interface Theme { id: string; label: string; shell: 'library' | 'reading'; results: string[]; description: string; tokens: Record<string, any> }

export const FONT_STACKS: Record<typeof FONT_IDS[number], string> = {
  'system-sans': 'system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif',
  'system-serif': 'ui-serif, Georgia, Cambria, "Times New Roman", serif',
  'system-mono': 'ui-monospace, "SF Mono", Menlo, Consolas, "Liberation Mono", monospace',
  humanist: 'Seravek, "Gill Sans Nova", Ubuntu, Calibri, "DejaVu Sans", source-sans-pro, sans-serif',
  transitional: 'Charter, "Bitstream Charter", "Sitka Text", Cambria, serif',
  slab: 'Rockwell, "Rockwell Nova", "Roboto Slab", "DejaVu Serif", "Sitka Small", serif',
}

export function loadThemes(dir = THEMES_DIR): Map<string, Theme> {
  const out = new Map<string, Theme>()
  for (const id of readdirSync(dir)) {
    const f = join(dir, id, 'theme.yaml')
    if (!existsSync(f)) continue
    const t = parseDocument(readFileSync(f, 'utf8'), { uniqueKeys: true }).toJS() as Theme
    if (t.id !== id || !['library', 'reading'].includes(t.shell)) throw new Error(`Invalid theme manifest ${f}`)
    out.set(id, t)
  }
  return out
}

export interface Resolved { theme: Theme; tokens: Record<string, any>; layout: string; results: string; density: string }
export function resolveAppearance(themes: Map<string, Theme>, views: ViewsConfig, prefs: { theme?: string; density?: string }): Resolved {
  const id = prefs.theme && views.themes.includes(prefs.theme) && themes.has(prefs.theme) ? prefs.theme : views.default_theme
  const theme = themes.get(id) ?? [...themes.values()][0]
  const shared: Appearance = views.appearance[theme.id] ?? {}
  const tokens = { ...theme.tokens, ...(shared.tokens ?? {}) }
  return {
    theme, tokens,
    layout: shared.layout ?? (theme.shell === 'reading' ? 'reading' : views.defaults.layout),
    results: shared.results ?? views.defaults.results,
    density: prefs.density === 'compact' || prefs.density === 'comfortable' ? prefs.density : shared.density ?? views.defaults.density,
  }
}

export function tokenCss(r: Resolved) {
  const t = r.tokens
  const lines = TOKEN_COLORS.map(k => `--${k}:${/^#[0-9a-fA-F]{6,8}$/.test(t[k]) ? t[k] : '#888888'};`)
  const font = (k: string, fb: keyof typeof FONT_STACKS) => FONT_STACKS[(t[k] in FONT_STACKS ? t[k] : fb) as keyof typeof FONT_STACKS]
  const n = (k: string, lo: number, hi: number, d: number) => { const v = Number(t[k]); return Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : d }
  const density = r.density === 'compact' ? 0.8 : 1
  lines.push(`--font-body:${font('font_body', 'system-sans')};`, `--font-heading:${font('font_heading', 'system-sans')};`, `--font-mono:${font('font_mono', 'system-mono')};`)
  lines.push(`--font-size:${n('font_size', 12, 24, 16)}px;`, `--line-height:${n('line_height', 1.2, 2.2, 1.5)};`, `--content-width:${n('content_width', 40, 100, 60)}rem;`, `--space:${(n('spacing', 0.75, 1.5, 1) * density).toFixed(3)}rem;`, `--radius:${n('radius', 0, 16, 4)}px;`)
  return `:root{${lines.join('')}}`
}
