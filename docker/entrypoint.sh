#!/bin/sh
# Starts the gateway as an unprivileged user.
#
# When the container starts as root (the image default), the gateway runs as PUID:PGID.
# If PUID/PGID are "auto" or empty, the owner of the data directory is used when it is not root
# (so NAS shared folders keep their owner), otherwise 1000:1000 (the "node" user).
# The data directory is made writable for that user, then privileges are dropped.
# This makes host-folder mounts work out of the box on NAS devices (Synology, QNAP, …).
# When started as a non-root user (--user / user:), the gateway runs as that user directly.
set -eu

DATA_DIR="${DATA_DIR:-/data}"
# "auto" (the image default) or empty means: detect from the data directory owner.
if [ "${PUID:-}" = "auto" ]; then PUID=""; fi
if [ "${PGID:-}" = "auto" ]; then PGID=""; fi

if [ "$(id -u)" = "0" ]; then
  mkdir -p "$DATA_DIR"
  OWNER_UID="$(stat -c %u "$DATA_DIR")"
  OWNER_GID="$(stat -c %g "$DATA_DIR")"
  if [ -z "${PUID:-}" ]; then
    if [ "$OWNER_UID" != "0" ]; then PUID="$OWNER_UID"; else PUID=1000; fi
  fi
  if [ -z "${PGID:-}" ]; then
    if [ "$OWNER_UID" != "0" ] && [ "$OWNER_GID" != "0" ]; then PGID="$OWNER_GID"; else PGID=1000; fi
  fi
  echo "entrypoint: running as $PUID:$PGID (data directory owner $OWNER_UID:$OWNER_GID)" >&2
  case "$PUID$PGID" in *[!0-9]*) echo "PUID/PGID must be numeric" >&2; exit 2 ;; esac
  if [ "$PUID" = "0" ]; then
    echo "Refusing to run the gateway as root (PUID=0)." >&2
    exit 2
  fi
  if ! setpriv --reuid="$PUID" --regid="$PGID" --clear-groups true 2>/dev/null; then
    echo "entrypoint: cannot switch to $PUID:$PGID (the container lacks CAP_SETUID/CAP_SETGID)." >&2
    echo "  Either add  cap_add: [CHOWN, DAC_OVERRIDE, FOWNER, SETUID, SETGID]  or run with  --user $PUID:$PGID." >&2
    exit 1
  fi
  # Only touch ownership when the runtime user cannot write the directory.
  if ! setpriv --reuid="$PUID" --regid="$PGID" --clear-groups test -w "$DATA_DIR"; then
    echo "entrypoint: making $DATA_DIR writable for $PUID:$PGID" >&2
    chown -R "$PUID:$PGID" "$DATA_DIR" || echo "entrypoint: chown failed (missing CAP_CHOWN?)" >&2
  fi
  exec setpriv --reuid="$PUID" --regid="$PGID" --clear-groups --inh-caps=-all node dist/index.js "$@"
fi

exec node dist/index.js "$@"
