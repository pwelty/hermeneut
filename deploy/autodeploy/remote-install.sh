#!/bin/sh
# From a checkout that can SSH to the host: install or update autodeploy there and register each app's deploy key.
#   deploy/autodeploy/remote-install.sh <ssh-target> <app>...
#   SSH_JUMP=root@jump-host deploy/autodeploy/remote-install.sh admin@docker-host hermeneut   (through a jump host)
# REF picks the commit whose deploy/autodeploy is installed (default HEAD). Needs passwordless sudo on the target.
# With `gh` signed in, the public keys are added to the repositories as read-only deploy keys; otherwise they are
# printed for adding under the repository's Settings > Deploy keys.
set -eu
cd "$(git rev-parse --show-toplevel)"
TARGET=${1:?ssh target}; shift; [ $# -gt 0 ] || { echo "Name at least one app"; exit 2; }
REF=${REF:-HEAD}; J=${SSH_JUMP:+-J $SSH_JUMP}
out=$(git archive --format=tar "$REF" deploy/autodeploy | ssh $J "$TARGET" \
  "sudo -n sh -c 't=\$(mktemp -d); trap \"rm -rf \$t\" EXIT; tar -xf - -C \$t; sh \$t/deploy/autodeploy/install.sh $*'")
printf '%s\n' "$out" | grep -v '^DEPLOY-KEY '
printf '%s\n' "$out" | grep '^DEPLOY-KEY ' | while read -r _ app key; do
  repo=$(git show "$REF:deploy/autodeploy/apps.d/$app.conf" | sed -n 's/^REPO=//p' | sed 's#\.git$##' | awk -F'[/:]' '{print $(NF-1) "/" $NF}')
  if command -v gh >/dev/null && gh repo deploy-key list --repo "$repo" 2>/dev/null | grep -qF "$(echo "$key" | cut -d' ' -f2)"; then
    echo "$app: deploy key already on $repo."
  elif command -v gh >/dev/null && printf '%s\n' "$key" | gh repo deploy-key add - --repo "$repo" --title "autodeploy $TARGET $app" >/dev/null; then
    echo "$app: added a read-only deploy key to $repo."
  else
    echo "$app: add this read-only deploy key to $repo (Settings > Deploy keys):"; echo "  $key"
  fi
done
ssh $J "$TARGET" "sudo -n autodeploy status $*"
