import AppKit
import ApplicationServices
import CoreGraphics
import Foundation

/// Pointer gestures for Jarvis 2: move the pointer, drag, and draw one polyline.
/// Every gesture checks the cancel generation before each point, so `halt`, `cancel_turn`, a
/// takeover or shutdown stops it mid-stroke, and a pressed button is always released.
/// Synthetic events carry `Jarvis2InputAndApps.agentEventUserDataTag` and are recorded on the
/// takeover detector, so the agent's own motion never reads as the user taking over.
enum Jarvis2Gestures {
    /// Mirrors `JARVIS2_MAX_DRAW_POINTS` and `JARVIS2_MAX_GESTURE_COORD` in safetyAndCommands.ts.
    static let maxPoints = 200
    static let maxCoord = 16_384.0
    /// At most this many drag events per gesture, so a stroke ends well inside the 15 s request timeout.
    static let maxSteps = 1_200
    static let stepPx = 6.0
    static let stepMicros: useconds_t = 5_000

    private static let cancelLock = NSLock()
    private static var cancelGeneration: UInt64 = 0
    /// Counts pointer takeovers (the user moved the mouse), so a stroke knows to release in place.
    private static var pointerTakeovers: UInt64 = 0

    static func currentGeneration() -> UInt64 {
        cancelLock.lock()
        defer { cancelLock.unlock() }
        return cancelGeneration
    }

    /// Stops every gesture that started before this call, at its next point. `pointerTakeover`
    /// marks that the user took the mouse, so a running stroke releases where the pointer is.
    static func cancelAll(pointerTakeover: Bool = false) {
        cancelLock.lock()
        cancelGeneration &+= 1
        if pointerTakeover { pointerTakeovers &+= 1 }
        cancelLock.unlock()
    }

    static func pointerTakeoverCount() -> UInt64 {
        cancelLock.lock()
        defer { cancelLock.unlock() }
        return pointerTakeovers
    }

    static func isCancelled(since generation: UInt64) -> Bool {
        return currentGeneration() != generation
    }

    static func validCoord(_ value: Double) -> Bool {
        return value.isFinite && abs(value) <= maxCoord
    }

    static func validPolyline(_ points: [CGPoint]) -> Bool {
        guard (2...maxPoints).contains(points.count) else { return false }
        return points.allSatisfy { validCoord(Double($0.x)) && validCoord(Double($0.y)) }
    }

    private static func distance(_ a: CGPoint, _ b: CGPoint) -> Double {
        return hypot(Double(b.x - a.x), Double(b.y - a.y))
    }

    /// Pure: evenly spaced points along a polyline, at most `maxSteps`, ending exactly on its last point.
    static func path(along points: [CGPoint]) -> [CGPoint] {
        guard let last = points.last, points.count >= 2 else { return points }
        var total = 0.0
        for i in 1..<points.count { total += distance(points[i - 1], points[i]) }
        guard total > 0 else { return [last] }
        let steps = max(1, min(maxSteps, Int((total / stepPx).rounded(.up))))
        let spacing = total / Double(steps)
        var out: [CGPoint] = []
        out.reserveCapacity(steps)
        var segment = 1
        var segmentBase = 0.0
        var segmentLength = distance(points[0], points[1])
        for k in 1..<steps {
            let target = Double(k) * spacing
            while segment < points.count - 1 && segmentBase + segmentLength < target {
                segmentBase += segmentLength
                segment += 1
                segmentLength = distance(points[segment - 1], points[segment])
            }
            let a = points[segment - 1]
            let b = points[segment]
            let t = segmentLength > 0 ? min(1, max(0, (target - segmentBase) / segmentLength)) : 1
            out.append(CGPoint(x: Double(a.x) + Double(b.x - a.x) * t, y: Double(a.y) + Double(b.y - a.y) * t))
        }
        out.append(last)
        return out
    }

