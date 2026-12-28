import CoreGraphics
import Darwin
import Foundation
import Security

/// Pure or Foundation-only safety checks shared by the helper and the headless tests in
/// `tests/PureChecksTests.swift` (`check.sh pure`). Nothing here posts events, opens a window or
/// asks for a permission.

/// Runs one press-and-trace stroke through injected effects, so the release point can be tested.
/// The button goes down at the first point and is released exactly once on every path out.
/// Only a stroke that reaches its end is released there. On any early exit (halt, cancel_turn,
/// Esc-Esc, Stop, a pointer takeover or a failed event) the stroke is abandoned, not finished:
/// - Escape is pressed while the button is still down, which cancels a drag-and-drop session in
///   Finder and AppKit apps, so nothing is dropped;
/// - the button is then released where the pointer already is (after a takeover, where the user's
///   pointer is now), and the pointer is never moved, so no unchecked point is clicked and the
///   user keeps the mouse they took over.
/// Proof limit: an app that ignores Escape during a drag sees the drag end where it stopped.
enum Jarvis2StrokeRunner {
    enum Step: Equatable {
        case move
        case down
        case drag
        case up
        /// Escape key down and up, tagged as the agent's own event.
        case cancelKey
    }

    static func run(
        start: CGPoint,
        trace: [CGPoint],
        kind: String,
        stepMicros: useconds_t,
        post: (Step, CGPoint) -> Bool,
        isCancelled: () -> Bool,
        pause: (useconds_t) -> Void,
        pointerTakenOver: () -> Bool,
        currentPointer: () -> CGPoint?
    ) -> (ok: Bool, detail: String) {
        if isCancelled() { return (false, "cancelled_before_gesture") }
        let end = trace.last ?? start
        guard post(.move, start) else { return (false, "cgevent_create_failed") }
        pause(stepMicros)
        if isCancelled() { return (false, "cancelled_before_gesture") }
        guard post(.down, start) else { return (false, "cgevent_create_failed") }
        var completed = false
        var here = start
        defer {
            if completed {
                _ = post(.up, end)
            } else {
                let point = earlyReleasePoint(here: here, pointerTakenOver: pointerTakenOver(), currentPointer: currentPointer)
                _ = post(.cancelKey, point)
                _ = post(.up, point)
            }
        }
        pause(stepMicros * 2)
        for point in trace {
            if isCancelled() { return (false, "cancelled_mid_stroke") }
            guard post(.drag, point) else { return (false, "cgevent_create_failed") }
            here = point
            pause(stepMicros)
        }
        pause(stepMicros * 2)
        if isCancelled() { return (false, "cancelled_mid_stroke") }
        completed = true
        return (true, "\(kind):\(trace.count)_steps")
    }

    /// Pure: where an abandoned stroke releases. Never a point the pointer has to move to.
    static func earlyReleasePoint(
        here: CGPoint,
        pointerTakenOver: Bool,
        currentPointer: () -> CGPoint?
    ) -> CGPoint {
        if pointerTakenOver { return currentPointer() ?? here }
        return here
    }
}

/// The physical-click approval accepts only a left-mouse event that does not carry the agent's
/// own event tag, did not come from this helper's process, and comes from the HID system state or
/// from no process (pid 0, the window server delivering hardware input). A real click on the
/// non-activating panel has not yet been shown to report the HID state, so pid 0 is accepted too.
enum Jarvis2PhysicalClick {
    static let hidSystemStateID = Int64(CGEventSourceStateID.hidSystemState.rawValue)

    static func isPhysicalApproval(
        eventType: CGEventType?,
        userData: Int64,
        sourceStateID: Int64,
        sourcePID: Int64,
        ownPID: Int64,
        agentTag: Int64
    ) -> Bool {
        guard let eventType, eventType == .leftMouseDown || eventType == .leftMouseUp else { return false }
        guard userData != agentTag, sourcePID != ownPID else { return false }
        return sourceStateID == hidSystemStateID || sourcePID == 0
    }
}

