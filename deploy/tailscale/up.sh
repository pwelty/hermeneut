#!/bin/sh
# Activates one release (autodeploy, or push.sh through it, calls it as root). Layout under /srv/apps/hermeneut:
#   releases/<sha>/   one immutable copy per deployed revision (retained for bind mounts/recovery)
#   current           symlink to the release that is running
#   shared/           .env, secrets/ (smb-password, metrics-token), mirror-filter.txt and receipts.log, kept across releases
# Builds the images (tagged with the revision), starts the sidecar and the copier (recreating the copier when mirror/ changed), shows the Tailscale sign-in link
# if the machine still needs approving, waits for the first full copy, restarts Hermeneut and waits until it is
# healthy, then points `current` at this release and records a receipt. Volumes are never touched.
#   sh releases/<sha>/deploy/tailscale/up.sh <sha>
set -eu
cd "$(dirname "$0")"
SHA=${1:?commit sha}
REL=$(cd ../.. && pwd)
DIR=$(dirname "$(dirname "$REL")")
SHARED=$DIR/shared
# Only the framework may activate. Direct invocations join the same full transaction,
# not a separate check-then-reacquire lock. fd8 is inherited by all activation children.
if [ "${AUTODEPLOY_LOCKED_APP:-}" != hermeneut ] ||
   [ "$(readlink /proc/self/fd/8 2>/dev/null || true)" != "${AUTODEPLOY_LOCKS:-/run/lock}/autodeploy-hermeneut.lock" ]; then
  exec /usr/local/sbin/autodeploy deploy hermeneut "$SHA"
fi
flock -n -E 75 8
[ -s "$SHARED/secrets/smb-password" ] || { echo "Missing $SHARED/secrets/smb-password: run setup-share.sh on the file server first."; exit 1; }
umask 077
[ -f "$SHARED/.env" ] || { cp env.example "$SHARED/.env"; echo "Created $SHARED/.env from env.example."; }
{ grep -v '^HERMENEUT_BUILD_SHA=' "$SHARED/.env"; echo "HERMENEUT_BUILD_SHA=$SHA"; } > "$SHARED/.env.new" && mv "$SHARED/.env.new" "$SHARED/.env"
# An installation already running keeps its Docker network when the default (HERMENEUT_SUBNET) changes: its current
# subnet is written to .env once, unless .env names one already.
if ! grep -q '^HERMENEUT_SUBNET=' "$SHARED/.env"; then
  net=$(docker network inspect hermeneut_default -f '{{range .IPAM.Config}}{{.Subnet}}{{end}}' 2>/dev/null || true)
  if [ -n "$net" ]; then echo "HERMENEUT_SUBNET=$net" >> "$SHARED/.env"; echo "Kept the running network: HERMENEUT_SUBNET=$net in $SHARED/.env."; fi
fi
if [ ! -s "$SHARED/secrets/metrics-token" ]; then
  od -An -N32 -tx1 /dev/urandom | tr -d ' \n' > "$SHARED/secrets/metrics-token"
  echo "Created $SHARED/secrets/metrics-token (give it to Prometheus as hermeneut-metrics-token)."
fi
[ "$(id -u)" != 0 ] || chown 10001:10001 "$SHARED/secrets/smb-password" "$SHARED/secrets/metrics-token"
chmod 400 "$SHARED/secrets/smb-password" "$SHARED/secrets/metrics-token"
ln -sfn "$SHARED/.env" .env
ln -sfn "$SHARED/secrets" secrets
PREV=$(readlink "$DIR/current" 2>/dev/null | sed 's#.*/##' || true)
# This installation's own copier rules. Releases before 2026-12-08 kept them in mirror/filter.txt: carry those over once.
if [ ! -f "$SHARED/mirror-filter.txt" ]; then
  old=$(ls "$DIR/releases/${PREV:-none}"/deploy/*/mirror/filter.txt 2>/dev/null | head -1 || true)
  { echo "# Copier rules for this installation only (rclone filter syntax), read before mirror/filter.txt."
    [ -z "$old" ] || grep -E '^- /[^*]' "$old" || true; } > "$SHARED/mirror-filter.txt"
  echo "Created $SHARED/mirror-filter.txt."
fi
chmod 444 "$SHARED/mirror-filter.txt"
ln -sfn "$SHARED/mirror-filter.txt" mirror-filter.txt

docker compose config --quiet
# A revision deployed before keeps its images (tagged with the revision), so rolling back reuses them exactly.
if docker image inspect "hermeneut:$SHA" "hermeneut-mirror:$SHA" >/dev/null 2>&1; then echo "Reusing the images built for $SHA."
else docker compose build; fi
docker compose up -d --no-recreate ts mirror
# Code-only releases leave the copier running. When this release changes mirror/ (what gets copied), the copier is
# recreated on this release's image so the change goes live; the last copy and its .last-sync stay in the volume, so
# Hermeneut keeps serving it while the new copier's first pass runs.
if [ -n "$PREV" ] && ! diff -qr "$DIR/releases/$PREV/deploy/tailscale/mirror" mirror >/dev/null 2>&1; then
  echo "mirror/ changed since $PREV: recreating the copier."
  docker compose up -d --no-deps --force-recreate mirror
fi
# A first start without TS_AUTHKEY waits for someone to approve the machine: show the link until they do. Then wait
# for the first full copy, because Hermeneut adopts projects from it when it starts.
shown=
i=0; until docker compose ps mirror --format '{{.Status}}' | grep -q '(healthy)'; do
  link=$(docker compose logs ts 2>/dev/null | grep -o 'https://login.tailscale.com/[^ ]*' | tail -1)
  [ -z "$link" ] || [ "$link" = "$shown" ] || { echo "Approve the new machine on your tailnet: $link"; shown=$link; }
  i=$((i+1)); [ $i -le 360 ] || { echo "No copy of the share after 30 minutes; see: docker compose logs ts mirror"; exit 1; }
  sleep 5
done
docker compose up -d --no-deps --force-recreate hermeneut   # a fresh start also adopts any new project folders
i=0; until docker compose ps hermeneut --format '{{.Status}}' | grep -q '(healthy)'; do
  i=$((i+1)); [ $i -le 120 ] || { echo "Hermeneut is not healthy after 10 minutes; see: docker compose logs hermeneut. Roll back with: autodeploy rollback hermeneut"; exit 1; }
  sleep 5
done
RELEASE=$REL DIR=$DIR SHA=$SHA sh "${HERMENEUT_CHECK:-/etc/autodeploy/checks/hermeneut.sh}"
docker compose logs --no-log-prefix hermeneut | grep Adopted | tail -1 || true

ln -sfn "releases/$SHA" "$DIR/current"
printf '%s deployed=%s previous=%s image=%s\n' "$(date -u +%FT%TZ)" "$SHA" "${PREV:-none}" \
  "$(docker inspect --format '{{.Image}}' "$(docker compose ps -q hermeneut)" | cut -c1-19)" >> "$SHARED/receipts.log"
# Retain source releases. Persistent ts/mirror bind mounts can refer to an older
# release even after the web service moves on; age/current/PREV alone cannot prove
# that deletion is safe. Mount-aware source cleanup is a separate operator action.
# Predeploy backup retention remains independently bounded by KEEP_BACKUPS.
docker compose ps --format '{{.Service}}: {{.Status}}'
echo "Deployed $SHA (previous: ${PREV:-none})."