    private static func post(_ type: CGEventType, at point: CGPoint, takeover: Jarvis2TakeoverDetector) -> Bool {
        guard let event = CGEvent(mouseEventSource: nil, mouseType: type, mouseCursorPosition: point, mouseButton: .left) else {
            return false
        }
        event.setIntegerValueField(.eventSourceUserData, value: Jarvis2InputAndApps.agentEventUserDataTag)
        _ = takeover.recordPointerPosition(x: Double(point.x), y: Double(point.y), generatedByAgent: true)
        event.post(tap: .cghidEventTap)
        return true
    }

    /// Escape down and up, tagged as the agent's own event so the takeover monitor ignores it.
    private static func postEscape(takeover _: Jarvis2TakeoverDetector) -> Bool {
        let escape: CGKeyCode = 53
        guard let down = CGEvent(keyboardEventSource: nil, virtualKey: escape, keyDown: true),
              let up = CGEvent(keyboardEventSource: nil, virtualKey: escape, keyDown: false) else { return false }
        for event in [down, up] {
            event.setIntegerValueField(.eventSourceUserData, value: Jarvis2InputAndApps.agentEventUserDataTag)
            event.post(tap: .cghidEventTap)
        }
        return true
    }

    static func movePointer(x: Double, y: Double, takeover: Jarvis2TakeoverDetector) -> (ok: Bool, detail: String) {
        guard AXIsProcessTrusted() else { return (false, "permission_required:accessibility") }
        guard validCoord(x), validCoord(y) else { return (false, "invalid_gesture") }
        guard post(.mouseMoved, at: CGPoint(x: x, y: y), takeover: takeover) else {
            return (false, "cgevent_create_failed")
        }
        return (true, "moved:\(Int(x)),\(Int(y))")
    }

    static func drag(from: CGPoint, to: CGPoint, generation: UInt64, takeover: Jarvis2TakeoverDetector) -> (ok: Bool, detail: String) {
        return pressAndTrace([from, to], kind: "dragged", generation: generation, takeover: takeover)
    }

    static func draw(points: [CGPoint], generation: UInt64, takeover: Jarvis2TakeoverDetector) -> (ok: Bool, detail: String) {
        return pressAndTrace(points, kind: "drew", generation: generation, takeover: takeover)
    }

    /// Presses at the first point and traces the polyline. A completed stroke releases at the last
    /// point; an early exit presses Escape and releases where the pointer is (`Jarvis2StrokeRunner`).
    private static func pressAndTrace(
        _ points: [CGPoint],
        kind: String,
        generation: UInt64,
        takeover: Jarvis2TakeoverDetector
    ) -> (ok: Bool, detail: String) {
        guard AXIsProcessTrusted() else { return (false, "permission_required:accessibility") }
        guard validPolyline(points) else { return (false, "invalid_gesture") }
        let takeoversAtStart = pointerTakeoverCount()
        return Jarvis2StrokeRunner.run(
            start: points[0],
            trace: path(along: points),
            kind: kind,
            stepMicros: stepMicros,
            post: { step, point in
                if step == .cancelKey { return postEscape(takeover: takeover) }
                let type: CGEventType
                switch step {
                case .move: type = .mouseMoved
                case .down: type = .leftMouseDown
                case .drag: type = .leftMouseDragged
                case .up: type = .leftMouseUp
                case .cancelKey: return false
                }
                return post(type, at: point, takeover: takeover)
            },
            isCancelled: { isCancelled(since: generation) },
            pause: { usleep($0) },
            pointerTakenOver: { pointerTakeoverCount() != takeoversAtStart },
            currentPointer: { CGEvent(source: nil)?.location }
        )
    }
}

/// open_url and open_path. The desktop classifier decides first; these checks repeat its rules
/// and, for a path, apply them again after resolving every symbolic link.
enum Jarvis2OpenTargets {
    /// Mirrors `JARVIS2_MAX_OPEN_URL_LENGTH` and `JARVIS2_MAX_OPEN_PATH_LENGTH`.
    static let maxURL = 2_048
    static let maxPath = 1_024

