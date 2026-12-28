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

/// Owners: a closure from point to bundle id. `exitOwners` replaces it once the stroke is cancelled
/// or failed, to model the screen under the stroke changing.
func runStroke(
    cancelAfterDrags: Int? = nil,
    failDragAt: Int? = nil,
    owners: @escaping (CGPoint) -> String? = { _ in "com.example.app" },
    exitOwners: ((CGPoint) -> String?)? = nil,
    takenOver: Bool = false,
    pointer: CGPoint? = CGPoint(x: 500, y: 500)
) -> (result: (ok: Bool, detail: String), events: [Recorded]) {
    let start = CGPoint(x: 10, y: 10)
    let trace = (1...10).map { CGPoint(x: 10 + Double($0) * 10, y: 10) }
    var events: [Recorded] = []
    var drags = 0
    var exiting = false
    let result = Jarvis2StrokeRunner.run(
        start: start,
        trace: trace,
        kind: "dragged",
        stepMicros: 0,
        post: { step, point in
            if step == .drag && !exiting {
                drags += 1
                if let failDragAt, drags == failDragAt { exiting = true; return false }
            }
            events.append(Recorded(step: step, point: point))
            return true
        },
        isCancelled: {
            let cancelled = cancelAfterDrags.map { drags >= $0 } ?? false
            if cancelled { exiting = true }
            return cancelled
        },
        pause: { _ in },
        ownerAt: { point in exiting ? (exitOwners ?? owners)(point) : owners(point) },
        pointerTakenOver: { takenOver },
        currentPointer: { pointer }
    )
    return (result, events)
}

let start = CGPoint(x: 10, y: 10)
let end = CGPoint(x: 110, y: 10)
let mid = CGPoint(x: 50, y: 10) // the last drag point posted before a cancel after 4 drags
func ups(_ events: [Recorded]) -> [Recorded] { events.filter { $0.step == .up } }
func afterDown(_ events: [Recorded]) -> Bool { events.contains { $0.step == .down } }

let done = runStroke()
check(done.result.ok && done.result.detail == "dragged:10_steps", "stroke: a completed stroke succeeds")
check(done.events.last == Recorded(step: .up, point: end), "stroke: a completed stroke releases at the end point")
check(ups(done.events).count == 1, "stroke: a completed stroke releases once")

// Halt inside the one checked app: released where it is, with no drag back to the start.
let cancelled = runStroke(cancelAfterDrags: 4)
check(!cancelled.result.ok && cancelled.result.detail == "cancelled_mid_stroke", "stroke: halt mid-stroke reports cancelled_mid_stroke")
check(cancelled.events.last == Recorded(step: .up, point: mid) && ups(cancelled.events).count == 1,
      "stroke: halt inside the checked app releases in place, once")
check(!cancelled.events.contains(Recorded(step: .drag, point: start)), "stroke: halt inside the checked app never drags back to the start")

// Halt over another app: moved straight to the checked end and released there.
let overOther = runStroke(cancelAfterDrags: 4, owners: { $0.x > 30 && $0.x < 100 ? "com.example.other" : "com.example.app" })
check(overOther.events.suffix(2) == [Recorded(step: .drag, point: end), Recorded(step: .up, point: end)],
      "stroke: halt over an unchecked app moves to the checked end and releases there")

// The end changed owner after the press: back to the start.
let endChanged = runStroke(cancelAfterDrags: 4, exitOwners: { $0 == end ? "com.example.popup" : ($0 == start ? "com.example.app" : "com.example.other") })
check(endChanged.events.suffix(2) == [Recorded(step: .drag, point: start), Recorded(step: .up, point: start)],
      "stroke: halt with the end no longer checked returns to the start and releases there")

// A drag between two apps: in place is never chosen, because the start and end owners differ.
let crossApp = runStroke(cancelAfterDrags: 4, owners: { $0 == end ? "com.example.mail" : "com.example.finder" })
check(crossApp.events.suffix(2) == [Recorded(step: .drag, point: end), Recorded(step: .up, point: end)],
      "stroke: halt in a cross-app drag releases on the checked end, not in place")

// Unknown owners everywhere: the start, which the gate checked.
let unknown = runStroke(cancelAfterDrags: 4, owners: { _ in nil })
check(unknown.events.suffix(2) == [Recorded(step: .drag, point: start), Recorded(step: .up, point: start)],
      "stroke: halt with unknown owners returns to the start")

