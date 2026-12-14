#!/bin/sh
# Run the evidence harness inside the pinned Playwright image, network-denied.
# usage: run.sh <driver.mjs> [out-dir]   (from anywhere; worktree is mounted at its own path)
set -e
H=$(cd "$(dirname "$0")" && pwd); W=$(cd "$H/../../.." && pwd)
B=$HOME/.local/share/mise/installs/bun/1.4.4/bin
# The pinned Playwright image plus bubblewrap (the host worker boundary the
# render route reads active modules through). Build it with:
#   printf 'FROM mcr.microsoft.com/playwright@sha256:eff16c30e6f3f4af0a03fa4b706120d5e9b0891c344a27d64559aff5900a4a27\nRUN apt-get update && apt-get install -y --no-install-recommends bubblewrap git\n' | docker build -t brain-kit-ev2079-browser:local -
IMG=${EVIDENCE_IMAGE:-brain-kit-ev2079-browser:local}
OUT=${2:-$W/tmp/ev2079}
mkdir -p "$OUT"
exec docker run --rm --pull=never --network=none --privileged --ipc=host --user 0:0 \
  -v "$W:$W" -v "$B:/opt/bun:ro" -w "$W" \
  -e PATH=/opt/bun:/usr/local/bin:/usr/bin:/bin -e HOME=/tmp/h -e TMPDIR=/tmp \
  -e PUPPETEER_EXECUTABLE_PATH=/ms-playwright/chromium-1243/chrome-linux64/chrome \
  -e EVIDENCE_OUT="$OUT" -e TZ=UTC -e LANG=en_US.UTF-8 \
  "$IMG" sh -c 'mkdir -p /tmp/h && node "$1"' run "$H/$1"
