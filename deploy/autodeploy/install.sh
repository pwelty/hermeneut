#!/bin/sh
# Installs or updates autodeploy on this host (run as root, from an unpacked copy of deploy/autodeploy):
#   sh install.sh <app>...      e.g. sh install.sh hermeneut
# Installs /usr/local/sbin/autodeploy and the systemd timer, copies apps.d/<app>.conf to /etc/autodeploy/apps.d,
# makes a read-only deploy key per app (the private half never leaves this host) and prints its public half as
#   DEPLOY-KEY <app> <public key>
# for adding to the repository (remote-install.sh does that with `gh` when it can). Rerunning it is safe: existing
# keys are kept. Touches nothing but /usr/local/sbin/autodeploy, /etc/autodeploy, /var/lib/autodeploy and the two units.
set -eu
cd "$(dirname "$0")"
[ "$(id -u)" = 0 ] || { echo "Run as root."; exit 1; }
[ $# -gt 0 ] || { echo "Usage: sh install.sh <app>..."; exit 2; }
for a in "$@"; do [ -f "apps.d/$a.conf" ] || { echo "No apps.d/$a.conf"; exit 1; }; done
for c in git ssh ssh-keygen flock curl systemctl; do command -v $c >/dev/null || { echo "Missing $c"; exit 1; }; done

ETC=/etc/autodeploy
install -d -m 700 "$ETC" "$ETC/apps.d" "$ETC/keys" /var/lib/autodeploy
# The fleet owner must pause/drain before upgrading; do not silently downgrade shared bytes.
# Existing app configuration/keys are preserved; explicit configuration changes use reviewed CAS.
install -m 755 autodeploy /usr/local/sbin/autodeploy.new
mv -T /usr/local/sbin/autodeploy.new /usr/local/sbin/autodeploy
install -d -m 700 "$ETC/checks"
for a in "$@"; do
  [ ! -f "checks/$a.sh" ] || install -m 700 "checks/$a.sh" "$ETC/checks/$a.sh"
done

# GitHub's published SSH host key (https://api.github.com/meta), pinned. Port 443 is the fallback for blocked port 22.
GH='ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl'
if meta=$(curl -fsS -m 20 https://api.github.com/meta 2>/dev/null); then
  printf '%s' "$meta" | grep -q "${GH#ssh-ed25519 }" || { echo "GitHub's published host key differs from the pinned one; stopping."; exit 1; }
fi
printf 'github.com %s\n[ssh.github.com]:443 %s\n' "$GH" "$GH" > "$ETC/known_hosts"
chmod 644 "$ETC/known_hosts"

for a in "$@"; do
  [ -f "$ETC/apps.d/$a.conf" ] || install -m 600 "apps.d/$a.conf" "$ETC/apps.d/$a.conf"
  [ -f "$ETC/keys/$a" ] || ssh-keygen -q -t ed25519 -N '' -C "autodeploy@$(hostname) $a" -f "$ETC/keys/$a"
  chmod 600 "$ETC/keys/$a"
  echo "DEPLOY-KEY $a $(cat "$ETC/keys/$a.pub")"
done

install -m 644 autodeploy.service autodeploy.timer /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now autodeploy.timer >/dev/null
echo "autodeploy installed; timer: $(systemctl is-active autodeploy.timer)."