for (name, run) in [("cancelled", cancelled), ("over other", overOther), ("end changed", endChanged), ("cross app", crossApp), ("unknown", unknown)] {
    let up = ups(run.events)
    let allowed: Bool = up.count == 1 && {
        guard let point = up.first?.point else { return false }
        if point == start || point == end { return true }
        return point == mid && run.events.last == Recorded(step: .up, point: mid)
    }()
    check(allowed, "stroke: \(name) releases once on a checked point")
}

// A pointer takeover: released at the user's pointer, which is never moved.
let takeover = runStroke(cancelAfterDrags: 4, takenOver: true)
check(takeover.events.last == Recorded(step: .up, point: CGPoint(x: 500, y: 500)), "stroke: a takeover releases at the current pointer")
check(takeover.events.suffix(2).first == Recorded(step: .drag, point: mid), "stroke: a takeover never moves the pointer before the release")
check(ups(takeover.events).count == 1, "stroke: a takeover releases once")
let takeoverNoPointer = runStroke(cancelAfterDrags: 4, takenOver: true, pointer: nil)
check(takeoverNoPointer.events.last == Recorded(step: .up, point: mid) && ups(takeoverNoPointer.events).count == 1,
      "stroke: a takeover with no pointer reading releases at the last posted point")

let failed = runStroke(failDragAt: 3)
check(!failed.result.ok && failed.result.detail == "cgevent_create_failed", "stroke: a failed event reports cgevent_create_failed")
check(failed.events.last == Recorded(step: .up, point: CGPoint(x: 30, y: 10)), "stroke: a failed event inside the checked app releases in place")
check(ups(failed.events).count == 1, "stroke: a failed stroke releases once")
let failedOverOther = runStroke(failDragAt: 3, owners: { $0.x > 20 && $0.x < 100 ? "com.example.other" : "com.example.app" })
check(failedOverOther.events.suffix(2) == [Recorded(step: .drag, point: end), Recorded(step: .up, point: end)],
      "stroke: a failed event over another app releases at the checked end")

let early = runStroke(cancelAfterDrags: 0)
check(early.result.detail == "cancelled_before_gesture" && early.events.isEmpty && !afterDown(early.events), "stroke: cancel before the press posts nothing")

// MARK: physical-click approval

let tag = Int64(0x4A32_5632)
let hid = Int64(CGEventSourceStateID.hidSystemState.rawValue)
let session = Int64(CGEventSourceStateID.combinedSessionState.rawValue)
let priv = Int64(CGEventSourceStateID.privateState.rawValue)
let me = Int64(getpid())
func approves(_ type: CGEventType?, data: Int64 = 0, state: Int64 = hid, pid: Int64 = 0) -> Bool {
    Jarvis2PhysicalClick.isPhysicalApproval(eventType: type, userData: data, sourceStateID: state, sourcePID: pid, ownPID: me, agentTag: tag)
}
check(approves(.leftMouseUp), "click: a real HID left click approves")
check(approves(.leftMouseDown), "click: a real HID left mouse down approves")
check(approves(.leftMouseUp, state: session, pid: 0), "click: a hardware click reported in the session state with pid 0 approves")
check(approves(.leftMouseUp, state: priv, pid: 0), "click: a click from no process approves whatever its state")
check(approves(.leftMouseUp, state: hid, pid: 4242), "click: a HID click attributed to another process still approves")
check(!approves(.leftMouseUp, data: tag), "click: an agent-tagged click is ignored")
check(!approves(.leftMouseUp, data: tag, state: session, pid: 0), "click: an agent-tagged pid-0 click is ignored")
check(!approves(.leftMouseUp, state: session, pid: 4242), "click: a combined-session synthetic click from a process is ignored")
check(!approves(.leftMouseUp, state: priv, pid: 4242), "click: a private-state synthetic click from a process is ignored")
check(!approves(.leftMouseUp, state: hid, pid: me), "click: a click this helper posted is ignored even from the HID state")
check(!approves(.keyDown), "click: a key press is ignored")
check(!approves(.rightMouseUp), "click: a right click is ignored")
check(!approves(nil), "click: no current event (accessibility press) is ignored")

// MARK: address policy