    /// Mirrors `BLOCKED_OPEN_PATH_EXTENSIONS` in safetyAndCommands.ts.
    static let blockedExtensions: Set<String> = [
        "app", "appex", "action", "applescript", "bash", "bat", "bundle", "cmd", "command",
        "configprofile", "csh", "dmg", "exe", "fileloc", "fish", "framework", "inetloc", "jar",
        "kext", "ksh", "mobileconfig", "mpkg", "msi", "osax", "pkg", "pl", "plugin", "prefpane",
        "py", "pyw", "qlgenerator", "rb", "saver", "scpt", "scptd", "service", "sh", "shortcut",
        "systemextension", "tcsh", "terminal", "tool", "url", "vbs", "webloc", "workflow", "xpc",
        "zsh",
    ]

    static let credentialSegmentPattern =
        #"^(?:keychains?|credentials?|secrets?|tokens?|passwords?|private[-_ ]?keys?)$|keychain|^id_(?:rsa|dsa|ecdsa|ed25519)|\.(?:pem|p12|pfx|kdbx|gpg|pgp|ovpn)$"#
    static let persiStatePattern = #"statev2\.sqlite|serversecretstore|keychain|x-specwithcode-desktop-proof"#

    private static func hasUnsafeScalar(_ value: String, allowSpace: Bool) -> Bool {
        return value.unicodeScalars.contains { scalar in
            let v = scalar.value
            if v == 0x20 { return !allowSpace }
            return v < 0x20 || (0x7f...0xa0).contains(v) || v == 0x2028 || v == 0x2029 || scalar == "\\"
                || scalar.properties.generalCategory == .format
        }
    }

    private static func isNormalizedAbsolute(_ path: String) -> Bool {
        guard path.hasPrefix("/"), path != "/" else { return false }
        return path.dropFirst().split(separator: "/", omittingEmptySubsequences: false).allSatisfy {
            !$0.isEmpty && $0 != "." && $0 != ".."
        }
    }

    /// Pure lexical check; nil means the path may open.
    static func pathRefusal(_ path: String, home rawHome: String) -> String? {
        guard (1...maxPath).contains(path.utf8.count), !hasUnsafeScalar(path, allowSpace: true) else { return "invalid_path" }
        guard isNormalizedAbsolute(path) else { return "path_not_normalized" }
        var home = rawHome
        while home.count > 1 && home.hasSuffix("/") { home.removeLast() }
        guard isNormalizedAbsolute(home) else { return "home_unknown" }
        guard path == home || path.hasPrefix(home + "/") else { return "outside_home" }
        if path.range(of: persiStatePattern, options: [.regularExpression, .caseInsensitive]) != nil {
            return "persi_state_blocked"
        }
        let inside = path == home ? [] : String(path.dropFirst(home.count + 1)).split(separator: "/").map(String.init)
        if inside.contains(where: { $0.hasPrefix(".") }) { return "hidden_path_blocked" }
        if inside.first?.lowercased() == "library" { return "library_blocked" }
        if inside.contains(where: { $0.range(of: credentialSegmentPattern, options: [.regularExpression, .caseInsensitive]) != nil }) {
            return "credential_path_blocked"
        }
        for segment in inside {
            guard let dot = segment.lastIndex(of: "."), dot != segment.startIndex else { continue }
            let ext = segment[segment.index(after: dot)...].lowercased()
            if blockedExtensions.contains(ext) { return "executable_blocked" }
        }
        return nil
    }

