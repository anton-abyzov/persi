import Foundation

private let JARVIS2_HELPER_VERSION = "0.1.0-local"

private func makeCapabilities() -> Jarvis2CapabilitiesPayload {
    return Jarvis2CapabilitiesPayload(
        helper: "persi-jarvis2-control",
        version: JARVIS2_HELPER_VERSION,
        platform: "macos",
        separateFromLiveControl: true,
        speechInputEngines: Jarvis2VoiceBridge.probeSpeechInputEngines(),
        voiceOutputEngines: Jarvis2VoiceBridge.probeVoiceOutputEngines(),
        takeoverTriggers: ["esc_double_tap", "mouse_move", "stop_button"]
    )
}

private func runSelfTest() -> Int32 {
    var failures: [String] = []
    func assertEq<T: Equatable>(_ actual: T, _ expected: T, _ name: String) {
        if actual != expected {
            failures.append("FAIL \(name): expected \(expected), got \(actual)")
        }
    }

    // 1. Fast app resolution
    let chrome = Jarvis2AppResolver.resolve("  chrome ")
    assertEq(chrome.canonicalName, "Google Chrome", "resolve chrome")
    assertEq(chrome.bundleIdHint, "com.google.Chrome", "chrome bundle hint")
    let blender = Jarvis2AppResolver.resolve("blender")
    assertEq(blender.canonicalName, "Blender", "resolve blender")
    assertEq(blender.bundleIdHint, "org.blenderfoundation.blender", "blender bundle hint")
    let custom = Jarvis2AppResolver.resolve("my unfamiliar tool")
    assertEq(custom.canonicalName, "My Unfamiliar Tool", "resolve unknown app")

    // 2. Unfamiliar app layout summarizer
    let elems = [
        Jarvis2RawElement(role: "AXToolbar", label: "Tool Header", frame: Jarvis2Rect(x: 0, y: 40, width: 1400, height: 44)),
        Jarvis2RawElement(role: "AXGroup", label: "3D Viewport", frame: Jarvis2Rect(x: 320, y: 120, width: 820, height: 700)),
        Jarvis2RawElement(role: "AXOutline", label: "Inspector", frame: Jarvis2Rect(x: 1180, y: 120, width: 300, height: 700)),
        Jarvis2RawElement(role: "AXSheet", label: "Confirm Delete", frame: Jarvis2Rect(x: 500, y: 300, width: 400, height: 200)),
    ]
    let layout = Jarvis2LayoutSummarizer.summarize(
        appName: "Blender",
        elements: elems,
        viewportWidth: 1512,
        viewportHeight: 982
    )
    assertEq(layout.zones.count, 4, "layout zone count")
    assertEq(layout.zones[0].zone, .toolbar, "toolbar zone")
    assertEq(layout.zones[1].zone, .canvas, "canvas zone")
    assertEq(layout.zones[2].zone, .inspector, "inspector zone")
    assertEq(layout.zones[3].zone, .modal, "modal zone")

    let sparse = Jarvis2LayoutSummarizer.summarize(
        appName: "CustomCanvas",
        elements: [],
        viewportWidth: 1512,
        viewportHeight: 982
    )
    assertEq(sparse.summary.contains("screenshot vision"), true, "sparse AX fallback hint")

    // 3. Hardware-priority takeover state machine (Esc-Esc <= 1 s, mouse move >= 24 px)
    let takeover = Jarvis2TakeoverDetector(escWindowMs: 1_000, mouseThresholdPx: 24.0)
    assertEq(takeover.recordEscapePress(atMs: 1_000), nil, "single esc does not halt")
    assertEq(takeover.recordEscapePress(atMs: 2_500), nil, "slow second esc resets window")
    assertEq(takeover.recordEscapePress(atMs: 3_100), .escDoubleTap, "fast Esc-Esc halts")

    assertEq(takeover.recordPointerPosition(x: 100, y: 100, generatedByAgent: true), nil, "agent pointer sets anchor")
    assertEq(takeover.recordPointerPosition(x: 110, y: 105, generatedByAgent: false), nil, "small jitter ignored")
    assertEq(takeover.recordPointerPosition(x: 140, y: 100, generatedByAgent: false), .mouseMove, "intentional mouse move halts")
    assertEq(takeover.recordStopButton(), .stopButton, "stop button halts")

    // 4. Offline voice engine probe (no downloads, no TCC prompts)
    let speech = Jarvis2VoiceBridge.probeSpeechInputEngines()
    assertEq(speech["apple-speech"], "built_in_ready", "apple speech built-in")
    assertEq(speech["parakeet-local"], "not_installed", "parakeet reports not_installed without download")
    let tts = Jarvis2VoiceBridge.probeVoiceOutputEngines()
    assertEq(tts["macos-avspeech"], "built_in_ready", "macos avspeech built-in")
    assertEq(tts["local-neural-tts"], "not_installed", "local neural tts reports not_installed without download")

    // 5. JSONL protocol round-trip
    let decoded = Jarvis2Json.decodeRequest("{\"id\":\"req-1\",\"op\":\"resolve_app\",\"appName\":\"notes\"}")
    assertEq(decoded?.id, "req-1", "decode jsonl id")
    assertEq(decoded?.op, "resolve_app", "decode jsonl op")
    assertEq(decoded?.appName, "notes", "decode jsonl appName")

    if failures.isEmpty {
        print("jarvis2-control self-test: PASS (all pure-logic checks green; 0 windows, 0 TCC prompts, 0 downloads)")
        return 0
    } else {
        for failure in failures {
            fputs("\(failure)\n", stderr)
        }
        return 1
    }
}

