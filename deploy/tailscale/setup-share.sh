#!/bin/sh
# Run on the machine that holds your projects, as the user who owns them (with sudo there) and with SSH to the Docker
# host. Run it again to rotate the password.
#   sh deploy/tailscale/setup-share.sh <docker host> [projects folder, default ~/projects] [/srv/apps/hermeneut]
# It makes a read-only Samba share [hermeneut] over the projects folder for a new login "hermeneut" that can't sign
# in to the machine, gives that login a fresh random password, and writes the password straight into the Docker host at
# /srv/apps/hermeneut/shared/secrets/smb-password (mode 400, owned by uid 10001). The password is never shown or stored
# anywhere else, so there is nothing to keep in a vault: lose it and run this again.
set -eu
TARGET=${1:?usage: setup-share.sh <docker host> [projects folder] [/srv/apps/hermeneut]}
PROJECTS=${2:-$HOME/projects}; DIR=${3:-/srv/apps/hermeneut}; OWNER=$(id -un)
CONF=/etc/samba/smb.conf
id hermeneut >/dev/null 2>&1 || sudo useradd --system --no-create-home --shell /usr/sbin/nologin hermeneut
if ! grep -q '^\[hermeneut\]' "$CONF"; then
  sudo cp "$CONF" "$CONF.before-hermeneut"
  sudo tee -a "$CONF" >/dev/null <<SHARE

# Hermeneut reads project docs here. Read-only for everyone; files are read as $OWNER.
[hermeneut]
	path = $PROJECTS
	read only = yes
	browseable = no
	valid users = hermeneut
	force user = $OWNER
SHARE
  sudo testparm -s >/dev/null 2>&1 || { sudo cp "$CONF.before-hermeneut" "$CONF"; echo "smb.conf did not validate; restored it"; exit 1; }
fi
PW=$(openssl rand -base64 33 | tr -d '/+=\n')
printf '%s\n%s\n' "$PW" "$PW" | sudo smbpasswd -s -a hermeneut >/dev/null
sudo smbpasswd -e hermeneut >/dev/null
sudo smbcontrol smbd reload-config
S=$DIR/shared/secrets
printf '%s' "$PW" | ssh "$TARGET" "sudo -n sh -c 'mkdir -p $S && chmod 700 $DIR $DIR/shared $S && umask 077 && cat > $S/smb-password.new && chown 10001:10001 $S/smb-password.new && chmod 400 $S/smb-password.new && mv $S/smb-password.new $S/smb-password'"
PW=
echo "Share [hermeneut] is read-only for login hermeneut; its password is in $TARGET:$DIR/shared/secrets/smb-password."
