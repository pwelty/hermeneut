#!/bin/sh
# Nightly export for an off-host backup (run as root on the Docker host, for example through a forced-command SSH key
# from your backup machine's timer). Writes ONE tar stream to stdout; progress and errors go to stderr. Exit 0 only after
# Hermeneut has made an online SQLite backup, checked its integrity and written checksums for every file.
#   ssh docker-host sudo -n sh /srv/apps/hermeneut/current/deploy/tailscale/backup-export.sh | restic backup --stdin --stdin-filename hermeneut.tar
# The tar holds hermeneut-<time>/ (database, config, themes, manifest.json), the deployed revision and .env (no
# passwords in it). Not included, because they are regenerated rather than restored: secrets/ (rerun
# setup-share.sh, up.sh makes a new metrics token), the Tailscale state (re-approve the machine) and the mirror
# volume (the copier rebuilds it from the share). The app keeps running throughout.
set -eu
cd "$(dirname "$0")"
exec 9>/run/lock/hermeneut-backup.lock
flock -n 9 || { echo "Another Hermeneut backup is running." >&2; exit 75; }
tmp=$(mktemp -d /var/tmp/hermeneut-backup.XXXXXX); name=
cleanup() { rm -rf "$tmp"; [ -z "$name" ] || docker compose exec -T hermeneut rm -rf "/data/backups/$name" >/dev/null 2>&1 || true; }
trap cleanup EXIT INT TERM
report=$(docker compose exec -T hermeneut node src/cli.ts backup --out /data/backups)
name=$(printf '%s' "$report" | sed -n 's#.*"dir": "/data/backups/\([^"]*\)".*#\1#p')
[ -n "$name" ] || { echo "Backup did not report a directory." >&2; exit 1; }
printf '%s' "$report" | grep -q '"integrity": "ok"' || { echo "Backup integrity check did not pass." >&2; exit 1; }
docker compose cp "hermeneut:/data/backups/$name" "$tmp/$name" >/dev/null
cp ../../DEPLOYED "$tmp/DEPLOYED" 2>/dev/null || true
cp .env "$tmp/env"
chmod -R go-rwx "$tmp"
echo "Exported $name ($(du -sk "$tmp" | cut -f1) KB)." >&2
tar -C "$tmp" -cf - .
