#!/bin/sh
# Exercises autodeploy against a throwaway repository and a fake app (no Docker, no network, no root):
#   sh deploy/autodeploy/test/autodeploy.test.sh
# The fake ACTIVATE behaves like up.sh: it "starts" a release, fails unless the release contains HEALTHY, and on
# success points `current` at it and appends an up.sh-style receipt.
set -eu
AD=$(cd "$(dirname "$0")/.." && pwd)/autodeploy
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
export AUTODEPLOY_ETC=$T/etc AUTODEPLOY_STATE=$T/state AUTODEPLOY_LOCKS=$T
mkdir -p "$T/etc/apps.d" "$T/etc/keys" "$T/state"
fails=0
ok()   { echo "ok   $*"; }
fail() { echo "FAIL $*"; fails=$((fails+1)); }
check() { if eval "$2"; then ok "$1"; else fail "$1"; fi; }

git init -q -b main "$T/src"; cd "$T/src"
git config user.email t@example.com; git config user.name t
commit() { echo "$1" > version; if [ "$2" = healthy ]; then touch HEALTHY; else rm -f HEALTHY; fi
  git add -A; git commit -qm "$1"; git branch -f production HEAD; git rev-parse HEAD; }

cat > "$T/activate.sh" <<'EOF'
set -eu
echo "activate $SHA" >> "$DIR/activations"
[ -f "$RELEASE/HEALTHY" ] || { echo "unhealthy $SHA"; exit 1; }
cur=$(readlink "$DIR/current" 2>/dev/null | sed 's#.*/##' || true)
ln -sfn "releases/$SHA" "$DIR/current"
echo "$(date -u +%FT%TZ) deployed=$SHA previous=${cur:-none} image=fake" >> "$DIR/shared/receipts.log"
EOF
cat > "$T/etc/apps.d/demo.conf" <<EOF
REPO=$T/src
BRANCH=production
DIR=$T/app
ACTIVATE='sh $T/activate.sh'
BACKUP='cat "\$RELEASE/version"'
KEEP_BACKUPS=2
CHECK='test -f "\$RELEASE/HEALTHY"'
COMPATIBLE=true
EOF
cur() { readlink "$T/app/current" | sed 's#.*/##'; }
run() { "$AD" run demo > "$T/out" 2>&1 || true; }

A=$(commit v1 healthy); run
check "first commit deploys" '[ "$(cur)" = "$A" ]'
check "no backup when nothing was running" '[ ! -d "$T/app/shared/backups/auto" ]'

run
check "same commit is not redeployed" '[ "$(grep -c "activate $A" "$T/app/activations")" = 1 ]'

B=$(commit v2 healthy); run
check "new commit deploys" '[ "$(cur)" = "$B" ]'
check "backup of the running version taken first" 'grep -qx v1 "$T"/app/shared/backups/auto/*-$A-before-$B-*.tar'

C=$(commit v3 broken); run
check "unhealthy commit is rolled back" '[ "$(cur)" = "$B" ]'
check "rollback re-activated the previous release" '[ "$(tail -1 "$T/app/activations")" = "activate $B" ]'
check "failure recorded in receipts" 'grep -q "autodeploy failed=$C rolled_back_to=$B" "$T/app/shared/receipts.log"'
n=$(wc -l < "$T/app/activations"); run
check "failed commit is not retried" '[ "$(wc -l < "$T/app/activations")" = "$n" ]'

"$AD" retry demo >/dev/null; run
check "retry tries it again" '[ "$(wc -l < "$T/app/activations")" -gt "$n" ] && [ "$(cur)" = "$B" ]'

D=$(commit v4 healthy); run
check "a fixed commit after a failure deploys" '[ "$(cur)" = "$D" ]'
check "only KEEP_BACKUPS backups kept" '[ "$(ls "$T/app/shared/backups/auto" | wc -l)" = 2 ]'

E=$(commit v5 healthy)
"$AD" pause demo >/dev/null; run
check "paused app is not deployed" '[ "$(cur)" = "$D" ]'
"$AD" resume demo >/dev/null; run
check "resumed app deploys" '[ "$(cur)" = "$E" ]'

"$AD" rollback demo > "$T/out" 2>&1
check "rollback command goes to the previous release" '[ "$(cur)" = "$D" ]'
check "and pauses so the head is not redeployed" '"$AD" status demo | grep -q PAUSED'
run
check "still on the rolled-back release" '[ "$(cur)" = "$D" ]'
"$AD" resume demo >/dev/null

cat > "$T/busy.sh" <<'EOF'
exit 75
EOF
sed -i.bak "s#^ACTIVATE=.*#ACTIVATE='sh $T/busy.sh'#" "$T/etc/apps.d/demo.conf"
F=$(commit v6 healthy); run
check "busy app lock: nothing changes, not marked failed" '[ "$(cur)" = "$D" ] && [ ! -s "$T/state/demo/failed" ]'
mv "$T/etc/apps.d/demo.conf.bak" "$T/etc/apps.d/demo.conf"; run
check "next run after busy deploys" '[ "$(cur)" = "$F" ]'

sed -i.bak "s#^BACKUP=.*#BACKUP='exit 1'#" "$T/etc/apps.d/demo.conf"
G=$(commit v7 healthy); run
check "failed backup stops the deploy" '[ "$(cur)" = "$F" ] && grep -q "reason=backup" "$T/app/shared/receipts.log"'
mv "$T/etc/apps.d/demo.conf.bak" "$T/etc/apps.d/demo.conf"

H=$(commit v8 healthy)
exec 9>"$T/autodeploy-demo.lock"; flock -n 9; run
check "concurrent run skips while one is deploying" '[ "$(cur)" = "$F" ] && grep -q "already running" "$T/out"'
exec 9>&-; run
check "and deploys once the lock is free" '[ "$(cur)" = "$H" ]'

sed -i.bak "s#^COMPATIBLE=.*#COMPATIBLE=false#" "$T/etc/apps.d/demo.conf"
M=$(commit v9 healthy); run
check "a release COMPATIBLE refuses is held" '[ "$(cur)" = "$H" ] && grep -q "failed=$M reason=compatibility" "$T/app/shared/receipts.log"'
run
check "and stays held on the next run" '[ "$(cur)" = "$H" ] && [ "$(grep -c "failed=$M reason=compatibility" "$T/app/shared/receipts.log")" = 1 ]'
"$AD" deploy demo "$M" migrat > "$T/out" 2>&1 && rc=0 || rc=$?
check "a mistyped approval word is refused" '[ "$rc" = 2 ] && [ "$(cur)" = "$H" ]'
"$AD" deploy demo "$M" migrate > "$T/out" 2>&1 || true
check "deploy <sha> migrate installs it, backup first" '[ "$(cur)" = "$M" ] && grep -q "migration_approved=$M" "$T/app/shared/receipts.log" && ls "$T"/app/shared/backups/auto/*-$H-before-$M-*.tar >/dev/null'
N=$(commit v10 healthy); run
check "the approval is for that release only" '[ "$(cur)" = "$M" ] && grep -q "failed=$N reason=compatibility" "$T/app/shared/receipts.log"'
mv "$T/etc/apps.d/demo.conf.bak" "$T/etc/apps.d/demo.conf"

echo; [ $fails = 0 ] && echo "All autodeploy checks passed." || { echo "$fails check(s) failed."; exit 1; }
