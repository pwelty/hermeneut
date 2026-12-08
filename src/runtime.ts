// Builds the runtime context from environment variables (see .env.example).
import { existsSync, readFileSync, writeFileSync, mkdirSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { randomBytes } from 'node:crypto'
import { ConfigStore } from './config.ts'
import { openDatabase } from './db.ts'
import { loadThemes } from './ui/theme.ts'
import type { Ctx } from './indexer.ts'

export function env(name: string, fallback?: string) {
  const v = process.env[name]
  if (v === undefined || v === '') { if (fallback === undefined) throw new Error(`Set ${name}`); return fallback }
  return v
}

export function runtime() {
  const configDir = resolve(env('HERMENEUT_CONFIG_DIR', 'config'))
  const dataDir = resolve(env('HERMENEUT_DATA_DIR', 'var'))
  const testMode = process.env.HERMENEUT_TEST_MODE === '1'
  mkdirSync(join(dataDir, 'tmp'), { recursive: true, mode: 0o700 })
  const themes = loadThemes()
  const config = new ConfigStore(configDir, [...themes.keys()], { testMode })
  // Test-mode isolation: refuse to run against configured live targets.
  if (testMode && process.env.HERMENEUT_LIVE_DATA_DIR && realpathSync(dataDir) === realpathSync(process.env.HERMENEUT_LIVE_DATA_DIR)) throw new Error('Test mode refuses to use the live data directory')
  if (!testMode) for (const s of config.sources.sources) if (s.checkout && !resolve(s.checkout).startsWith(dataDir + '/')) throw new Error(`Managed checkout for ${s.id} must live under HERMENEUT_DATA_DIR (${dataDir})`)
  const db = openDatabase(join(dataDir, 'hermeneut.sqlite'))
  const keyFile = join(dataDir, 'csrf.key')
  if (!existsSync(keyFile)) writeFileSync(keyFile, randomBytes(32).toString('hex'), { mode: 0o600 })
  const ctx: Ctx = { db, config, dataDir, testMode, gitIdentity: { name: env('HERMENEUT_GIT_NAME', 'Hermeneut'), email: env('HERMENEUT_GIT_EMAIL', 'hermeneut@localhost') } }
  return { ctx, themes, csrfSecret: readFileSync(keyFile, 'utf8').trim() }
}
