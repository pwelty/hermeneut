# autodeploy: publish a release, and it's live

Every Hermeneut release is installed on your server automatically, the way Vercel, Railway or Cloudflare deploy,
without GitHub ever reaching into your network. This is how the author runs his own copy: the same repository, the
same releases and the same steps as anyone else.

1. **CI** (`.github/workflows/ci.yml`) runs `npm ci`, the typecheck, the tests and this folder's tests on every pull
   request and every push to `main`. Pushes to `main` are only tested. When a release is published on GitHub, CI
   tests its commit again and, if it passes, moves the `production` branch to it, so `production` always points at
   the latest release. A pre-release, a red release or an older version never reaches it.
2. **autodeploy** on your Docker host asks GitHub every minute where `production` points (the repository is public,
   so it needs no key). When that's a commit it isn't running, it:
   - acquires one app transaction lock shared with manual deployment, then atomically publishes a private unpack stage into `/srv/apps/<app>/releases/<sha>` without replacing an existing release;
   - refuses upgrades unless the app-specific `COMPATIBLE` hook establishes safe old-code reactivation;
   - takes a verified backup of the running version into `shared/backups/auto/` (last 5 kept). If the backup
     fails, nothing is deployed;
   - activates the new release (for Hermeneut, `up.sh`: build, restart, wait until `/health/ready` is healthy);
   - runs the required release-specific `CHECK` against the actual container, packaged source and readiness SHA;
   - if activation/check fails, activates the previous release and runs the same `CHECK` with the previous SHA. Failed rollback retains a durable pending intent and rollback-failure flag; it is not reported healthy. Failed candidates are not automatically retried.
   Each outcome is a line in `shared/receipts.log` and in `journalctl -u autodeploy`. With an optional GitHub token
   it also shows up as a deployment to `production` on the repository page.

From publishing a release to running it is typically 3 to 6 minutes: a few minutes of CI, up to a minute until the
next check, then the build and health wait. To follow a fork instead, point `REPO` at it and give it the same CI.

## Day to day

Everything runs as root on the Docker host.

| | |
|---|---|
| What's live, what's pending | `autodeploy status` |
| Watch a deploy | `journalctl -fu autodeploy` |
| History | `/srv/apps/hermeneut/shared/receipts.log` |
| Roll back now | `autodeploy rollback hermeneut`: activates the previous release and pauses autodeploy for that app, so the next merge doesn't go out until you `autodeploy resume hermeneut`. Or publish a new release with the fix. |
| Hold deploys (stay on this release) | `autodeploy pause hermeneut` / `autodeploy resume hermeneut` |
| Try a failed commit again | `autodeploy retry hermeneut` |
| Install a release that changes the database | `autodeploy deploy hermeneut <sha> migrate`, after reading its notes (see below) |
| Manual deploy | `autodeploy deploy hermeneut <full-production-SHA>` (or `push.sh`): exact CI-promoted production head only; same backup/activation/check/rollback transaction, even while paused. For a prior accepted release use `rollback`, not an arbitrary archive. |
| Crash/interrupted transaction | Pending intent fences new runs. First inspect/drain surviving Docker/activation children under the app lock and verify actual runtime; then `autodeploy reconcile hermeneut` checks current without reactivating or restoring data. This is an explicit operator action, not an automatic replay. |

One `/run/lock/autodeploy-<app>.lock` covers previous-release discovery, preparation, backup, activation,
health/identity validation, receipt publication and rollback. Timer contention skips until another poll;
manual contention exits 75 without mutation. The activation child inherits fd8 and must not reacquire a different lock.
Legacy direct activation scripts are not a supported operator entrypoint; use the installed framework.
`pause` does not cancel/drain a transaction already running: pause, confirm the service is inactive and acquire the
same app lock before changing installed framework/configuration. Do not delete the lock filename.

The framework, not ACTIVATE, owns `current`, `accepted` (current/previous), `failed`, `pending`, and
`rollback-failed` state plus append-only receipts. State/backup publication is same-filesystem atomic and synced;
receipt failures stop before activation or trigger bounded code recovery afterward. App-generated historical
receipt lines remain readable; explicit rollback can fall back to those only until framework state exists.
A later successful poll does not clear the failed candidate: monitoring must read persistent state, not only exit code.

## Adding another app

autodeploy knows nothing about Hermeneut. Any app laid out like `/srv/apps/<app>/{releases,current,shared}` with a
script that starts a release and exits 0 only once it's healthy can use it after app-specific qualification:

1. Add `deploy/autodeploy/apps.d/<app>.conf` in that app's repository (copy `apps.d/hermeneut.conf`: `REPO`,
   `BRANCH=production`, `DIR`, `ACTIVATE`, required `CHECK`, upgrade `BACKUP` and `COMPATIBLE`, plus optional `KEEP_BACKUPS`, `GITHUB_TOKEN_FILE`).
   `CHECK` must validate the exact actual instance/image/source/SHA after candidate and previous activation; HTTP200 alone is insufficient.
   Existing apps require a nonempty validated backup. An explicitly stateless app may emit a small documented no-state manifest, not an empty successful backup.
2. Add a CI job that moves its exact tested main SHA to `production` after tests pass (copy the `release` job).
   `BRANCH=main` is refused; keep ordinary non-force promotion. The production branch was unprotected at initial
   qualification: CI-only writing is an operator convention, not a claim of enforced branch protection.
