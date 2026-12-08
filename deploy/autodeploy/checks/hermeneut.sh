#!/bin/sh
# Installed, reviewed hook; also checks old releases on rollback. No app startup/imports.
set -eu
cd "$RELEASE/deploy/tailscale"
cid=$(docker compose ps -q hermeneut)
[ -n "$cid" ] && [ "$(printf '%s\n' "$cid" | wc -l)" = 1 ]
[ "$(docker inspect -f '{{.State.Status}} {{.State.Health.Status}}' "$cid")" = 'running healthy' ]
image=$(docker inspect -f '{{.Image}}' "$cid")
[ "$image" = "$(docker image inspect -f '{{.Id}}' "hermeneut:$SHA")" ]
# Match actual installed source, not just a tag or an image environment variable.
manifest=$(mktemp); trap 'rm -f "$manifest" "$manifest.paths" "$manifest.sorted"' EXIT
# Docker ignore patterns *.md / !README.md are root-relative, not recursive.
# These are the fixed Dockerfile COPY subtrees; include nested Markdown too.
(cd "$RELEASE"
  find src migrations public themes examples scripts -type f -print0 > "$manifest.paths" &&
  sort -z "$manifest.paths" > "$manifest.sorted" &&
  xargs -0 sha256sum < "$manifest.sorted" && sha256sum package.json package-lock.json
) > "$manifest"
rm -f "$manifest.paths" "$manifest.sorted"
docker exec -i "$cid" sha256sum --check --status < "$manifest"
docker exec "$cid" node -e '
const expected=process.argv[1];
if(process.env.HERMENEUT_BUILD_SHA!==expected) process.exit(1);
fetch("http://127.0.0.1:3000/health/ready",{signal:AbortSignal.timeout(10000)})
 .then(async r=>{const j=await r.json(); if(!r.ok||j.status!=="ready"||j.database!==true||j.migrations!==true||j.build_sha!==expected)process.exit(1)})
 .catch(()=>process.exit(1))' "$SHA"
# Catch replacement races between the instance/source/health probes.
[ "$cid" = "$(docker compose ps -q hermeneut)" ]
printf 'verified container=%s image=%s sha=%s\n' "$cid" "$image" "$SHA"
