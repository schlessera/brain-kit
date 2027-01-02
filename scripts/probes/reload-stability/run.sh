#!/usr/bin/env bash
# Run from the checkout root after a frozen install and bun run build.
set -euo pipefail
out=${1:?pass a new output directory outside this checkout}
mkdir "$out"
out=$(realpath "$out")
image=$(bun -e 'import {resolveBrowserPin} from "./scripts/captures/provenance.ts"; console.log((await resolveBrowserPin(process.cwd())).image)')
bun scripts/capture.ts --prepare-fonts
cache="${TMPDIR:-/tmp}/brain-kit-feature-capture-fonts/$(sha256sum scripts/captures/font-lock.json | cut -d' ' -f1)"
uid=$(id -u)
gid=$(id -g)
if docker info --format '{{json .SecurityOptions}}' | grep -q rootless; then
  uid=0
  gid=0
fi
# Same offline indicator, image and capability drop as the online browser projects.
docker run --rm --network=none --ipc=host --user 0:0 --cap-drop=ALL \
  --sysctl=net.ipv6.conf.default.disable_ipv6=1 --cap-add=NET_ADMIN \
  --cap-add=SETUID --cap-add=SETGID --cap-add=SETPCAP \
  -v "$PWD:/repo:ro" -v "$out:/output" -v "$cache:/fonts:ro" \
  -v "$(bun -p "process.execPath"):/usr/local/bin/bun:ro" \
  -w /repo -e HOME=/tmp -e TZ=Etc/GMT-2 "$image" \
  python3 -c "$(cat scripts/browser-offline-entry.py)" "$uid" "$gid" \
  bun scripts/probes/reload-stability/run.ts \
  "$(git rev-parse HEAD)" "$image" "${@:2}"