/// open_url: every address a host resolves to must be public. Loopback, unspecified, link-local,
/// multicast, broadcast and reserved addresses are always refused; private, shared (CGNAT),
/// benchmarking, IETF-protocol and unique-local ranges only open with `approvedLocal`, which the
/// desktop sets after a physical-click approval of that address.
enum Jarvis2AddressPolicy {
    enum AddressClass: Equatable {
        case publicAddress
        case localNetwork
        case alwaysBlocked
    }

    /// Pure. `bytes` is a 4-byte IPv4 or 16-byte IPv6 address in network order; any other length
    /// is always blocked.
    static func classify(_ bytes: [UInt8]) -> AddressClass {
        if bytes.count == 4 { return classifyIPv4(bytes) }
        guard bytes.count == 16 else { return .alwaysBlocked }
        let b = bytes
        if b[0] == 0xff { return .alwaysBlocked } // multicast ff00::/8
        if b[0] == 0xfe && b[1] & 0xc0 == 0x80 { return .alwaysBlocked } // link-local fe80::/10
        if b[0] == 0xfe && b[1] & 0xc0 == 0xc0 { return .localNetwork } // site-local fec0::/10
        if b[0] & 0xfe == 0xfc { return .localNetwork } // unique local fc00::/7
        let firstTen = b[0..<10].allSatisfy { $0 == 0 }
        if firstTen && b[10] == 0xff && b[11] == 0xff { return classifyIPv4(Array(b[12..<16])) } // ::ffff:a.b.c.d
        if b[0..<12].allSatisfy({ $0 == 0 }) { return .alwaysBlocked } // ::, ::1 and IPv4-compatible ::/96
        if b[0] == 0x00 && b[1] == 0x64 && b[2] == 0xff && b[3] == 0x9b && b[4..<12].allSatisfy({ $0 == 0 }) {
            return classifyIPv4(Array(b[12..<16])) // NAT64 64:ff9b::/96
        }
        if b[0] == 0x20 && b[1] == 0x02 { return classifyIPv4(Array(b[2..<6])) } // 6to4 2002::/16
        return .publicAddress
    }

    private static func classifyIPv4(_ b: [UInt8]) -> AddressClass {
        switch b[0] {
        case 0, 127: return .alwaysBlocked // unspecified, loopback
        case 169 where b[1] == 254: return .alwaysBlocked // link-local
        case 224...255: return .alwaysBlocked // multicast, reserved and broadcast
        case 10: return .localNetwork
        case 100 where b[1] & 0xc0 == 64: return .localNetwork // shared address space 100.64.0.0/10
        case 172 where (16...31).contains(b[1]): return .localNetwork
        case 192 where b[1] == 168: return .localNetwork
        case 192 where b[1] == 0 && b[2] == 0: return .localNetwork // IETF protocol assignments 192.0.0.0/24
        case 198 where b[1] & 0xfe == 18: return .localNetwork // benchmarking 198.18.0.0/15
        default: return .publicAddress
        }
    }

    /// Pure: true when open_url must refuse this address.
    static func isBlockedAddress(_ bytes: [UInt8], approvedLocal: Bool = false) -> Bool {
        switch classify(bytes) {
        case .publicAddress: return false
        case .localNetwork: return !approvedLocal
        case .alwaysBlocked: return true
        }
    }

    /// Resolves `host` with getaddrinfo. nil means every address may open; a failed lookup
    /// (offline, unknown name) or no address is refused. Blocking: call it through `boundedLookup`.
    static func resolvedHostRefusal(_ rawHost: String, approvedLocal: Bool = false) -> String? {
        var host = rawHost
        if host.hasPrefix("[") && host.hasSuffix("]") { host = String(host.dropFirst().dropLast()) }
        guard !host.isEmpty else { return "invalid_url" }
        var hints = addrinfo()
        hints.ai_family = AF_UNSPEC
        hints.ai_socktype = SOCK_STREAM
        var list: UnsafeMutablePointer<addrinfo>?
        guard getaddrinfo(host, nil, &hints, &list) == 0, let first = list else {
            return "host_unresolved"
        }
        defer { freeaddrinfo(first) }
        var addresses: [[UInt8]] = []
        var cursor: UnsafeMutablePointer<addrinfo>? = first
        while let info = cursor {
            if let sa = info.pointee.ai_addr {
                switch Int32(sa.pointee.sa_family) {
                case AF_INET:
                    var v4 = sa.withMemoryRebound(to: sockaddr_in.self, capacity: 1) { $0.pointee.sin_addr }
                    addresses.append(withUnsafeBytes(of: &v4) { Array($0) })
                case AF_INET6:
                    var v6 = sa.withMemoryRebound(to: sockaddr_in6.self, capacity: 1) { $0.pointee.sin6_addr }
                    addresses.append(withUnsafeBytes(of: &v6) { Array($0) })
                default:
                    addresses.append([])
                }
            }
            cursor = info.pointee.ai_next
        }
        guard !addresses.isEmpty else { return "host_unresolved" }
        return addresses.contains(where: { isBlockedAddress($0, approvedLocal: approvedLocal) }) ? "local_address_blocked" : nil
    }
}

