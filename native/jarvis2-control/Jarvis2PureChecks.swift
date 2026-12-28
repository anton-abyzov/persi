import CoreGraphics
import Darwin
import Foundation

/// Pure or Foundation-only safety checks shared by the helper and the headless tests in
/// `tests/PureChecksTests.swift` (`check.sh pure`). Nothing here posts events, opens a window or
/// asks for a permission.

/// Runs one press-and-trace stroke through injected effects, so the release point can be tested.
/// The button goes down at the first point. Only a stroke that reaches its end is released there;
/// on any early exit (halt, cancel_turn, takeover, a failed event) the pointer returns to the start
/// point, which the gate checked, and is released there, so the drop is a no-op return.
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
        pause: (useconds_t) -> Void
    ) -> (ok: Bool, detail: String) {
        if isCancelled() { return (false, "cancelled_before_gesture") }
        guard post(.move, start) else { return (false, "cgevent_create_failed") }
        pause(stepMicros)
        if isCancelled() { return (false, "cancelled_before_gesture") }
        guard post(.down, start) else { return (false, "cgevent_create_failed") }
        var completed = false
        var moved = false
        defer {
            // The button is released on every path out. Unless the stroke completed, the pointer
            // goes back to the start first, so nothing is dropped at an unchecked point.
            if completed {
                _ = post(.up, trace.last ?? start)
            } else {
                if moved { _ = post(.drag, start) }
                _ = post(.up, start)
            }
        }
        pause(stepMicros * 2)
        for point in trace {
            if isCancelled() { return (false, "cancelled_mid_stroke") }
            moved = true
            guard post(.drag, point) else { return (false, "cgevent_create_failed") }
            pause(stepMicros)
        }
        pause(stepMicros * 2)
        if isCancelled() { return (false, "cancelled_mid_stroke") }
        completed = true
        return (true, "\(kind):\(trace.count)_steps")
    }
}

/// The physical-click approval accepts only a real left-mouse event from the HID system state
/// that does not carry the agent's own event tag.
enum Jarvis2PhysicalClick {
    static let hidSystemStateID = Int64(CGEventSourceStateID.hidSystemState.rawValue)

    static func isPhysicalApproval(eventType: CGEventType?, userData: Int64, sourceStateID: Int64, agentTag: Int64) -> Bool {
        guard let eventType, eventType == .leftMouseDown || eventType == .leftMouseUp else { return false }
        return userData != agentTag && sourceStateID == hidSystemStateID
    }
}

/// open_url: every address a host resolves to must be public.
enum Jarvis2AddressPolicy {
    /// Pure: true for loopback, link-local, private, unspecified, multicast, broadcast and reserved
    /// addresses. `bytes` is a 4-byte IPv4 or 16-byte IPv6 address in network order; any other
    /// length is refused.
    static func isBlockedAddress(_ bytes: [UInt8]) -> Bool {
        if bytes.count == 4 { return isBlockedIPv4(bytes) }
        guard bytes.count == 16 else { return true }
        let b = bytes
        if b[0] == 0xff { return true } // multicast ff00::/8
        if b[0] & 0xfe == 0xfc { return true } // unique local fc00::/7
        if b[0] == 0xfe && b[1] & 0xc0 == 0x80 { return true } // link-local fe80::/10
        if b[0] == 0xfe && b[1] & 0xc0 == 0xc0 { return true } // site-local fec0::/10
        let firstTen = b[0..<10].allSatisfy { $0 == 0 }
        if firstTen && b[10] == 0xff && b[11] == 0xff { return isBlockedIPv4(Array(b[12..<16])) } // ::ffff:a.b.c.d
        if b[0..<12].allSatisfy({ $0 == 0 }) { return true } // ::, ::1 and IPv4-compatible ::/96
        if b[0] == 0x00 && b[1] == 0x64 && b[2] == 0xff && b[3] == 0x9b && b[4..<12].allSatisfy({ $0 == 0 }) {
            return isBlockedIPv4(Array(b[12..<16])) // NAT64 64:ff9b::/96
        }
        return false
    }

    private static func isBlockedIPv4(_ b: [UInt8]) -> Bool {
        switch b[0] {
        case 0, 10, 127: return true // unspecified, private, loopback
        case 169 where b[1] == 254: return true // link-local
        case 172 where (16...31).contains(b[1]): return true
        case 192 where b[1] == 168: return true
        case 224...255: return true // multicast, reserved and broadcast
        default: return false
        }
    }

    /// Resolves `host` with getaddrinfo. nil means every address is public; a failed lookup
    /// (offline, unknown name) or no address is refused.
    static func resolvedHostRefusal(_ rawHost: String) -> String? {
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
        return addresses.contains(where: isBlockedAddress) ? "local_address_blocked" : nil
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
