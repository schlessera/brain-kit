#!/usr/bin/env bash
# Overlap pinned Playwright Docker image pull with setup/download/plan steps on
# container proof runners while preserving exact digest verification, timeout,
# progress-extension, retry semantics, and diagnostics (#5846, #6187, #6195).
set -euo pipefail

case "${1:-}" in
  --start)
    base="${RUNNER_TEMP:-${TMPDIR:-/tmp}}"
    dir=$(mktemp -d "$base/browser-image.XXXXXXXX")
    exec 9> "$dir/lock"
    flock 9
    runner=$(command -v node || command -v bun || true)
    if [ -z "$runner" ]; then
      echo "Pinned browser image pre-pull requires node or bun on PATH" >&2
      exit 1
    fi
    # Take the lock before forking so even an immediate --wait observes exit.
    # 420 s outer catch-all exceeds the 3x120 s (2 attempts + 1 extension) pull budget.
    setsid bash -c '
      status=0
      timeout --kill-after=5 420 "$1" scripts/ci-browser-image-core.mjs 9>&- || status=$?
      echo "$status" > "$2/status"
    ' browser-image-pull "$runner" "$dir" < /dev/null > "$dir/log" 2>&1 &
    if [ -n "${GITHUB_ENV:-}" ]; then
      echo "BRAIN_BROWSER_IMAGE_DIR=$dir" >> "$GITHUB_ENV"
    else
      echo "BRAIN_BROWSER_IMAGE_DIR=$dir"
    fi
    exit 0
    ;;
  --wait)
    dir=${BRAIN_BROWSER_IMAGE_DIR:?}
    exec 9< "$dir/lock"
    flock --shared 9
    cat "$dir/log" >&2
    status=$(< "$dir/status")
    if ! [[ $status =~ ^(0|[1-9][0-9]{0,2})$ ]] || (( status > 255 )); then
      echo "Invalid browser image pull result" >&2
      exit 1
    fi
    if (( status != 0 )); then exit "$status"; fi
    # Verify full AST pin + installed Playwright version + exact docker image digest.
    bun scripts/ci-browser-image.ts
    exit 0
    ;;
  *)
    echo "usage: bash scripts/ci-browser-image-pull.sh (--start|--wait)" >&2
    exit 2
    ;;
esac