/// open_url off the request loop: the lookup runs with a hard timeout, and halt or cancel_turn
/// read while it runs (or right after it) stop the open.
enum Jarvis2OpenURLFlow {
    static let lookupTimeout: TimeInterval = 2

    private final class Box {
        let lock = NSLock()
        var value: String??
    }

    /// Runs `resolve` on a background queue and waits at most `timeout`. A lookup that does not
    /// finish in time is refused as host_unresolved; its thread is left to finish on its own.
    static func boundedLookup(timeout: TimeInterval, resolve: @escaping () -> String?) -> String? {
        let box = Box()
        let done = DispatchSemaphore(value: 0)
        DispatchQueue.global(qos: .userInitiated).async {
            let refusal = resolve()
            box.lock.lock()
            box.value = .some(refusal)
            box.lock.unlock()
            done.signal()
        }
        guard done.wait(timeout: .now() + timeout) == .success else { return "host_unresolved" }
        box.lock.lock()
        defer { box.lock.unlock() }
        return box.value ?? "host_unresolved"
    }

    /// Blocking; runs on a background queue. `refusal` is the lexical URL check and `open` the
    /// real NSWorkspace open, both injected so this compiles without AppKit.
    static func run(
        raw: String,
        approvedLocal: Bool,
        timeout: TimeInterval = lookupTimeout,
        isCancelled: () -> Bool,
        refusal: (String) -> String?,
        resolve: @escaping (_ host: String, _ approvedLocal: Bool) -> String?,
        open: (URL) -> Bool
    ) -> (ok: Bool, detail: String) {
        if isCancelled() { return (false, "cancelled_before_open") }
        if let refused = refusal(raw) { return (false, refused) }
        guard let url = URL(string: raw) else { return (false, "invalid_url") }
        // A public name can resolve to a local address (nip.io, lvh.me): every address it
        // resolves to must pass the address policy, and a failed or slow lookup is refused.
        if let scheme = url.scheme?.lowercased(), scheme == "http" || scheme == "https" {
            guard let host = URLComponents(string: raw)?.host else { return (false, "invalid_url") }
            if let refused = boundedLookup(timeout: timeout, resolve: { resolve(host, approvedLocal) }) { return (false, refused) }
        }
        // Checked again immediately before the open: a halt during the lookup opens nothing.
        if isCancelled() { return (false, "cancelled_before_open") }
        return open(url) ? (true, "opened_url") : (false, "open_failed")
    }

    /// Returns at once; `completion` gets the result from `queue`.
    static func start(
        raw: String,
        approvedLocal: Bool,
        on queue: DispatchQueue,
        timeout: TimeInterval = lookupTimeout,
        isCancelled: @escaping () -> Bool,
        refusal: @escaping (String) -> String?,
        resolve: @escaping (_ host: String, _ approvedLocal: Bool) -> String? = {
            Jarvis2AddressPolicy.resolvedHostRefusal($0, approvedLocal: $1)
        },
        open: @escaping (URL) -> Bool,
        completion: @escaping ((ok: Bool, detail: String)) -> Void
    ) {
        queue.async {
            completion(run(raw: raw, approvedLocal: approvedLocal, timeout: timeout, isCancelled: isCancelled,
                           refusal: refusal, resolve: resolve, open: open))
        }
    }
}

