#!/bin/sh
# Manually request the exact CI-promoted revision through the installed transaction owner.
# For a prior accepted version use `sudo autodeploy rollback hermeneut` on the host.
# No upload/replacement of release directories outside the shared lock.
set -eu
cd "$(dirname "$0")/../.."
TARGET=${1:?usage: push.sh <ssh host> [commit]}; REF=${2:-HEAD}
J=${SSH_JUMP:+-J $SSH_JUMP}; SSH=${SSH:-ssh}
SHA=$(git rev-parse --verify --quiet "$REF^{commit}") || { echo "No such commit: $REF"; exit 1; }
echo "Requesting CI-promoted $SHA on $TARGET (installed /etc/autodeploy config owns layout)."
$SSH $J "$TARGET" "sudo -n /usr/local/sbin/autodeploy deploy hermeneut $SHA"
