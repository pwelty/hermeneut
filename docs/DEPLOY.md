# Deploying Hermeneut

Hermeneut is a small Node app (a web process and a scanner) and a SQLite file over folders you already have. The project publishes the source and
tagged releases; how you reach it, back it up, update it and watch it is your choice. This page has the core install,
which is all you need, then how I run my own copy, as add-ons you can copy or ignore.

## On your own computer

`npm start -- --root ~/Projects`, as in the README. It binds to `127.0.0.1` and signs you in as yourself.

## With Docker

`compose.yaml` runs the same folder mode in a container, over one folder on the machine, read-only:

```sh
git clone https://github.com/pwelty/hermeneut.git && cd hermeneut
git checkout production      # the latest release; or a version tag, or stay on main for the newest
cp .env.example .env         # set HERMENEUT_FOLDER to your folder; every other line is optional
docker compose up -d --build # then open http://127.0.0.1:3000
```

Without `HERMENEUT_FOLDER` it shows the made-up samples in `examples/projects`. The index and settings live in the
`data` volume; nothing is written to your folder. It uses host networking so that Hermeneut listens on the machine's
own `127.0.0.1`, which keeps sign-in safe: that needs Linux, or Docker Desktop with host networking turned on (on a
Mac, `npm start` is simpler).

- **Sign-in.** By default whoever reaches `127.0.0.1` on the machine is the admin. To share it with your tailnet, run
  `tailscale serve --bg --https=443 http://127.0.0.1:3000` on the machine and set `HERMENEUT_AUTH_MODE=tailscale`,
  `HERMENEUT_ADMIN` (your Tailscale login) and `HERMENEUT_ORIGIN` (`https://<machine>.<tailnet>.ts.net`) in `.env`.
  Anyone else who reaches it gets 403 until you admit them:
  `docker compose exec hermeneut node src/cli.ts admin member add --as <you> --identity <them> --role reader`.
  Any other proxy that verifies people and talks to `127.0.0.1` can do the same job.