/// open_path: Finder alias files are refused outright, because NSWorkspace opens their target and
/// `resolvingSymlinksInPath` does not follow them.
enum Jarvis2PathLinks {
    /// Checks every existing component of `path`. nil means no component is a Finder alias.
    static func aliasRefusal(_ path: String) -> String? {
        let parts = path.split(separator: "/").map(String.init)
        var prefix = ""
        for part in parts {
            prefix += "/" + part
            var st = stat()
            guard lstat(prefix, &st) == 0 else { return nil } // missing: open_path reports path_not_found
            let url = URL(fileURLWithPath: prefix)
            guard let values = try? url.resourceValues(forKeys: [.isAliasFileKey, .isSymbolicLinkKey]),
                let isAlias = values.isAliasFile, let isSymlink = values.isSymbolicLink
            else {
                return "link_unreadable"
            }
            // isAliasFile is also true for a symbolic link; links are resolved and re-checked separately.
            if isAlias && !isSymlink { return "finder_alias_blocked" }
        }
        return nil
    }
}

/// Virtual key codes for every key name the TypeScript side can send in a hotkey chord
/// (`packages/shared/src/jarvis2/safetyAndCommands.ts`: letters, digits, f1-f12, arrows, page and
/// edge keys, return, tab, space, delete, escape and the punctuation keys).
enum Jarvis2KeyMap {
    static let table: [String: CGKeyCode] = [
        "a": 0, "s": 1, "d": 2, "f": 3, "h": 4, "g": 5, "z": 6, "x": 7, "c": 8, "v": 9,
        "b": 11, "q": 12, "w": 13, "e": 14, "r": 15, "y": 16, "t": 17, "1": 18, "2": 19,
        "3": 20, "4": 21, "6": 22, "5": 23, "=": 24, "9": 25, "7": 26, "-": 27, "8": 28,
        "0": 29, "]": 30, "o": 31, "u": 32, "[": 33, "i": 34, "p": 35, "return": 36,
        "enter": 36, "l": 37, "j": 38, "'": 39, "k": 40, ";": 41, "\\": 42, ",": 43, "/": 44,
        "n": 45, "m": 46, ".": 47, "tab": 48, "space": 49, "`": 50,
        "delete": 51, "backspace": 51, "escape": 53, "esc": 53,
        "f1": 122, "f2": 120, "f3": 99, "f4": 118, "f5": 96, "f6": 97, "f7": 98, "f8": 100,
        "f9": 101, "f10": 109, "f11": 103, "f12": 111,
        "home": 115, "pageup": 116, "forwarddelete": 117, "end": 119, "pagedown": 121,
        "left": 123, "right": 124, "down": 125, "up": 126,
    ]

    static func virtualKeyCode(for name: String) -> CGKeyCode? {
        table[name]
    }
}

/// Bounds on numbers from a request, checked before any conversion that would trap
/// (`Int32(1e300)` and `Int(Double.infinity)` crash the helper). Same limits as the TypeScript
/// request schema: `JARVIS2_MAX_GESTURE_COORD` and `JARVIS2_MAX_SCROLL_DELTA`.
enum Jarvis2InputLimits {
    static let maxCoord = 16_384.0
    static let maxScrollDelta = 10_000.0

    static func validPoint(x: Double, y: Double) -> Bool {
        x.isFinite && y.isFinite && abs(x) <= maxCoord && abs(y) <= maxCoord
    }

    /// The wheel value for one scroll axis, or nil when the delta is not finite or out of range.
    static func scrollWheel(_ delta: Double) -> Int32? {
        guard delta.isFinite, abs(delta) <= maxScrollDelta else { return nil }
        return Int32(delta.rounded(.towardZero))
    }
}

/// Where an app may be opened from. The real path (every symbolic link resolved) must sit inside
/// the real path of an allowed folder, so a link in ~/Applications to a bundle elsewhere is refused.
enum Jarvis2AppLocation {
    static func allowedRoots(home: String) -> [String] {
        [
            "/Applications",
            "/System/Applications",
            "/System/Library/CoreServices",
            // Safari and other cryptex apps: /Applications/Safari.app links here.
            "/System/Cryptexes/App/System/Applications",
            "/System/Volumes/Preboot/Cryptexes/App/System/Applications",
            (home as NSString).appendingPathComponent("Applications"),
        ]
    }

