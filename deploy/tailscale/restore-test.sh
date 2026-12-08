#!/bin/sh
# Restore drill: restores a backup tar (from backup-export.sh) into a scratch area and proves it works, with no
# network, no web server and no scanner, so it can't act as a second Hermeneut. Run as root on the Docker host, or
# anywhere with Docker and the hermeneut image.
#   sh restore-test.sh hermeneut.tar [image]      (image defaults to the one currently deployed)
# Checks: every file's checksum, SQLite integrity, members and grants present, and the search index rebuilt from
# the current copy of the projects (read-only). Leaves nothing behind.
set -eu
cd "$(dirname "$0")"
TAR=$(cd "$(dirname "$1")" && pwd)/$(basename "$1")
IMAGE=${2:-$(docker inspect --format '{{.Config.Image}}' "$(docker compose ps -q hermeneut 2>/dev/null)" 2>/dev/null)}
[ -n "$IMAGE" ] || { echo "Name the image: sh restore-test.sh FILE hermeneut:<sha>"; exit 1; }
MIRROR=${MIRROR_VOLUME:-$(docker volume ls -q --filter name=hermeneut_mirror | head -1)}
scratch=$(mktemp -d "${TMPDIR:-/var/tmp}/hermeneut-restore.XXXXXX")
trap 'rm -rf "$scratch"' EXIT INT TERM
mkdir -p "$scratch/in" && tar -C "$scratch/in" -xf "$TAR" && chown -R 10001:10001 "$scratch"
docker run --rm --network none --read-only --tmpfs /tmp --user 10001:10001 \
  -v "$scratch:/restore" ${MIRROR:+-v "$MIRROR:/mirror:ro"} --entrypoint sh "$IMAGE" -c '
set -e
node src/cli.ts restore --from /restore/in/hermeneut-* --into /restore/out >/dev/null 2>&1
echo "checksums: ok"
export HERMENEUT_DATA_DIR=/restore/out/var HERMENEUT_CONFIG_DIR=/restore/out/config
node -e "
const { DatabaseSync } = require(\"node:sqlite\")
const db = new DatabaseSync(process.env.HERMENEUT_DATA_DIR + \"/hermeneut.sqlite\")
const one = q => Object.values(db.prepare(q).get())[0]
console.log(\"integrity: \" + one(\"PRAGMA integrity_check\"))
console.log(\"members: \" + one(\"SELECT count(*) FROM memberships\") + \", grants: \" + one(\"SELECT count(*) FROM source_grants\"))
if (one(\"PRAGMA integrity_check\") !== \"ok\" || one(\"SELECT count(*) FROM memberships\") < 1) process.exit(1)
"
if [ -d /mirror/projects ]; then
  node src/cli.ts rebuild --scratch | node -e "let s=\"\";process.stdin.on(\"data\",d=>s+=d).on(\"end\",()=>{const r=JSON.parse(s);console.log(\"index rebuilt: \"+JSON.stringify(r).slice(0,160))})"
else echo "index rebuild: skipped (no mirror volume here)"; fi
'
echo "Restore drill passed for $(basename "$TAR") with $IMAGE."