func v4(_ s: String) -> [UInt8] { s.split(separator: ".").map { UInt8($0)! } }
func v6(_ s: String) -> [UInt8] {
    var addr = in6_addr()
    precondition(inet_pton(AF_INET6, s, &addr) == 1)
    return withUnsafeBytes(of: &addr) { Array($0) }
}
let alwaysV4 = ["127.0.0.1", "127.255.0.9", "169.254.169.254", "0.0.0.0", "224.0.0.1", "239.1.1.1", "240.0.0.1", "255.255.255.255"]
let localV4 = ["10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.1.1", "100.64.0.1", "100.127.255.254", "198.18.0.1", "198.19.255.255", "192.0.0.8"]
for blocked in alwaysV4 + localV4 {
    check(Jarvis2AddressPolicy.isBlockedAddress(v4(blocked)), "address: \(blocked) refused")
}
for blocked in alwaysV4 {
    check(Jarvis2AddressPolicy.isBlockedAddress(v4(blocked), approvedLocal: true), "address: \(blocked) refused even when approved")
}
for local in localV4 {
    check(!Jarvis2AddressPolicy.isBlockedAddress(v4(local), approvedLocal: true), "address: \(local) opens after a physical-click approval")
}
for open in ["8.8.8.8", "1.1.1.1", "172.15.0.1", "172.32.0.1", "192.169.0.1", "93.184.216.34", "100.63.255.255", "100.128.0.1", "198.17.0.1", "198.20.0.1", "192.0.1.1", "192.0.2.1"] {
    check(!Jarvis2AddressPolicy.isBlockedAddress(v4(open)), "address: \(open) allowed")
}
let alwaysV6 = ["::", "::1", "fe80::1", "febf::1", "ff02::1", "::ffff:127.0.0.1", "::127.0.0.1", "64:ff9b::7f00:1",
                "::ffff:169.254.169.254", "2002:7f00:1::1", "2002:a9fe:a9fe::", "64:ff9b::a9fe:a9fe"]
let localV6 = ["fc00::1", "fd12:3456::1", "fec0::1", "::ffff:192.168.0.1", "::ffff:100.64.0.1", "2002:c0a8:101::1", "2002:a00:1::",
               "64:ff9b::a00:1", "64:ff9b::c612:1"]
for blocked in alwaysV6 + localV6 {
    check(Jarvis2AddressPolicy.isBlockedAddress(v6(blocked)), "address: \(blocked) refused")
}
for blocked in alwaysV6 {
    check(Jarvis2AddressPolicy.isBlockedAddress(v6(blocked), approvedLocal: true), "address: \(blocked) refused even when approved")
}
for local in localV6 {
    check(!Jarvis2AddressPolicy.isBlockedAddress(v6(local), approvedLocal: true), "address: \(local) opens after a physical-click approval")
}
for open in ["2606:4700:4700::1111", "2001:4860:4860::8888", "::ffff:8.8.8.8", "64:ff9b::808:808", "2002:808:808::1"] {
    check(!Jarvis2AddressPolicy.isBlockedAddress(v6(open)), "address: \(open) allowed")
}
check(Jarvis2AddressPolicy.isBlockedAddress([1, 2, 3]), "address: a malformed address is refused")
// Numeric hosts resolve without the network.
check(Jarvis2AddressPolicy.resolvedHostRefusal("127.0.0.1") == "local_address_blocked", "resolve: 127.0.0.1 refused")
check(Jarvis2AddressPolicy.resolvedHostRefusal("[::1]") == "local_address_blocked", "resolve: [::1] refused")
check(Jarvis2AddressPolicy.resolvedHostRefusal("192.168.0.10") == "local_address_blocked", "resolve: a private address refused")
check(Jarvis2AddressPolicy.resolvedHostRefusal("8.8.8.8") == nil, "resolve: a public address allowed")
check(Jarvis2AddressPolicy.resolvedHostRefusal("no-such-host.invalid") == "host_unresolved", "resolve: an unresolvable name refused")
check(Jarvis2AddressPolicy.resolvedHostRefusal("192.168.0.10", approvedLocal: true) == nil, "resolve: an approved private address opens")
check(Jarvis2AddressPolicy.resolvedHostRefusal("127.0.0.1", approvedLocal: true) == "local_address_blocked", "resolve: loopback refused even when approved")

// MARK: open_url off the request loop

final class OpenProbe {
    let lock = NSLock()
    var cancelled = false
    var opened: [URL] = []
    var lookups = 0
    func setCancelled() { lock.lock(); cancelled = true; lock.unlock() }
    func isCancelled() -> Bool { lock.lock(); defer { lock.unlock() }; return cancelled }
    func open(_ url: URL) -> Bool { lock.lock(); opened.append(url); lock.unlock(); return true }
    func countLookup() { lock.lock(); lookups += 1; lock.unlock() }
    var openCount: Int { lock.lock(); defer { lock.unlock() }; return opened.count }
}

