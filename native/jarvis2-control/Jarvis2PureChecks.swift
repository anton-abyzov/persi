import CoreGraphics
import Darwin
import Foundation

/// Pure or Foundation-only safety checks shared by the helper and the headless tests in
/// `tests/PureChecksTests.swift` (`check.sh pure`). Nothing here posts events, opens a window or
/// asks for a permission.

/// Runs one press-and-trace stroke through injected effects, so the release point can be tested.
/// The button goes down at the first point and is released exactly once on every path out.
/// Only a stroke that reaches its end is released there. On an early exit:
/// - a pointer takeover (the user moved the mouse): released where the pointer is now, and the
///   pointer is never moved, so the user keeps the mouse they took over;
/// - halt, cancel_turn, Esc-Esc, Stop or a failed event: released in place when the current point
///   belongs to the gate-checked app (the same owner as the start and the end); otherwise moved
///   straight to the end point when its owner is still the one checked before the press; otherwise
///   moved back to the start point, which the gate checked. It never drags back to the start just
///   to release inside the same app, which could click a button there.
enum Jarvis2StrokeRunner {
    enum Step: Equatable {
        case move
        case down
        case drag
        case up
    }

    static func run(
        start: CGPoint,
        trace: [CGPoint],
        kind: String,
        stepMicros: useconds_t,
        post: (Step, CGPoint) -> Bool,
        isCancelled: () -> Bool,
        pause: (useconds_t) -> Void,
        ownerAt: (CGPoint) -> String?,
        pointerTakenOver: () -> Bool,
        currentPointer: () -> CGPoint?
    ) -> (ok: Bool, detail: String) {
        if isCancelled() { return (false, "cancelled_before_gesture") }
        let end = trace.last ?? start
        // The owners the gate checked, read before the press.
        let startOwner = ownerAt(start)
        let endOwner = ownerAt(end)
        if isCancelled() { return (false, "cancelled_before_gesture") }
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
                let release = earlyReleasePoint(
                    here: here, start: start, end: end, startOwner: startOwner, endOwner: endOwner,
                    ownerAt: ownerAt, pointerTakenOver: pointerTakenOver(), currentPointer: currentPointer
                )
                if release.moveFirst { _ = post(.drag, release.point) }
                _ = post(.up, release.point)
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

    /// Pure: where an unfinished stroke releases, and whether the pointer moves there first.
    static func earlyReleasePoint(
        here: CGPoint,
        start: CGPoint,
        end: CGPoint,
        startOwner: String?,
        endOwner: String?,
        ownerAt: (CGPoint) -> String?,
        pointerTakenOver: Bool,
        currentPointer: () -> CGPoint?
    ) -> (point: CGPoint, moveFirst: Bool) {
        if pointerTakenOver {
            // Release where the user's pointer is; never warp it. Unknown: the last point posted.
            return (currentPointer() ?? here, false)
        }
        if let startOwner, startOwner == endOwner, ownerAt(here) == startOwner {
            return (here, false)
        }
        if let endOwner, ownerAt(end) == endOwner {
            return (end, here != end)
        }
        return (start, here != start)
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
