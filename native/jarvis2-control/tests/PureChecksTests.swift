// Headless checks for Jarvis2PureChecks.swift: where a cancelled or failed stroke releases the
// button, which clicks count as a physical approval, which resolved addresses open_url refuses,
// and Finder alias refusal for open_path. No event is posted, no window opens and no permission is
// asked; files live in a temp folder. Run with `bash native/jarvis2-control/check.sh pure`.
import CoreGraphics
import Foundation

var failures = 0
func check(_ ok: Bool, _ name: String) {
    if ok { print("ok   \(name)") } else { failures += 1; print("FAIL \(name)") }
}

// MARK: stroke release point

struct Recorded: Equatable {
    let step: Jarvis2StrokeRunner.Step
    let point: CGPoint
}

func runStroke(cancelAfterDrags: Int? = nil, failDragAt: Int? = nil) -> (result: (ok: Bool, detail: String), events: [Recorded]) {
    let start = CGPoint(x: 10, y: 10)
    let trace = (1...10).map { CGPoint(x: 10 + Double($0) * 10, y: 10) }
    var events: [Recorded] = []
    var drags = 0
    let result = Jarvis2StrokeRunner.run(
        start: start,
        trace: trace,
        kind: "dragged",
        stepMicros: 0,
        post: { step, point in
            if step == .drag {
                drags += 1
                if let failDragAt, drags == failDragAt { return false }
            }
            events.append(Recorded(step: step, point: point))
            return true
        },
        isCancelled: { cancelAfterDrags.map { drags >= $0 } ?? false },
        pause: { _ in }
    )
    return (result, events)
}

let start = CGPoint(x: 10, y: 10)
let end = CGPoint(x: 110, y: 10)

let done = runStroke()
check(done.result.ok && done.result.detail == "dragged:10_steps", "stroke: a completed stroke succeeds")
check(done.events.last == Recorded(step: .up, point: end), "stroke: a completed stroke releases at the end point")
check(done.events.filter { $0.step == .up }.count == 1, "stroke: a completed stroke releases once")

let cancelled = runStroke(cancelAfterDrags: 4)
check(!cancelled.result.ok && cancelled.result.detail == "cancelled_mid_stroke", "stroke: halt mid-stroke reports cancelled_mid_stroke")
check(cancelled.events.suffix(2) == [Recorded(step: .drag, point: start), Recorded(step: .up, point: start)],
      "stroke: halt mid-stroke returns to the start point and releases there")
check(!cancelled.events.contains { $0.step == .up && $0.point != start }, "stroke: halt never releases at an unchecked point")

let failed = runStroke(failDragAt: 3)
check(!failed.result.ok && failed.result.detail == "cgevent_create_failed", "stroke: a failed event reports cgevent_create_failed")
check(failed.events.last == Recorded(step: .up, point: start), "stroke: a failed event releases at the start point")
check(failed.events.filter { $0.step == .up }.count == 1, "stroke: a failed stroke releases once")

let early = runStroke(cancelAfterDrags: 0)
check(early.result.detail == "cancelled_before_gesture" && early.events.isEmpty, "stroke: cancel before the press posts nothing")

// MARK: physical-click approval

let tag = Int64(0x4A32_5632)
let hid = Int64(CGEventSourceStateID.hidSystemState.rawValue)
let session = Int64(CGEventSourceStateID.combinedSessionState.rawValue)
let priv = Int64(CGEventSourceStateID.privateState.rawValue)
check(Jarvis2PhysicalClick.isPhysicalApproval(eventType: .leftMouseUp, userData: 0, sourceStateID: hid, agentTag: tag), "click: a real HID left click approves")
check(Jarvis2PhysicalClick.isPhysicalApproval(eventType: .leftMouseDown, userData: 0, sourceStateID: hid, agentTag: tag), "click: a real HID left mouse down approves")
check(!Jarvis2PhysicalClick.isPhysicalApproval(eventType: .leftMouseUp, userData: tag, sourceStateID: hid, agentTag: tag), "click: an agent-tagged click is ignored")
check(!Jarvis2PhysicalClick.isPhysicalApproval(eventType: .leftMouseUp, userData: 0, sourceStateID: session, agentTag: tag), "click: a combined-session synthetic click is ignored")
check(!Jarvis2PhysicalClick.isPhysicalApproval(eventType: .leftMouseUp, userData: 0, sourceStateID: priv, agentTag: tag), "click: a private-state synthetic click is ignored")
check(!Jarvis2PhysicalClick.isPhysicalApproval(eventType: .keyDown, userData: 0, sourceStateID: hid, agentTag: tag), "click: a key press is ignored")
check(!Jarvis2PhysicalClick.isPhysicalApproval(eventType: .rightMouseUp, userData: 0, sourceStateID: hid, agentTag: tag), "click: a right click is ignored")
check(!Jarvis2PhysicalClick.isPhysicalApproval(eventType: nil, userData: 0, sourceStateID: hid, agentTag: tag), "click: no current event (accessibility press) is ignored")