func startOpen(
    _ raw: String,
    approvedLocal: Bool = false,
    probe: OpenProbe,
    timeout: TimeInterval = 2,
    resolve: @escaping (String, Bool) -> String?
) -> (finished: DispatchSemaphore, result: () -> (ok: Bool, detail: String)?) {
    let finished = DispatchSemaphore(value: 0)
    let lock = NSLock()
    var result: (ok: Bool, detail: String)?
    Jarvis2OpenURLFlow.start(
        raw: raw,
        approvedLocal: approvedLocal,
        on: DispatchQueue(label: "pure.open-url"),
        timeout: timeout,
        isCancelled: { probe.isCancelled() },
        refusal: { _ in nil },
        resolve: { host, local in probe.countLookup(); return resolve(host, local) },
        open: { probe.open($0) }
    ) { res in
        lock.lock(); result = res; lock.unlock()
        finished.signal()
    }
    return (finished, { lock.lock(); defer { lock.unlock() }; return result })
}

do {
    // A lookup held until the test releases it: the loop stays free, and a halt read during the
    // lookup means nothing opens.
    let probe = OpenProbe()
    let release = DispatchSemaphore(value: 0)
    let lookupStarted = DispatchSemaphore(value: 0)
    let began = Date()
    let pending = startOpen("https://slow.example/", probe: probe) { _, _ in lookupStarted.signal(); release.wait(); return nil }
    let returnedAfter = Date().timeIntervalSince(began)
    check(returnedAfter < 0.1, "open_url: start returns at once while the lookup is pending")
    check(lookupStarted.wait(timeout: .now() + 2) == .success, "open_url: the lookup is running")
    // The loop reads the next request (halt) while the lookup is still blocked.
    probe.setCancelled()
    check(Date().timeIntervalSince(began) < 0.5 && pending.result() == nil, "open_url: halt is handled while the lookup still runs")
    release.signal()
    check(pending.finished.wait(timeout: .now() + 3) == .success, "open_url: the open finishes after the lookup")
    check(pending.result()?.ok == false && pending.result()?.detail == "cancelled_before_open", "open_url: a halt during the lookup reports cancelled_before_open")
    check(probe.openCount == 0 && probe.lookups == 1, "open_url: a halt during the lookup opens nothing")
}

do {
    // A lookup that never answers in time is refused after the hard timeout.
    let probe = OpenProbe()
    let began = Date()
    let pending = startOpen("https://offline.example/", probe: probe, timeout: 0.2) { _, _ in Thread.sleep(forTimeInterval: 3); return nil }
    check(pending.finished.wait(timeout: .now() + 2) == .success, "open_url: a slow lookup finishes by the timeout")
    check(Date().timeIntervalSince(began) < 1.5, "open_url: the timeout is hard")
    check(pending.result()?.detail == "host_unresolved" && probe.openCount == 0, "open_url: a timed-out lookup is refused as host_unresolved")
}

do {
    let probe = OpenProbe()
    let pending = startOpen("https://public.example/", probe: probe) { _, _ in nil }
    _ = pending.finished.wait(timeout: .now() + 3)
    check(pending.result()?.ok == true && probe.openCount == 1, "open_url: a public address opens once")
}

do {
    let probe = OpenProbe()
    var sawApproved: Bool?
    let pending = startOpen("http://192.168.1.5/", approvedLocal: true, probe: probe) { _, local in sawApproved = local; return nil }
    _ = pending.finished.wait(timeout: .now() + 3)
    check(sawApproved == true && pending.result()?.ok == true, "open_url: approvedLocal reaches the address policy")
}

do {
    let probe = OpenProbe()
    probe.setCancelled()
    let pending = startOpen("https://public.example/", probe: probe) { _, _ in nil }
    _ = pending.finished.wait(timeout: .now() + 3)
    check(pending.result()?.detail == "cancelled_before_open" && probe.lookups == 0 && probe.openCount == 0,
          "open_url: an open cancelled before it runs does not look up or open")
}

do {
    // The real policy through the flow: a numeric private host needs approvedLocal.
    let probe = OpenProbe()
    let refused = startOpen("http://192.168.1.5/", probe: probe) { Jarvis2AddressPolicy.resolvedHostRefusal($0, approvedLocal: $1) }
    _ = refused.finished.wait(timeout: .now() + 3)
    check(refused.result()?.detail == "local_address_blocked" && probe.openCount == 0, "open_url: a private host without approval is refused")
}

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
