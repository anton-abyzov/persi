#!/usr/bin/env bash
set -euo pipefail

DIR="$(cd "$(dirname "$0")" && pwd)"
OUT_DIR="$(mktemp -d "${TMPDIR:-/tmp}/jarvis2-control.XXXXXX")"
trap 'rm -rf "$OUT_DIR"' EXIT

BIN="$OUT_DIR/persi-jarvis2-control"
SOURCES=(
  "$DIR/Jarvis2Protocol.swift"
  "$DIR/Jarvis2Permissions.swift"
  "$DIR/Jarvis2AppResolver.swift"
  "$DIR/Jarvis2LayoutSummary.swift"
  "$DIR/Jarvis2CaptureAndAX.swift"
  "$DIR/Jarvis2InputAndApps.swift"
  "$DIR/Jarvis2Takeover.swift"
  "$DIR/Jarvis2VoiceBridge.swift"
  "$DIR/main.swift"
)

xcrun --sdk macosx swiftc -swift-version 5 -O -o "$BIN" "${SOURCES[@]}"

"$BIN" --version
"$BIN" --capabilities
"$BIN" --permissions
"$BIN" --self-test

printf '{"id":"t1","op":"ping"}\n{"id":"t2","op":"resolve_app","appName":"notes"}\n{"id":"t3","op":"permissions"}\n{"id":"t3b","op":"locate_persi"}\n{"id":"t4","op":"shutdown"}\n' | "$BIN" --stdio
