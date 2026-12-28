#!/usr/bin/env bash
set -euo pipefail

DIR="$(cd "$(dirname "$0")" && pwd)"
OUT_DIR="$(mktemp -d "${TMPDIR:-/tmp}/jarvis2-control.XXXXXX")"
trap 'rm -rf "$OUT_DIR"' EXIT

# `check.sh speech`: headless local-speech checks only (no mic, no permission prompt, no window,
# no download). Pass a model folder as $2 to also verify and time real, already downloaded weights.
if [ "${1:-}" = "speech" ]; then
  cp "$DIR/tests/LocalSpeechTests.swift" "$OUT_DIR/main.swift"
  xcrun --sdk macosx swiftc -swift-version 5 -D JARVIS2_SPEECH_FIXTURE -o "$OUT_DIR/jarvis2-speech-tests" \
    "$DIR/Jarvis2LocalSpeechSeams.swift" "$DIR/../live-control/LiveLocalSpeech.swift" \
    "$DIR/Jarvis2LocalSpeech.swift" "$OUT_DIR/main.swift"
  if [ -n "${2:-}" ]; then "$OUT_DIR/jarvis2-speech-tests" --real-weights "$2"; else "$OUT_DIR/jarvis2-speech-tests"; fi
  exit $?
fi

# `check.sh pure`: headless checks of the pure safety logic in Jarvis2PureChecks.swift (stroke
# release point, physical-click approval, address policy, Finder aliases). No event is posted, no
# window opens and no permission is asked; files live in a temp folder.
if [ "${1:-}" = "pure" ]; then
  cp "$DIR/tests/PureChecksTests.swift" "$OUT_DIR/main.swift"
  xcrun --sdk macosx swiftc -swift-version 5 -o "$OUT_DIR/jarvis2-pure-tests" \
    "$DIR/Jarvis2PureChecks.swift" "$OUT_DIR/main.swift"
  "$OUT_DIR/jarvis2-pure-tests"
  exit $?
fi

BIN="$OUT_DIR/persi-jarvis2-control"
SOURCES=(
  "$DIR/Jarvis2Protocol.swift"
  "$DIR/Jarvis2Permissions.swift"
  "$DIR/Jarvis2AppResolver.swift"
  "$DIR/Jarvis2LayoutSummary.swift"
  "$DIR/Jarvis2CaptureAndAX.swift"
  "$DIR/Jarvis2InputAndApps.swift"
  "$DIR/Jarvis2Takeover.swift"
  "$DIR/Jarvis2PureChecks.swift"
  "$DIR/Jarvis2Gestures.swift"
  "$DIR/Jarvis2LocalSpeechSeams.swift"
  "$DIR/../live-control/LiveLocalSpeech.swift"
  "$DIR/Jarvis2LocalSpeech.swift"
  "$DIR/Jarvis2VoiceBridge.swift"
  "$DIR/main.swift"
)

xcrun --sdk macosx swiftc -swift-version 5 -O -o "$BIN" "${SOURCES[@]}"

"$BIN" --version
"$BIN" --capabilities
"$BIN" --permissions
"$BIN" --self-test

printf '{"id":"t1","op":"ping"}\n{"id":"t2","op":"resolve_app","appName":"notes"}\n{"id":"t3","op":"permissions"}\n{"id":"t3b","op":"locate_persi"}\n{"id":"t4","op":"shutdown"}\n' | "$BIN" --stdio
