#!/bin/sh
# Copies what Hermeneut indexes from the projects Samba share into /mirror/projects, then waits MIRROR_INTERVAL
# seconds and does it again. It only reads the share. What it copies follows the same HERMENEUT_* settings as
# Hermeneut itself (src/walk.ts; docs/CONFIGURATION.md, "Projects mode settings"): HERMENEUT_FILE_TYPES,
# HERMENEUT_SKIP_DIRS, HERMENEUT_SKIP_PROJECTS and HERMENEUT_SKIP_WORKTREES, each with the same default.
# From a folder holding hermeneut-exclude.txt it copies that file alone, so Hermeneut sees the opt-out and drops the
# folder's documents; anything copied before is deleted on the next pass. A git worktree (a folder whose .git is a
# file, at the top level or one level down) is skipped unless HERMENEUT_SKIP_WORKTREES=false: it repeats the docs of
# the checkout it came from. A folder with a hermeneut.conf also gets the files that conf names (conf-rules.awk).
# Rules for this particular share, if any, are read from /etc/hermeneut/site-filter.txt (mounted from the
# installation's shared/mirror-filter.txt) before the defaults in filter.txt. If the share can't be reached the pass
# fails and the last good copy stays as it is. /mirror/.last-sync holds the time of the last good pass.
set -u
: "${PROJECTS_SMB_HOST:?set PROJECTS_SMB_HOST}" "${PROJECTS_SMB_SHARE:?set PROJECTS_SMB_SHARE}" "${PROJECTS_SMB_USER:?set PROJECTS_SMB_USER}"
PASSWORD_FILE=${PROJECTS_SMB_PASSWORD_FILE:-/run/secrets/smb-password}
[ -r "$PASSWORD_FILE" ] || { echo "No readable password file at $PASSWORD_FILE"; exit 1; }
export RCLONE_CONFIG=/dev/null
export RCLONE_CONFIG_PROJECTS_TYPE=smb RCLONE_CONFIG_PROJECTS_HOST="$PROJECTS_SMB_HOST" RCLONE_CONFIG_PROJECTS_USER="$PROJECTS_SMB_USER"
RCLONE_CONFIG_PROJECTS_PASS=$(tr -d '\n' < "$PASSWORD_FILE" | rclone obscure -) || exit 1
export RCLONE_CONFIG_PROJECTS_PASS
# A comma-separated setting, one item per line: unset or empty means the default, +a,b adds to it, none empties it.
# The defaults match DEFAULTS in src/walk.ts (test/walk.test.ts checks that they do).
setting() {
  eval "v=\${$1:-}"
  v=$(printf '%s' "$v" | sed -e 's/^ *//' -e 's/ *$//')
  case $v in '') v=$2 ;; none) v= ;; +*) v="$2,${v#+}" ;; esac
  printf '%s\n' "$v" | tr ',' '\n' | sed -e 's/^ *//' -e 's/ *$//' -e '/^$/d'
}
FILE_TYPES=$(setting HERMENEUT_FILE_TYPES 'md,html,txt' | sed -e 's/^\*\{0,1\}\.//')
SKIP_DIRS=$(setting HERMENEUT_SKIP_DIRS 'node_modules,bower_components,vendor,dist,build,build-*,out,public,target,_site,coverage,htmlcov,playwright-report,test-results,venv,__pycache__,site-packages,SourcePackages,DerivedData,i18n')
SKIP_PROJECTS=$(setting HERMENEUT_SKIP_PROJECTS '*.zip')
case $(printf '%s' "${HERMENEUT_SKIP_WORKTREES:-true}" | tr 'A-Z' 'a-z') in false|0|no) SKIP_WORKTREES= ;; *) SKIP_WORKTREES=1 ;; esac
[ -n "$FILE_TYPES" ] || { echo "HERMENEUT_FILE_TYPES: at least one file type is needed"; exit 1; }
# Writes /tmp/filter.txt from /tmp/markers (the share's hermeneut-exclude.txt and hermeneut.conf files). Fails if a
# conf can't be read, so a passing glitch never narrows the copy.
build_filter() {
  esc() { sed -e 's/[][*?{}\\]/\\&/g'; }
  grep '/hermeneut-exclude.txt$' /tmp/markers | esc | sed -e 's#^\(.*\)/hermeneut-exclude.txt$#+ /\1/hermeneut-exclude.txt\n- /\1/**#' > /tmp/filter.new
  [ -z "$SKIP_WORKTREES" ] || grep '/\.git$' /tmp/markers | esc | sed -e 's#^\(.*\)/\.git$#- /\1/**#' >> /tmp/filter.new
  printf '%s\n' '- .*' '- .*/**' '- /*/secrets/**' '- /*/**/secrets/**' '- /*/credentials/**' '- /*/**/credentials/**' >> /tmp/filter.new
  # Build output, dependencies and other generated folders, at any depth (HERMENEUT_SKIP_DIRS).
  printf '%s\n' "$SKIP_DIRS" | sed -e '/^$/d' -e 's#.*#- &/**#' >> /tmp/filter.new
  grep '/hermeneut.conf$' /tmp/markers | while IFS= read -r f; do
    d=${f%/hermeneut.conf}
    grep -qxF "$d/hermeneut-exclude.txt" /tmp/markers && continue
    rclone cat "projects:$PROJECTS_SMB_SHARE/$f" --count 16384 --log-level ERROR > /tmp/conf || return 1
    P=$(printf '%s' "$d" | esc) awk -f /etc/hermeneut/conf-rules.awk /tmp/conf >> /tmp/filter.new || return 1
  done || return 1
  if [ -r /etc/hermeneut/site-filter.txt ]; then cat /etc/hermeneut/site-filter.txt >> /tmp/filter.new || return 1; fi
  cat /etc/hermeneut/filter.txt >> /tmp/filter.new || return 1
  # Top-level folders that aren't projects, then the file types to read at any depth; nothing else is copied.
  printf '%s\n' "$SKIP_PROJECTS" | sed -e '/^$/d' -e 's#.*#- /&/**#' >> /tmp/filter.new
  printf '%s\n' "$FILE_TYPES" | sed -e '/^$/d' -e 's#.*#+ /*/**.&#' >> /tmp/filter.new
  echo '- **' >> /tmp/filter.new && mv /tmp/filter.new /tmp/filter.txt
}
while :; do
  started=$(date +%s)
  # Opted-out folders first: keep the marker, skip everything else in them (glob characters in names escaped).
  # Then hidden folders and secrets, which are never copied. Then each project's hermeneut.conf, then the defaults.
  # .git as a file marks a git worktree (a .git folder isn't listed: files only).
  if rclone lsf "projects:$PROJECTS_SMB_SHARE" -R --files-only --max-depth 3 --include '/*/hermeneut-exclude.txt' \
      --include '/*/hermeneut.conf' --include '/*/.git' --include '/*/*/.git' --log-level ERROR > /tmp/markers && build_filter; then :
  else
    echo "$(date -u +%FT%TZ) could not read the share's markers or hermeneut.conf files; keeping the last good copy"; sleep "${MIRROR_INTERVAL:-120}"; continue
  fi
  if rclone sync "projects:$PROJECTS_SMB_SHARE" /mirror/projects --filter-from /tmp/filter.txt --delete-excluded \
      --checkers "${MIRROR_CHECKERS:-24}" --log-level ERROR --stats 0 --stats-one-line --stats-log-level ERROR; then
    date -u +%Y-%m-%dT%H:%M:%SZ > /mirror/.last-sync
    echo "$(date -u +%FT%TZ) copy up to date ($(find /mirror/projects -type f | wc -l | tr -d ' ') files, $(( $(date +%s) - started )) s)"
  else
    echo "$(date -u +%FT%TZ) copy failed; keeping the last good copy"
  fi
  sleep "${MIRROR_INTERVAL:-120}"
done
