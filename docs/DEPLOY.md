# Deploying Hermeneut

How you host Hermeneut is your choice: it's a Node app with a SQLite file, so anything that can run Node and keep a
folder will do. Monitoring, backups, sign-in and deploys are yours to set up the way you already do them; Hermeneut
gives you a health endpoint (`/health/ready`), Prometheus-style metrics (`/metrics`) and an online `backup` command to
hook into. This page is tips plus one worked example, which you can copy, adapt or ignore.

- **On your own computer**, over a folder of projects: `npm run projects -- --root ~/Projects`. It binds to
  `127.0.0.1` and signs you in as yourself. Nothing else is needed; see the README.
- **Example: on a server, for your tailnet**, as described below: a small Docker Compose project reachable only
  over [Tailscale](https://tailscale.com), signs people in by their Tailscale identity, and reads your projects from a
  read-only Samba share on the machine that holds them. Everything for it is in [`deploy/tailscale/`](../deploy/tailscale/).

## How the server install fits together

Three containers share one network namespace, the Tailscale sidecar's. No host ports are published.

| Container | What it does |
|---|---|
| `ts` | Joins your tailnet as its own machine (`hermeneut` by default) and serves `https://hermeneut.<tailnet>` to `127.0.0.1:3000` with Tailscale Serve. Funnel is off. |
| `mirror` | Copies the projects' Markdown, HTML and plain text from the read-only Samba share every 2 minutes (rclone's SMB client, unprivileged). |
| `hermeneut` | Indexes that copy and serves the site on `127.0.0.1:3000`. Web server and scanner in one process. |

**Why a copy and not a mount.** The copier runs in the sidecar's namespace, where the file server is reachable over
the tailnet, so the Docker host itself needs no tailnet access, no CIFS helper and no `CAP_SYS_ADMIN`.

**Sign-in.** The `Tailscale-User-Login` header, trusted only from loopback, which only Tailscale Serve reaches. The
admin named in `.env` is admitted at first start. No header gives 401; a tailnet user who isn't a member gets 403.

**Data.** SQLite, in the app's own `data` volume. Most of it is a search index rebuilt from the projects. The only
state that can't be rebuilt is members, grants and settings, a few KB.

## What gets copied

In each top-level folder of the share: every `*.md`, `*.html` and `*.txt` file at any depth, minus build output and
dependency folders (`node_modules`, `vendor`, `dist`, `build`, `public`, `target`, virtualenvs, test reports and so
on), git worktrees (which repeat their main checkout), top-level `*.zip` folders, hidden folders, `secrets/` and
`credentials/`. To change any of that, set the `HERMENEUT_FILE_TYPES`, `HERMENEUT_SKIP_DIRS`,
`HERMENEUT_SKIP_PROJECTS`, `HERMENEUT_SKIP_WORKTREES` and `HERMENEUT_EXCLUDE` lines in `shared/.env` (see
[CONFIGURATION.md](CONFIGURATION.md#projects-mode-settings)); the copier and Hermeneut both follow them, and the next
`up.sh` (or `docker compose up -d`) applies them.

- A folder holding `hermeneut-exclude.txt` stays home: only that file is copied, so Hermeneut reports the project as
  opted out. Adding it later removes the project's documents within a few minutes.
- A folder with a `hermeneut.conf` also gets the files it names, minus its `!` patterns (format in
  [CONFIGURATION.md](CONFIGURATION.md)).
- Rules for your share in particular go in `/srv/apps/hermeneut/shared/mirror-filter.txt` (rclone filter syntax, read
  before the defaults). `up.sh` creates it empty.
- A new top-level folder is adopted as a project within about 2 minutes of arriving in the copy, with no restart.

## First install

You need a Linux host with Docker Compose, a tailnet, and the machine that holds your projects reachable on that
tailnet with Samba installed. Hermeneut never writes to the projects.

1. **Lay out the host.** As root: `mkdir -p /srv/apps/hermeneut/{releases,shared/secrets}`. Unpack a release (a
   commit) into `releases/<sha>/` and copy `deploy/tailscale/env.example` to `shared/.env`. Fill in `TAILNET`,
   `HERMENEUT_ADMIN` (your Tailscale login) and `PROJECTS_SMB_HOST` (the file server's tailnet address).
2. **Make the read-only share.** On the machine that holds the projects, as their owner, from a checkout of this
   repository: `sh deploy/tailscale/setup-share.sh <docker host> ~/projects`. It adds a `[hermeneut]` share (read
   only, one login with no shell), sets a random password and writes it straight to the Docker host's
   `shared/secrets/smb-password`. The password is never shown; to rotate it, run the script again.
3. **Start it.** Install [autodeploy](../deploy/autodeploy/README.md), which deploys every commit that passes CI and
   runs `deploy/tailscale/up.sh` for you. `up.sh` makes the metrics token, builds the images (tagged with the
   commit), starts the sidecar and the copier, waits for the first full copy, starts Hermeneut, waits until it's
   healthy, points `current` at the release and appends a line to `shared/receipts.log`.
4. **Approve the machine.** On the first start `up.sh` prints a `login.tailscale.com` link. Open it, approve the
   machine, and turn off key expiry for it. Or put a one-time auth key in `shared/.env` as `TS_AUTHKEY` first.
5. **Open** `https://hermeneut.<your tailnet>/`.

## Running it

Work in `/srv/apps/hermeneut/current/deploy/tailscale`, as root.

- **Update:** push to `main`. CI tests it and moves the `production` branch; autodeploy deploys it within a few
  minutes, with a backup first and an automatic rollback if the new version doesn't become healthy.
- **Roll back:** `autodeploy rollback hermeneut` (also pauses autodeploy until `autodeploy resume hermeneut`).
- **Status:** `docker compose ps`. `docker compose logs mirror` shows one line per copy; `docker compose logs
  hermeneut` shows scans and errors, never document text.
- **Admit someone:** `docker compose exec hermeneut node src/cli.ts admin member add --as <your login> --identity
  <their login> --role reader`.
- **Stop:** `docker compose stop` (volumes kept). **Remove:** `docker compose down -v` and delete the folder; on the
  file server remove the `[hermeneut]` block from `smb.conf` and the `hermeneut` login.

Resource use is small: about 200 MB for `hermeneut` at 2,500 documents and under 300 MB at 9,000. The limits in
`compose.yaml` are 2 GB for `hermeneut` (room for an online backup of a large index) and 256 MB each for the others.

## Backup and restore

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