    static func realPath(_ path: String) -> String? {
        guard let resolved = realpath(path, nil) else { return nil }
        defer { free(resolved) }
        return String(cString: resolved)
    }

    /// The bundle's real path when it exists inside an allowed folder, else nil.
    static func allowedRealPath(_ path: String, home: String = NSHomeDirectory()) -> String? {
        guard let real = realPath(path) else { return nil }
        let roots = allowedRoots(home: home).compactMap { realPath($0) }
        return roots.contains { real.hasPrefix($0.hasSuffix("/") ? $0 : $0 + "/") } ? real : nil
    }
}

/// Static code-signature check of an app bundle on disk (no UI, no prompt, nothing launched).
/// The bundle must carry an Apple-issued certificate chain, the expected bundle identifier and,
/// when this helper is itself signed with a team, the same team identifier.
enum Jarvis2CodeIdentity {
    /// Apple team identifiers are ten upper-case letters or digits; anything else is ignored.
    static func isTeamIdentifier(_ value: String) -> Bool {
        value.count == 10 && value.allSatisfy { ("A"..."Z").contains($0) || ("0"..."9").contains($0) }
    }

    static func requirementText(bundleId: String, teamId: String?) -> String {
        var text = "identifier \"\(bundleId)\" and anchor apple generic"
        if let teamId, isTeamIdentifier(teamId) {
            text += " and certificate leaf[subject.OU] = \"\(teamId)\""
        }
        return text
    }

    /// The team identifier this process is signed with, or nil for an unsigned or ad hoc build.
    static func ownTeamIdentifier() -> String? {
        var code: SecCode?
        guard SecCodeCopySelf([], &code) == errSecSuccess, let code else { return nil }
        var staticCode: SecStaticCode?
        guard SecCodeCopyStaticCode(code, [], &staticCode) == errSecSuccess, let staticCode else { return nil }
        var info: CFDictionary?
        guard SecCodeCopySigningInformation(staticCode, SecCSFlags(rawValue: kSecCSSigningInformation), &info) == errSecSuccess,
              let dict = info as? [String: Any],
              let team = dict[kSecCodeInfoTeamIdentifier as String] as? String,
              isTeamIdentifier(team)
        else { return nil }
        return team
    }

    /// True only when the bundle at `path` is validly signed and meets `requirement`.
    static func satisfies(path: String, requirement: String) -> Bool {
        var staticCode: SecStaticCode?
        guard SecStaticCodeCreateWithPath(URL(fileURLWithPath: path) as CFURL, [], &staticCode) == errSecSuccess,
              let staticCode
        else { return false }
        var req: SecRequirement?
        guard SecRequirementCreateWithString(requirement as CFString, [], &req) == errSecSuccess, let req else {
            return false
        }
        return SecStaticCodeCheckValidity(staticCode, SecCSFlags(rawValue: kSecCSCheckAllArchitectures), req) == errSecSuccess
    }
}

/// Which spoken utterance is current, and when its speech_done event is owed. Exactly one
/// speech_done goes out per utterance that was spoken: from the synthesizer's didFinish or
/// didCancel, or, when the host stops speech, from the stop itself. A stop clears the current
/// utterance, so the synthesizer's later didCancel no longer matches and no second event follows;
/// without the stop's own event the host waited for one that never came.
struct Jarvis2UtteranceTracker {
    private(set) var current: ObjectIdentifier?

    mutating func started(_ utterance: AnyObject) {
        current = ObjectIdentifier(utterance)
    }

    /// The synthesizer ended `utterance`; true when it is current and its event is owed now.
    mutating func ended(_ utterance: AnyObject) -> Bool {
        guard current == ObjectIdentifier(utterance) else { return false }
        current = nil
        return true
    }

    /// The host stopped speech; true when an utterance was current, so an interrupted event is owed.
    mutating func stopped() -> Bool {
        defer { current = nil }
        return current != nil
    }
}
