#!/usr/bin/env bash
# Inside an already private user/mount namespace (and optionally an already
# private network namespace when --offline-net is passed); preserve UID, PID and /tmp.
set -euo pipefail
offline_net=0
if [ "${1:-}" = "--offline-net" ]; then
  offline_net=1
  shift
fi
unit_ledger=$1
shift
unit_budget="/tmp/brain-maintenance-budget-$(id -u)"
unit_umask=$(umask)
umask 077
if [ -L "$unit_budget" ] || { [ -e "$unit_budget" ] && [ ! -d "$unit_budget" ]; }; then
  echo 'Unit maintenance ledger target must be an owned directory' >&2
  exit 1
fi
mkdir -p -- "$unit_budget"
test -O "$unit_budget"
mount --make-rprivate /
mount --bind "$unit_ledger" "$unit_budget"
if [ "$offline_net" = "1" ]; then
  # Match offline-command.py's ordinary offline boundary once per worker so
  # ordinary chunks reuse the network/mount namespace without re-entering
  # unshare/ip/mount/setpriv on every chunk.
  if [ -e /etc/claude-code ]; then
    mount -t tmpfs -o ro,mode=555,size=4096 tmpfs /etc/claude-code
  fi
  ip_bin=$(command -v ip || true)
  if [ -z "$ip_bin" ]; then
    echo 'ip executable unavailable' >&2
    exit 125
  fi
  "$ip_bin" link set lo up
fi
umask "$unit_umask"
exec setpriv --inh-caps=-all --ambient-caps=-all --bounding-set=-all "$@"