- **What it reads.** The `HERMENEUT_*` lines in `.env` ([CONFIGURATION.md](CONFIGURATION.md#projects-mode-settings));
  `docker compose up -d` applies a change.
- **Health.** `GET /health/ready` answers 200 once the database is up and migrated, with the running revision. Point
  any uptime check at it. `/metrics` has Prometheus metrics behind a token ([MONITORING.md](MONITORING.md)).
- **Backups.** The only state that can't be rebuilt from your folder is members, grants and settings, a few KB; the
  rest is a search index. `docker compose exec hermeneut node src/cli.ts backup --out /data/backup` writes an online
  backup with a checksummed manifest while it runs; copy it off the machine with whatever you already use.

## Versions and updates

Each release has a version, a git tag (`v1.1.0`), notes on the GitHub Releases page and an entry in `CHANGELOG.md`.
`/health/ready` reports the commit that is running.

- **Update by hand:** take a backup, then `git fetch --tags && git checkout <new tag> && docker compose up -d --build`
  (or `git pull` and `npm ci` for `npm start`). The database migrates itself at start-up. Migrations only move
  forward, so going back to an older version means restoring the backup taken before the update.
  The changelog says when a release changes the database (1.1.0 and 1.5.0 do).
- **Update automatically:** the `production` branch on GitHub always points at the latest release (CI moves it only
  when a release is published and its tests pass), so anything that follows a branch can follow releases. My own
  server does that with autodeploy, below; a scheduled `git pull` of `production` works too.
- **Cut a release** (maintainers): add the notes under "Unreleased" in `CHANGELOG.md`, move them under the new version,
  set `version` in `package.json`, push to `main`, then publish a GitHub release with a new tag on that commit
  (`gh release create v1.2.0 --target main --notes-file …`). Pushes to `main` are tested but go nowhere; publishing
  the release is what sends it out.

## How I run mine

None of this is needed, and you can set all of it up your own way. But I care about five things on my own server, so
here is how I do them. Everything is in [`deploy/`](../deploy/), off until you copy it, and my server is installed
from the public repository and its releases exactly as described here.

1. **It's on my tailnet as its own machine.** A Tailscale sidecar joins the tailnet as `hermeneut` and serves
   `https://hermeneut.<my tailnet>` with a real certificate; Hermeneut runs inside the sidecar's network namespace, so
   no port is open on the host at all. Files: [`deploy/tailscale/compose.yaml`](../deploy/tailscale/compose.yaml),
   which takes the core `hermeneut` service from `compose.yaml` unchanged and adds the `ts` and `mirror` services,
   and `serve.json`.
2. **It reads my projects from another machine.** My projects live on a different server, so a copier container
   fetches their Markdown, HTML and text from a read-only Samba share every two minutes, and Hermeneut indexes the
   copy. Files: `deploy/tailscale/mirror/` and `setup-share.sh`.
3. **It updates itself to each release.** [autodeploy](../deploy/autodeploy/README.md) checks the `production` branch
   every minute. When a release lands there it backs up the running version, builds and starts the new one, checks
   it, and rolls back automatically if it doesn't become healthy. Files: `deploy/autodeploy/` and
   `deploy/tailscale/up.sh`.
4. **It's backed up off the machine every night.** Another machine logs in with an SSH key that can only run one
   command, a two-line wrapper that runs `/srv/apps/hermeneut/current/deploy/tailscale/backup-export.sh`, saves the
   tar it prints and hands it to restic. A heartbeat tells monitoring when the last one succeeded. Now and then I
   check one with `restore-test.sh`.
5. **I can see how it's doing in Grafana.** Prometheus scrapes `/metrics`, a blackbox probe checks `/health/ready`,
   and ten alert rules and a dashboard sit in [`deploy/monitoring/`](../deploy/monitoring/), explained in
   [MONITORING.md](MONITORING.md).

The rest of this page is the detail of that setup.

## My setup: how it fits together

Three containers share one network namespace, the Tailscale sidecar's. No host ports are published.

| Container | What it does |
|---|---|
| `ts` | Joins your tailnet as its own machine (`hermeneut` by default) and serves `https://hermeneut.<tailnet>` to `127.0.0.1:3000` with Tailscale Serve. Funnel is off. |
| `mirror` | Copies the projects' Markdown, HTML and plain text from the read-only Samba share every 2 minutes (rclone's SMB client, unprivileged). |
| `hermeneut` | Indexes that copy and serves the site on `127.0.0.1:3000`. The web server and the scanner are two processes in this container, so pages keep answering during a scan; if either stops, the container restarts both. |

**Why a copy and not a mount.** The copier runs in the sidecar's namespace, where the file server is reachable over
the tailnet, so the Docker host itself needs no tailnet access, no CIFS helper and no `CAP_SYS_ADMIN`.

**Sign-in.** The `Tailscale-User-Login` header, trusted only from loopback, which only Tailscale Serve reaches. The
admin named in `.env` is admitted at first start. No header gives 401; a tailnet user who isn't a member gets 403.

**Data.** SQLite, in the app's own `data` volume. Most of it is a search index rebuilt from the projects. The only
state that can't be rebuilt is members, grants and settings, a few KB.

## My setup: what gets copied

In each top-level folder of the share: every `*.md`, `*.html` and `*.txt` file at any depth, minus build output and
dependency folders (`node_modules`, `vendor`, `dist`, `build`, `public`, `target`, virtualenvs, test reports and so
on), git worktrees (which repeat their main checkout), top-level `*.zip` folders, hidden folders, `secrets/` and
`credentials/`. To change any of that, set the `HERMENEUT_FILE_TYPES`, `HERMENEUT_SKIP_DIRS`,
`HERMENEUT_SKIP_PROJECTS`, `HERMENEUT_SKIP_WORKTREES` and `HERMENEUT_EXCLUDE` lines in `shared/.env` (see
[CONFIGURATION.md](CONFIGURATION.md#projects-mode-settings)); the copier and Hermeneut both follow them (except
`HERMENEUT_EXCLUDE`, which only Hermeneut applies: those files are copied but not indexed), and the next `up.sh`
(or `docker compose up -d`) applies them.

- A folder holding `hermeneut-exclude.txt` stays home: only that file is copied, so Hermeneut reports the project as
  opted out. Adding it later removes the project's documents within a few minutes.
- A folder with a `hermeneut.conf` also gets the files it names, minus its `!` patterns (format in
  [CONFIGURATION.md](CONFIGURATION.md)).
- Rules for your share in particular go in `/srv/apps/hermeneut/shared/mirror-filter.txt` (rclone filter syntax, read
  before the defaults). `up.sh` creates it empty.
- A new top-level folder is adopted as a project within about 2 minutes of arriving in the copy, with no restart.

## My setup: first install

You need a Linux host with Docker Compose, a tailnet, and the machine that holds your projects reachable on that
tailnet with Samba installed. Hermeneut never writes to the projects.

1. **Lay out the host.** As root: `mkdir -p /srv/apps/hermeneut/shared/secrets` and, from a checkout of the latest
   release, copy `deploy/tailscale/env.example` to `/srv/apps/hermeneut/shared/.env` (mode 600). Fill in `TAILNET`,
   `HERMENEUT_ADMIN` (your Tailscale login) and `PROJECTS_SMB_HOST` (the file server's tailnet address).
2. **Make the read-only share.** On the machine that holds the projects, as their owner, from a checkout of this
   repository: `sh deploy/tailscale/setup-share.sh <docker host> ~/projects`. It adds a `[hermeneut]` share (read
   only, one login with no shell), sets a random password and writes it straight to the Docker host's
   `shared/secrets/smb-password`. The password is never shown; to rotate it, run the script again.
3. **Start it.** From a checkout of the latest release, as root: `sh deploy/autodeploy/install.sh hermeneut`. It
   installs [autodeploy](../deploy/autodeploy/README.md), which installs the release `production` points at, and each
   one after it, by running `deploy/tailscale/up.sh` for you (it prints a deploy key you can ignore: the repository is
   public). `up.sh` makes the metrics token, builds the images (tagged with the
   commit), starts the sidecar and the copier, waits for the first full copy, starts Hermeneut, waits until it's
   healthy, points `current` at the release and appends a line to `shared/receipts.log`.
4. **Approve the machine.** On the first start `up.sh` prints a `login.tailscale.com` link. Open it, approve the
   machine, and turn off key expiry for it. Or put a one-time auth key in `shared/.env` as `TS_AUTHKEY` first.
5. **Open** `https://hermeneut.<your tailnet>/`.

## My setup: running it

Work in `/srv/apps/hermeneut/current/deploy/tailscale`, as root.

- **Update:** nothing to do. When a release is published, CI moves `production` to it and autodeploy installs it
  within a few minutes, with a backup first and an automatic rollback if it doesn't become healthy. `autodeploy pause
  hermeneut` holds you on the current release.
- **A release that changes the database:** autodeploy holds any release whose `migrations/` or `src/db.ts` differ from
  the running one, because rolling back would leave older code on a newer schema, and `autodeploy status` shows it as
  failed. Read the release notes, then install it on purpose with `autodeploy deploy hermeneut <sha> migrate`: it still
  takes the backup first and checks the result.
- **Roll back:** `autodeploy rollback hermeneut` (also pauses autodeploy until `autodeploy resume hermeneut`).
- **Status:** `docker compose ps`. `docker compose logs mirror` shows one line per copy; `docker compose logs
  hermeneut` shows scans and errors, never document text.
- **Admit someone:** `docker compose exec hermeneut node src/cli.ts admin member add --as <your login> --identity
  <their login> --role reader`.
- **Stop:** `docker compose stop` (volumes kept). **Remove:** `docker compose down -v` and delete the folder; on the
  file server remove the `[hermeneut]` block from `smb.conf` and the `hermeneut` login.

Resource use is small: about 200 MB for `hermeneut` at 2,500 documents and under 300 MB at 9,000. The limits in
`compose.yaml` are 2 GB for `hermeneut` (room for an online backup of a large index) and 256 MB each for the others.

## My setup: backup and restore

- **What:** the SQLite database through SQLite's online backup API, plus the generated config and themes, with a
  `manifest.json` of SHA-256 checksums and the integrity-check result. Secrets, the Tailscale state and the copy are
  regenerated rather than restored. The app keeps running while it backs up.
- **Export:** `sh backup-export.sh > hermeneut.tar` writes one verified tar to standard output, ready to pipe into
  restic or anything else. It exits 0 only after the integrity check passes.
- **Restore drill:** `sh restore-test.sh hermeneut.tar` checks a backup in a throwaway container with no network:
  checksums, integrity, members and grants present, index rebuilt.
- **Real restore:** stop `hermeneut`, run `node src/cli.ts restore --from <backup dir> --into <empty dir>` in a
  scratch container, then copy the restored `var/hermeneut.sqlite` and `config/` into the `data` volume under
  `/data/projects/` and start again.

Monitoring (metrics, alert rules and a Grafana dashboard) is in [MONITORING.md](MONITORING.md).