private func runStdioLoop() -> Int32 {
    while let line = readLine() {
        let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty { continue }
        guard let req = Jarvis2Json.decodeRequest(trimmed) else {
            print(Jarvis2Json.encodeLine(Jarvis2NativeResponse(id: "unknown", ok: false, detail: "invalid_json")))
            fflush(stdout)
            continue
        }
        switch req.op {
        case "ping":
            print(Jarvis2Json.encodeLine(Jarvis2NativeResponse(id: req.id, ok: true, detail: "pong")))
        case "capabilities":
            let caps = Jarvis2Json.encodeLine(makeCapabilities())
            print(Jarvis2Json.encodeLine(Jarvis2NativeResponse(id: req.id, ok: true, detail: caps)))
        case "resolve_app":
            let resolved = Jarvis2AppResolver.resolve(req.appName ?? "")
            let installed = Jarvis2AppResolver.applicationBundleExists(named: resolved.canonicalName)
            let detail = "\(resolved.canonicalName)|installed=\(installed)"
            print(Jarvis2Json.encodeLine(Jarvis2NativeResponse(id: req.id, ok: true, detail: detail)))
        case "shutdown":
            print(Jarvis2Json.encodeLine(Jarvis2NativeResponse(id: req.id, ok: true, detail: "bye")))
            fflush(stdout)
            return 0
        default:
            print(Jarvis2Json.encodeLine(Jarvis2NativeResponse(id: req.id, ok: false, detail: "op_requires_live_session:\(req.op)")))
        }
        fflush(stdout)
    }
    return 0
}

let args = Array(CommandLine.arguments.dropFirst())
if args.contains("--version") {
    print("persi-jarvis2-control \(JARVIS2_HELPER_VERSION)")
    exit(0)
} else if args.contains("--capabilities") {
    print(Jarvis2Json.encodeLine(makeCapabilities()))
    exit(0)
} else if args.contains("--self-test") {
    exit(runSelfTest())
} else if args.contains("--stdio") {
    exit(runStdioLoop())
} else {
    print("Usage: persi-jarvis2-control [--version | --capabilities | --self-test | --stdio]")
    exit(0)
}