// MARK: address policy

func v4(_ s: String) -> [UInt8] { s.split(separator: ".").map { UInt8($0)! } }
func v6(_ s: String) -> [UInt8] {
    var addr = in6_addr()
    precondition(inet_pton(AF_INET6, s, &addr) == 1)
    return withUnsafeBytes(of: &addr) { Array($0) }
}
for blocked in ["127.0.0.1", "127.255.0.9", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.1.1", "169.254.169.254", "0.0.0.0", "224.0.0.1", "239.1.1.1", "255.255.255.255"] {
    check(Jarvis2AddressPolicy.isBlockedAddress(v4(blocked)), "address: \(blocked) refused")
}
for open in ["8.8.8.8", "1.1.1.1", "172.15.0.1", "172.32.0.1", "192.169.0.1", "93.184.216.34"] {
    check(!Jarvis2AddressPolicy.isBlockedAddress(v4(open)), "address: \(open) allowed")
}
for blocked in ["::", "::1", "fe80::1", "febf::1", "fc00::1", "fd12:3456::1", "ff02::1", "::ffff:127.0.0.1", "::ffff:192.168.0.1", "::127.0.0.1", "64:ff9b::7f00:1"] {
    check(Jarvis2AddressPolicy.isBlockedAddress(v6(blocked)), "address: \(blocked) refused")
}
for open in ["2606:4700:4700::1111", "2001:4860:4860::8888", "::ffff:8.8.8.8", "64:ff9b::808:808"] {
    check(!Jarvis2AddressPolicy.isBlockedAddress(v6(open)), "address: \(open) allowed")
}
check(Jarvis2AddressPolicy.isBlockedAddress([1, 2, 3]), "address: a malformed address is refused")
// Numeric hosts resolve without the network.
check(Jarvis2AddressPolicy.resolvedHostRefusal("127.0.0.1") == "local_address_blocked", "resolve: 127.0.0.1 refused")
check(Jarvis2AddressPolicy.resolvedHostRefusal("[::1]") == "local_address_blocked", "resolve: [::1] refused")
check(Jarvis2AddressPolicy.resolvedHostRefusal("192.168.0.10") == "local_address_blocked", "resolve: a private address refused")
check(Jarvis2AddressPolicy.resolvedHostRefusal("8.8.8.8") == nil, "resolve: a public address allowed")
check(Jarvis2AddressPolicy.resolvedHostRefusal("no-such-host.invalid") == "host_unresolved", "resolve: an unresolvable name refused")

// MARK: Finder aliases

let fm = FileManager.default
let root = URL(fileURLWithPath: NSTemporaryDirectory()).appendingPathComponent("jarvis2-pure-tests-\(getpid())").resolvingSymlinksInPath()
try? fm.removeItem(at: root)
try! fm.createDirectory(at: root.appendingPathComponent("dir"), withIntermediateDirectories: true)
defer { try? fm.removeItem(at: root) }
let target = root.appendingPathComponent("target.txt")
try! "secret".write(to: target, atomically: true, encoding: .utf8)
func makeAlias(to url: URL, at path: URL) {
    let data = try! url.bookmarkData(options: .suitableForBookmarkFile, includingResourceValuesForKeys: nil, relativeTo: nil)
    try! URL.writeBookmarkData(data, to: path)
}
makeAlias(to: target, at: root.appendingPathComponent("alias-file"))
makeAlias(to: root.appendingPathComponent("dir"), at: root.appendingPathComponent("alias-dir"))
try! fm.createSymbolicLink(atPath: root.appendingPathComponent("sym").path, withDestinationPath: target.path)
try! fm.createSymbolicLink(atPath: root.appendingPathComponent("symdir").path, withDestinationPath: root.path)

check(Jarvis2PathLinks.aliasRefusal(target.path) == nil, "alias: a plain file passes")
check(Jarvis2PathLinks.aliasRefusal(root.appendingPathComponent("alias-file").path) == "finder_alias_blocked", "alias: a Finder alias file is refused")
check(Jarvis2PathLinks.aliasRefusal(root.appendingPathComponent("alias-dir/inner.txt").path) == "finder_alias_blocked", "alias: a path under a Finder alias is refused")
check(Jarvis2PathLinks.aliasRefusal(root.appendingPathComponent("symdir/alias-file").path) == "finder_alias_blocked", "alias: an alias reached through a symlinked folder is refused")
check(Jarvis2PathLinks.aliasRefusal(root.appendingPathComponent("sym").path) == nil, "alias: a symbolic link is left to symlink resolution")
check(Jarvis2PathLinks.aliasRefusal(root.appendingPathComponent("missing.txt").path) == nil, "alias: a missing path is left to path_not_found")

if failures > 0 {
    print("jarvis2 pure checks: \(failures) FAILED")
    exit(1)
}
print("jarvis2 pure checks: PASS")