    private static func isBlockedHost(_ rawHost: String) -> Bool {
        var host = rawHost.lowercased()
        if host.hasPrefix("[") && host.hasSuffix("]") { host = String(host.dropFirst().dropLast()) }
        while host.hasSuffix(".") { host.removeLast() }
        if host.isEmpty || host == "localhost" || host.hasSuffix(".localhost") { return true }
        if ["metadata", "metadata.google.internal", "instance-data"].contains(host) { return true }
        if host.contains(":") {
            // IPv6: loopback, unspecified, mapped or compatible IPv4, and link-local.
            return host.hasPrefix("::") || host.hasPrefix("0:") || host.hasPrefix("fe8") || host.hasPrefix("fe9")
                || host.hasPrefix("fea") || host.hasPrefix("feb")
        }
        // A browser reads a host whose last label is a number (2130706433, 0x7f.1, 127.1) as an
        // IPv4 address: any such host that is not a plain dotted quad is refused, and so are
        // loopback, 0.x and link-local quads.
        let lastLabel = host.split(separator: ".").last.map(String.init) ?? host
        if lastLabel.range(of: #"^(?:0x[0-9a-f]*|[0-9]+)$"#, options: .regularExpression) != nil {
            let parts = host.split(separator: ".", omittingEmptySubsequences: false)
            guard parts.count == 4, parts.allSatisfy({ $0.range(of: #"^(?:0|[1-9][0-9]{0,2})$"#, options: .regularExpression) != nil }) else {
                return true
            }
            return parts[0] == "127" || parts[0] == "0" || (parts[0] == "169" && parts[1] == "254")
        }
        return false
    }

    /// Pure; nil means the address may open. mailto is allowed here because the desktop already
    /// asked for a physical click.
    static func urlRefusal(_ raw: String) -> String? {
        guard (1...maxURL).contains(raw.utf8.count), !hasUnsafeScalar(raw, allowSpace: false) else { return "invalid_url" }
        guard let components = URLComponents(string: raw), let scheme = components.scheme?.lowercased() else {
            return "invalid_url"
        }
        if ["persi", "studio", "specwithcode", "specweave"].contains(where: { scheme.hasPrefix($0) }) {
            return "persi_link_blocked"
        }
        if scheme == "mailto" { return nil }
        guard scheme == "http" || scheme == "https" else { return "scheme_blocked" }
        if components.user != nil || components.password != nil { return "credentials_blocked" }
        guard let host = components.host, !host.isEmpty else { return "invalid_url" }
        return isBlockedHost(host) ? "local_address_blocked" : nil
    }

    static func openPath(_ path: String) -> (ok: Bool, detail: String) {
        let home = NSHomeDirectory()
        if let refusal = pathRefusal(path, home: home) { return (false, refusal) }
        // Finder aliases are refused outright: NSWorkspace would open their target.
        if let refusal = Jarvis2PathLinks.aliasRefusal(path) { return (false, refusal) }
        // Links are resolved and the rules applied again, so a link inside home cannot reach
        // `.ssh`, Library, Persi's state or anything outside home. The resolved target is what opens.
        let resolvedHome = URL(fileURLWithPath: home).resolvingSymlinksInPath().standardizedFileURL.path
        let resolvedURL = URL(fileURLWithPath: path).resolvingSymlinksInPath().standardizedFileURL
        let resolved = resolvedURL.path
        if let refusal = pathRefusal(resolved, home: resolvedHome) { return (false, "resolved_\(refusal)") }
        if let refusal = Jarvis2PathLinks.aliasRefusal(resolved) { return (false, "resolved_\(refusal)") }
        var isDirectory: ObjCBool = false
        guard FileManager.default.fileExists(atPath: resolved, isDirectory: &isDirectory) else {
            return (false, "path_not_found")
        }
        if isDirectory.boolValue {
            if NSWorkspace.shared.isFilePackage(atPath: resolved) { return (false, "package_blocked") }
        } else if FileManager.default.isExecutableFile(atPath: resolved) {
            return (false, "executable_blocked")
        }
        return NSWorkspace.shared.open(resolvedURL) ? (true, "opened_path") : (false, "open_failed")
    }
}
