#!/bin/bash
# Ensures the cached Playwright Chromium headless shell exists and has its Linux shared libraries.
# Usage:
#   bash scripts/studio-verify/ensure-playwright-shell.sh [--cache-hit true|false] [--export-server-env]
set -euo pipefail

CACHE_HIT="false"
EXPORT_SERVER_ENV=0
while [ $# -gt 0 ]; do
  case "$1" in
    --cache-hit)
      [ $# -ge 2 ] || { echo "ensure-playwright-shell.sh: --cache-hit needs a value" >&2; exit 2; }
      CACHE_HIT="${2:-false}"
      shift 2
      ;;
    --export-server-env) EXPORT_SERVER_ENV=1; shift ;;
    *) echo "ensure-playwright-shell.sh: unknown option: $1" >&2; exit 2 ;;
  esac
done

RUNNER_OS_NAME="${RUNNER_OS:-$(uname -s)}"
CLI="apps/server/node_modules/playwright-core/cli.js"

find_shell() {
  local roots=("$HOME/.cache/ms-playwright" "$HOME/Library/Caches/ms-playwright" "$HOME/AppData/Local/ms-playwright")
  if [ -n "${LOCALAPPDATA:-}" ]; then
    roots+=("$LOCALAPPDATA/ms-playwright")
  fi
  local dir found
  for dir in "${roots[@]}"; do
    [ -d "$dir" ] || continue
    found="$(find "$dir" -path '*chromium_headless_shell-*' -type f \( -name 'chrome-headless-shell' -o -name 'chrome-headless-shell.exe' \) 2>/dev/null | sort | tail -n 1 || true)"
    if [ -n "$found" ]; then
      printf '%s\n' "$found"
      return 0
    fi
  done
  return 0
}

if [ "$RUNNER_OS_NAME" = "Linux" ]; then
  shell="$(find_shell)"
  if [ "$CACHE_HIT" != "true" ] || [ -z "$shell" ]; then
    node "$CLI" install --only-shell chromium
    shell="$(find_shell)"
  fi
  if [ -z "$shell" ]; then
    echo "No Chromium headless shell under ~/.cache/ms-playwright." >&2
    exit 1
  fi
  # ubuntu-24.04 already ships Chromium's shared libraries; only fall back to apt when a
  # required library is missing so a slow Ubuntu mirror does not stall browser gates.
  ldd_out="$(ldd "$shell")"
  if printf '%s\n' "$ldd_out" | grep -q 'not found'; then
    sudo node "$CLI" install-deps chromium
    ldd_after="$(ldd "$shell")"
    if printf '%s\n' "$ldd_after" | grep -q 'not found'; then
      echo "Chromium headless shell still has missing shared libraries after install-deps:" >&2
      printf '%s\n' "$ldd_after" | grep 'not found' >&2
      exit 1
    fi
  fi
  if [ "$EXPORT_SERVER_ENV" -eq 1 ]; then
    # The real-browser render tests (HtmlRender, design previews) skip without this. Ubuntu
    # 24.04's AppArmor blocks the user namespaces Chromium's sandbox needs on this runner.
    sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0
    if [ -n "${GITHUB_ENV:-}" ]; then
      echo "STUDIO_TEST_HEADLESS_SHELL=$shell" >> "$GITHUB_ENV"
    fi
  fi
else
  shell="$(find_shell)"
  if [ "$CACHE_HIT" != "true" ] || [ -z "$shell" ]; then
    node "$CLI" install --only-shell chromium
    shell="$(find_shell)"
  fi
  if [ -z "$shell" ]; then
    echo "No Chromium headless shell found after install." >&2
    exit 1
  fi
fi
