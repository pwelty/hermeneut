// Git adapter. Observes the configured remote branch through a Hermeneut-owned bare cache and
// writes back with plumbing commands against a private temporary index: no shared working tree,
// no reset/stash/add-all, no force push, hooks disabled. Arguments are always arrays.
import { execFile } from 'node:child_process'
import { mkdirSync, existsSync, mkdtempSync, rmSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { SourceConfig } from '../config.ts'

export interface GitOptions { testMode?: boolean; tmpDir: string; identity?: { name: string; email: string } }
export class GitError extends Error {
  kind: 'auth' | 'unavailable' | 'rejected' | 'timeout' | 'other'
  constructor(kind: GitError['kind'], message: string) { super(message); this.kind = kind }
}

function redact(s: string) { return s.replace(/(https?:\/\/)[^@/\s]+@/g, '$1***@').replace(/(Authorization:)[^\n]*/gi, '$1 ***').slice(0, 400) }

export class GitSource {
  src: SourceConfig; opts: GitOptions; dir: string
  constructor(src: SourceConfig, opts: GitOptions) { this.src = src; this.opts = opts; this.dir = src.checkout! }
  get remoteRef() { return `refs/hermeneut/remote/${this.src.branch}` }
  repoPath(path: string) { return this.src.subdir ? `${this.src.subdir}/${path}` : path }

  private env() {
    const env: Record<string, string> = {
      PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: this.opts.tmpDir, GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_ASKPASS: '/bin/false', SSH_ASKPASS: '/bin/false', LC_ALL: 'C',
    }
    const extra: [string, string][] = [['core.hooksPath', '/dev/null'], ['protocol.allow', 'never'], ['protocol.https.allow', 'always'], ['protocol.ssh.allow', 'always'], ['core.fsmonitor', 'false'], ['gc.auto', '0'], ['transfer.fsckObjects', 'true']]
    if (this.opts.testMode) extra.push(['protocol.file.allow', 'always'])
    const ref = this.src.credential_ref
    if (ref) {
      const val = process.env[ref] ?? (process.env[ref + '_FILE'] ? readFileSync(process.env[ref + '_FILE']!, 'utf8').trim() : undefined)
      if (!val) throw new GitError('auth', `credential reference ${ref} is not available in the environment`)
      if (/^(ssh:|git@)/.test(this.src.remote!)) {
        // value is a path to a private key file; host keys must already be known (StrictHostKeyChecking=yes)
        env.GIT_SSH_COMMAND = `ssh -i ${JSON.stringify(val)} -o IdentitiesOnly=yes -o StrictHostKeyChecking=yes -o BatchMode=yes`
      } else {
        extra.push(['http.extraHeader', 'Authorization: Basic ' + Buffer.from('x-access-token:' + val).toString('base64')])
      }
    }
    env.GIT_CONFIG_COUNT = String(extra.length)
    extra.forEach(([k, v], i) => { env[`GIT_CONFIG_KEY_${i}`] = k; env[`GIT_CONFIG_VALUE_${i}`] = v })
    return env
  }

  run(args: string[], input?: Buffer | string, extraEnv: Record<string, string> = {}): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      const child = execFile('git', ['--no-replace-objects', '--git-dir', this.dir, ...args], { env: { ...this.env(), ...extraEnv }, timeout: 120_000, maxBuffer: 256 * 1024 * 1024, encoding: 'buffer' }, (err, stdout, stderr) => {
        if (!err) return resolve(stdout as Buffer)
        const msg = redact(String(stderr || err.message))
        const kind: GitError['kind'] = (err as any).killed ? 'timeout' : /Authentication|Permission denied|could not read Username|403/.test(msg) ? 'auth'
          : /\[rejected\]|non-fast-forward|fetch first|protected branch|pre-receive hook declined|failed to push/.test(msg) ? 'rejected'
          : /Could not resolve|unable to access|does not appear to be a git repository|Connection|No such file/.test(msg) ? 'unavailable' : 'other'
        reject(new GitError(kind, msg))
      })
      if (input !== undefined) child.stdin!.end(input)
    })
  }
  async text(args: string[], input?: string) { return (await this.run(args, input)).toString('utf8').trim() }

  async ensure() {
    if (!existsSync(join(this.dir, 'HEAD'))) {
      mkdirSync(this.dir, { recursive: true, mode: 0o700 })
      await new Promise<void>((res, rej) => execFile('git', ['init', '--bare', '-q', this.dir], { env: this.env() }, e => e ? rej(new GitError('other', redact(e.message))) : res()))
    }
  }
  /** Fetch the configured branch into a private ref; returns the observed commit. */
  async fetch(): Promise<string> {
    await this.ensure()
    await this.run(['fetch', '--quiet', '--no-tags', '--prune', '--no-recurse-submodules', '--', this.src.remote!, `+refs/heads/${this.src.branch}:${this.remoteRef}`])
    return this.text(['rev-parse', '--verify', `${this.remoteRef}^{commit}`])
  }
  async fetchBranch(branch: string, into: string) {
    await this.run(['fetch', '--quiet', '--no-tags', '--', this.src.remote!, `+refs/heads/${branch}:${into}`])
    return this.text(['rev-parse', '--verify', `${into}^{commit}`])
  }
  async commitTime(rev: string) { return this.text(['show', '-s', '--format=%cI', rev]) }
  /** Entries under subdir: {mode,type,blob,size,path(relative to subdir)} */
  async tree(rev: string) {
    const args = ['ls-tree', '-r', '-z', '-l', '--full-tree', rev]
    if (this.src.subdir) args.push('--', this.src.subdir + '/')
    const out = (await this.run(args)).toString('utf8')
    const prefix = this.src.subdir ? this.src.subdir + '/' : ''
    return out.split('\0').filter(Boolean).map(line => {
      const m = /^(\d+) (\w+) ([0-9a-f]+)\s+(-|\d+)\t([\s\S]+)$/.exec(line)!
      return { mode: m[1], type: m[2], blob: m[3], size: m[4] === '-' ? -1 : Number(m[4]), path: m[5].slice(prefix.length) }
    })
  }
  async blob(blob: string) { return this.run(['cat-file', 'blob', blob]) }
  async entryAt(rev: string, path: string): Promise<{ mode: string; blob: string } | null> {
    const out = (await this.run(['ls-tree', '-z', '--full-tree', rev, '--', this.repoPath(path)])).toString('utf8').split('\0')[0]
    if (!out) return null
    const m = /^(\d+) blob ([0-9a-f]+)\t/.exec(out)
    return m ? { mode: m[1], blob: m[2] } : null
  }
  async isAncestor(a: string, b: string) {
    try { await this.run(['merge-base', '--is-ancestor', a, b]); return true } catch (e: any) { if (e instanceof GitError && e.kind === 'other') return false; throw e }
  }
  async hasCommit(c: string) { try { await this.run(['cat-file', '-e', `${c}^{commit}`]); return true } catch { return false } }

  /** Build a commit replacing exactly one file on top of parent. */
  async buildCommit(parent: string, path: string, content: Buffer, message: string, trailers: Record<string, string>): Promise<{ commit: string; blob: string }> {
    const entry = await this.entryAt(parent, path)
    if (!entry) throw new GitError('other', 'target file missing at parent')
    const blob = await this.text(['hash-object', '-w', '--stdin'], content as any)
    const tmp = mkdtempSync(join(this.opts.tmpDir, 'idx-'))
    try {
      const idx = { GIT_INDEX_FILE: join(tmp, 'index') }
      await this.run(['read-tree', parent], undefined, idx)
      await this.run(['update-index', '--cacheinfo', `${entry.mode},${blob},${this.repoPath(path)}`], undefined, idx)
      const tree = (await this.run(['write-tree'], undefined, idx)).toString().trim()
      const id = this.opts.identity ?? { name: 'Hermeneut', email: 'hermeneut@localhost' }
      const body = message.trim() + '\n\n' + Object.entries(trailers).map(([k, v]) => `${k}: ${v.replace(/[\r\n]/g, ' ')}`).join('\n') + '\n'
      const commit = (await this.run(['commit-tree', tree, '-p', parent, '-F', '-'], body, {
        GIT_AUTHOR_NAME: id.name, GIT_AUTHOR_EMAIL: id.email, GIT_COMMITTER_NAME: id.name, GIT_COMMITTER_EMAIL: id.email,
      })).toString().trim()
      return { commit, blob }
    } finally { rmSync(tmp, { recursive: true, force: true }) }
  }
  /** Non-force push of a commit to an explicit branch. */
  async push(commit: string, branch: string) {
    await this.run(['push', '--quiet', '--no-verify', '--porcelain', '--', this.src.remote!, `${commit}:refs/heads/${branch}`])
  }
}