3. From a checkout that reaches the host: `deploy/autodeploy/remote-install.sh <user@host> <app>` (set
   `SSH_JUMP` to go through a jump host). It installs or updates the tool, makes the app's deploy key on the host and adds it
   to the repository with `gh` (or prints it to add by hand). Only install the fleet-reviewed framework revision:
   an app checkout is not authority to overwrite newer shared engine bytes. Existing configs and keys are preserved;
   upgrade old configs explicitly after pause/drain and protected backups. Install stable `checks/<app>.sh` under
   `/etc/autodeploy/checks` so previous releases receive the same independent check.

The tool itself is the single file `autodeploy`, installed at `/usr/local/sbin/autodeploy`, plus
`autodeploy.service` and `autodeploy.timer`. Config and keys live in `/etc/autodeploy` (mode 700), state in
`/var/lib/autodeploy`. It touches nothing else on the host.

## Migration and recovery boundary

`COMPATIBLE` is required before changing an existing app and before manual rollback. For Hermeneut it currently
requires byte-identical `migrations/` and `src/db.ts`. Any changed SQL or migration runner is held for separate
review of backward compatibility and recovery; it is not silently approved as additive. `autodeploy status` shows the
held release as failed and the log says so. Once you've read its notes, `autodeploy deploy <app> <sha> migrate`
installs that one release anyway (still the exact production head, still with the backup, CHECK and automatic
rollback; a `migration_approved=` receipt records it). The approval covers that release only. A later
`autodeploy rollback` across it is refused by the same `COMPATIBLE` check: going back means restoring the backup. Other startup data rewrites
also require app review: this predicate is deliberately conservative, not a generic proof of all application semantics.
Reactivating an old image never restores the database or configuration. No automatic destructive DB restore is provided.
Local predeploy archives do not replace scheduled off-host backups, verified restore drills or their monitoring.

Hermeneut CHECK compares the actual Compose service container/image ID, packaged Dockerfile COPY input hashes,
image build environment and live `/health/ready` JSON to the expected SHA, then rechecks container identity.
Code-only activation leaves the persistent Tailscale and mirror containers running (`--no-recreate` for dependency startup, `--no-deps` for application replacement); changing
those services requires its own qualified service update, not an incidental application release. The one exception is
the copier's own rules: a release whose `deploy/tailscale/mirror/` differs from the previous release's recreates the
mirror container on the new image (its volume and last copy are kept); the Tailscale sidecar is never recreated.
This isolation applies to the corrected activation script. A rollback to an older retained release executes
that immutable release's legacy `up.sh`, which can restart its own Tailscale/mirror dependencies; the app
transaction lock and stable identity/health CHECK still apply. Do not claim dependency-instance preservation
for that historical rollback, or rewrite old release bytes to make the claim true.
Source releases are intentionally retained: live sidecar bind mounts can name an earlier release's
`serve.json` or secret path even after the app changes. Activation does not prune source by age/current/PREV;
any later cleanup must inspect actual mount references. Backup retention remains `KEEP_BACKUPS` (default5).

## Showing deploys on GitHub (optional)

Create a fine-grained token for the repository with **Deployments: read and write**, and put it on the host at
`/etc/autodeploy/keys/github-token` (mode 600). Each deploy then appears under "Deployments → production" on the
repository page and on the commit, as in progress, success, or failure with the rollback noted. Without the file,
autodeploy skips this.

## Security

- GitHub can't reach the host, and nothing on the host listens for it. The host only makes outbound requests.
- The deploy key is read-only and per repository. Its private half is generated on the host and never leaves it.
- GitHub's SSH host key is pinned in `/etc/autodeploy/known_hosts`, and `install.sh` checks it against GitHub's
  published keys.
- The engine admits only `production`; the configured CI workflow alone is intended to move it (branch protection is a separate control). Pull requests, including ones from forks,
  run tests with read-only permissions and can't deploy.

## Tests

`sh deploy/autodeploy/test/autodeploy.test.sh` runs autodeploy against a throwaway repository and a fake app: first
deploy, no redeploy, backup before upgrade, rollback of an unhealthy commit, no retry until asked, pause and resume,
`rollback`, a busy app lock, a failed backup, two runs at once, and a held schema change installed with `migrate` (27 checks).
`python3 deploy/autodeploy/test/safety.test.py` adds 18 real-process regressions, including failing filesystem/archive
prerequisites, receipt/state failures, receipt-free ACTIVATE, candidate/rollback CHECK and both directions of held-backup
manual/automatic contention. The same tests fail unchanged original source at behavioral assertions.
`python3 deploy/autodeploy/test/check.test.py` exercises the actual Hermeneut CHECK with real Node and fake Docker/network
boundaries, including wrong SHA/image/source/container, nested source files and replacement races. These are isolated
qualification, not intentionally broken production releases.
`python3 deploy/autodeploy/test/up.test.py` adds one actual activation-command regression: candidate app
replacement preserves dependencies; unchanged earlier source fails that assertion. CI runs all four deployment
suites plus application tests/typecheck.

A minute timer schedules polls, not a one-minute fleet latency guarantee: the global runner remains serial and slow
app builds/copies can delay later apps. Persistent failed/pending state and missing/stale heartbeat need monitoring;
GitHub reporting remains best-effort and cannot substitute for that integration.
