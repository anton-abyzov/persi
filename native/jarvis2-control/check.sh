#!/usr/bin/env bash
# Offline compile + pure-logic self-test for native/jarvis2-control.
# Opens zero windows, triggers zero TCC/permission prompts, injects zero input, downloads nothing.
set -euo pipefail

root="$(cd "$(dirname "$0")/../.." && pwd)"
src="$root/native/jarvis2-control"
out="$(mktemp "${TMPDIR:-/tmp}/persi-jarvis2-control.XXXXXX")"
trap 'rm -f "$out"' EXIT

host="$(uname -m)-apple-macos14.0"
xcrun --sdk macosx swiftc -swift-version 5 -O -target "$host" \
  "$src/Jarvis2Protocol.swift" \
  "$src/Jarvis2AppResolver.swift" \
  "$src/Jarvis2LayoutSummary.swift" \
  "$src/Jarvis2Takeover.swift" \
  "$src/Jarvis2VoiceBridge.swift" \
  "$src/main.swift" \
  -o "$out"

"$out" --version
"$out" --capabilities
"$out" --self-test
printf '{"id":"t1","op":"ping"}\n{"id":"t2","op":"resolve_app","appName":"notes"}\n{"id":"t3","op":"shutdown"}\n' | "$out" --stdio
