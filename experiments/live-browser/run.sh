#!/usr/bin/env bash
# Runs one experiment script offline: no network, no host IPC, Chromium's own
# sandbox on. SYS_ADMIN and SYS_CHROOT are what that sandbox needs where the
# host restricts unprivileged user namespaces; the container is not privileged.
set -euo pipefail
root="$(cd "$(dirname "$0")/../.." && pwd)"
script="${1:?usage: run.sh <script.ts> [args]}"; shift
: "${LIVE_BROWSER_IMAGE:?pinned browser image}" "${LIVE_BROWSER_SECCOMP:?seccomp profile allowing user namespaces}"
bun="${LIVE_BROWSER_BUN:-$(command -v bun)}"
chrome="${LIVE_BROWSER_CHROME:-/ms-playwright/chromium-1243/chrome-linux64/chrome}"
# The container user cannot read a private checkout, so it gets only the bundle.
bundle="$(mktemp -d)"; trap 'rm -rf "$bundle"' EXIT
bun build --target=bun --outdir="$bundle" "$root/experiments/live-browser/$script" >/dev/null
bun build --target=browser --outfile="$bundle/viewer.js" "$root/experiments/live-browser/viewer.ts" >/dev/null
chmod -R a+rX "$bundle"
out=()
[[ -z "${LIVE_BROWSER_OUT:-}" ]] || out=(--mount "type=bind,src=${LIVE_BROWSER_OUT},dst=/out")
docker run --init --rm --pull=never --network=none --user pwuser --shm-size=1g \
  --cap-drop=ALL --cap-add=SYS_ADMIN --cap-add=SYS_CHROOT \
  --security-opt=no-new-privileges --security-opt="seccomp=${LIVE_BROWSER_SECCOMP}" \
  --mount "type=bind,src=${bundle},dst=/work,readonly" \
  --mount "type=bind,src=${bun},dst=/usr/local/bin/bun,readonly" \
  "${out[@]}" --env "LIVE_BROWSER_CHROME=${chrome}" --env HOME=/tmp --workdir /work \
  "${LIVE_BROWSER_IMAGE}" bun "${script%.ts}.js" "$@"
