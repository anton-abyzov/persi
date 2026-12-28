// Headless checks for Jarvis2PureChecks.swift: where a cancelled or failed stroke releases the
// button, which clicks count as a physical approval, which resolved addresses open_url refuses,
// and Finder alias refusal for open_path. No event is posted, no window opens and no permission is
// asked; files live in a temp folder. Run with `bash native/jarvis2-control/check.sh pure`.
import CoreGraphics
import Foundation
import Security

var failures = 0
func check(_ ok: Bool, _ name: String) {
    if ok { print("ok   \(name)") } else { failures += 1; print("FAIL \(name)") }
}

// MARK: stroke release point

struct Recorded: Equatable {
    let step: Jarvis2StrokeRunner.Step
    let point: CGPoint
}

func runStroke(
    cancelAfterDrags: Int? = nil,
    failDragAt: Int? = nil,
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
/// The pointer only moves on .move and .drag; an abandoned stroke must post neither after the
/// last trace point it reached.
func movesAfter(_ events: [Recorded], _ point: CGPoint) -> Bool {
    guard let i = events.lastIndex(of: Recorded(step: .drag, point: point)) else { return true }
    return events[(i + 1)...].contains { $0.step == .drag || $0.step == .move }
}

let done = runStroke()
check(done.result.ok && done.result.detail == "dragged:10_steps", "stroke: a completed stroke succeeds")
check(done.events.last == Recorded(step: .up, point: end), "stroke: a completed stroke releases at the end point")
check(ups(done.events).count == 1, "stroke: a completed stroke releases once")
check(!done.events.contains { $0.step == .cancelKey }, "stroke: a completed stroke never presses Escape")

// Halt mid-stroke: Escape while the button is down, then release where it is, never moving.
let cancelled = runStroke(cancelAfterDrags: 4)
check(!cancelled.result.ok && cancelled.result.detail == "cancelled_mid_stroke", "stroke: halt mid-stroke reports cancelled_mid_stroke")
check(cancelled.events.suffix(2) == [Recorded(step: .cancelKey, point: mid), Recorded(step: .up, point: mid)],
      "stroke: halt presses Escape before releasing in place")
check(ups(cancelled.events).count == 1, "stroke: halt releases once")
check(!movesAfter(cancelled.events, mid), "stroke: halt never moves the pointer to the end or the start")
check(!cancelled.events.contains(Recorded(step: .up, point: end)), "stroke: halt never performs the drop at the end point")
check(!cancelled.events.contains(Recorded(step: .up, point: start)), "stroke: halt never releases back on the start point")

// A pointer takeover: Escape, then release at the user's pointer, which is never moved.
let takeover = runStroke(cancelAfterDrags: 4, takenOver: true)
check(takeover.events.suffix(2) == [Recorded(step: .cancelKey, point: CGPoint(x: 500, y: 500)), Recorded(step: .up, point: CGPoint(x: 500, y: 500))],
      "stroke: a takeover presses Escape and releases at the current pointer")
check(!movesAfter(takeover.events, mid), "stroke: a takeover never moves the pointer before the release")
check(ups(takeover.events).count == 1, "stroke: a takeover releases once")
let takeoverNoPointer = runStroke(cancelAfterDrags: 4, takenOver: true, pointer: nil)
check(takeoverNoPointer.events.last == Recorded(step: .up, point: mid) && ups(takeoverNoPointer.events).count == 1,
      "stroke: a takeover with no pointer reading releases at the last posted point")

let failed = runStroke(failDragAt: 3)
let failedAt = CGPoint(x: 30, y: 10)
check(!failed.result.ok && failed.result.detail == "cgevent_create_failed", "stroke: a failed event reports cgevent_create_failed")
check(failed.events.suffix(2) == [Recorded(step: .cancelKey, point: failedAt), Recorded(step: .up, point: failedAt)],
      "stroke: a failed event presses Escape and releases in place")
check(ups(failed.events).count == 1, "stroke: a failed stroke releases once")
check(!movesAfter(failed.events, failedAt), "stroke: a failed stroke never moves the pointer")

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

// MARK: hotkey key names agree with the TypeScript side

for name in ["pageup", "pagedown", "home", "end", "return", "tab", "space", "delete", "escape", "up", "down", "left", "right", "=", "-", "[", "]"]
    + (1...12).map({ "f\($0)" }) + (0...9).map({ "\($0)" }) + "abcdefghijklmnopqrstuvwxyz".map({ String($0) }) {
    check(Jarvis2KeyMap.virtualKeyCode(for: name) != nil, "keys: \(name) has a key code")
}
check(Jarvis2KeyMap.virtualKeyCode(for: "pageup") == 116 && Jarvis2KeyMap.virtualKeyCode(for: "pagedown") == 121, "keys: page keys map to 116 and 121")
check(Jarvis2KeyMap.virtualKeyCode(for: "f1") == 122 && Jarvis2KeyMap.virtualKeyCode(for: "f12") == 111, "keys: f1 and f12 map to 122 and 111")
check(Jarvis2KeyMap.virtualKeyCode(for: "f13") == nil && Jarvis2KeyMap.virtualKeyCode(for: "power") == nil, "keys: unknown names stay unknown")
check(Set(Jarvis2KeyMap.table.filter { $0.key != "enter" && $0.key != "backspace" && $0.key != "esc" }.values).count
    == Jarvis2KeyMap.table.count - 3, "keys: no two key names share a code except aliases")

// MARK: numeric limits never trap

check(Jarvis2InputLimits.scrollWheel(-120) == -120, "limits: ordinary scroll passes")
check(Jarvis2InputLimits.scrollWheel(10_000) == 10_000, "limits: the largest scroll passes")
for bad in [1e300, -1e300, Double.infinity, -Double.infinity, Double.nan, 10_000.5, 3_000_000_000] {
    check(Jarvis2InputLimits.scrollWheel(bad) == nil, "limits: scroll \(bad) refused")
}
check(Jarvis2InputLimits.validPoint(x: 100, y: -50), "limits: an ordinary point passes")
for (x, y) in [(1e300, 0.0), (0.0, Double.nan), (Double.infinity, 1.0), (16_385.0, 0.0)] {
    check(!Jarvis2InputLimits.validPoint(x: x, y: y), "limits: point (\(x), \(y)) refused")
}

// MARK: apps open only from allowed folders, links resolved

let fakeHome = root.appendingPathComponent("home")
let homeApps = fakeHome.appendingPathComponent("Applications")
let elsewhere = root.appendingPathComponent("elsewhere")
try! fm.createDirectory(at: homeApps.appendingPathComponent("Real.app"), withIntermediateDirectories: true)
try! fm.createDirectory(at: elsewhere.appendingPathComponent("Evil.app"), withIntermediateDirectories: true)
try! fm.createSymbolicLink(atPath: homeApps.appendingPathComponent("Link.app").path, withDestinationPath: elsewhere.appendingPathComponent("Evil.app").path)
try! fm.createSymbolicLink(atPath: homeApps.appendingPathComponent("Calc.app").path, withDestinationPath: "/System/Applications/Calculator.app")
check(Jarvis2AppLocation.allowedRealPath(homeApps.appendingPathComponent("Real.app").path, home: fakeHome.path) == Jarvis2AppLocation.realPath(homeApps.appendingPathComponent("Real.app").path), "apps: a bundle in ~/Applications passes")
check(Jarvis2AppLocation.allowedRealPath(homeApps.appendingPathComponent("Link.app").path, home: fakeHome.path) == nil, "apps: a link in ~/Applications to a bundle elsewhere is refused")
check(Jarvis2AppLocation.allowedRealPath(homeApps.appendingPathComponent("../../elsewhere/Evil.app").path, home: fakeHome.path) == nil, "apps: a path that climbs out is refused")
check(Jarvis2AppLocation.allowedRealPath(homeApps.appendingPathComponent("Missing.app").path, home: fakeHome.path) == nil, "apps: a missing bundle is refused")
if fm.fileExists(atPath: "/System/Applications/Calculator.app") {
    check(Jarvis2AppLocation.allowedRealPath(homeApps.appendingPathComponent("Calc.app").path, home: fakeHome.path) == "/System/Applications/Calculator.app", "apps: a link to a system app resolves to it")
}
if fm.fileExists(atPath: "/Applications/Safari.app") {
    check(Jarvis2AppLocation.allowedRealPath("/Applications/Safari.app", home: fakeHome.path) != nil, "apps: Safari through its cryptex link passes")
}

// MARK: static code signature (no UI, nothing launched)

check(Jarvis2CodeIdentity.requirementText(bundleId: "com.specweave.studio", teamId: "ABC1234567")
    == "identifier \"com.specweave.studio\" and anchor apple generic and certificate leaf[subject.OU] = \"ABC1234567\"", "signature: team requirement text")
check(Jarvis2CodeIdentity.requirementText(bundleId: "com.specweave.studio", teamId: nil)
    == "identifier \"com.specweave.studio\" and anchor apple generic", "signature: no team still needs an Apple-issued certificate")
check(!Jarvis2CodeIdentity.requirementText(bundleId: "com.specweave.studio", teamId: "X\" or true or \"").contains("or true"), "signature: a malformed team id is never spliced in")
check(!Jarvis2CodeIdentity.satisfies(path: homeApps.appendingPathComponent("Real.app").path, requirement: "identifier \"com.specweave.studio\" and anchor apple generic"), "signature: an unsigned bundle is refused")
if fm.fileExists(atPath: "/System/Applications/Calculator.app") {
    check(Jarvis2CodeIdentity.satisfies(path: "/System/Applications/Calculator.app", requirement: "identifier \"com.apple.calculator\" and anchor apple"), "signature: a signed system app meets its requirement")
    check(!Jarvis2CodeIdentity.satisfies(path: "/System/Applications/Calculator.app", requirement: Jarvis2CodeIdentity.requirementText(bundleId: "com.specweave.studio", teamId: "ABC1234567")), "signature: another app's signature does not pass as Persi")
}

// MARK: speech_done after a stop

final class FakeUtterance {}
do {
    var tracker = Jarvis2UtteranceTracker()
    let first = FakeUtterance()
    tracker.started(first)
    check(tracker.stopped(), "speech: stopping a current utterance owes an interrupted speech_done")
    check(!tracker.ended(first), "speech: the synthesizer's later didCancel adds no second event")
    check(!tracker.stopped(), "speech: a second stop owes nothing")

    let second = FakeUtterance()
    tracker.started(second)
    check(tracker.ended(second), "speech: a finished utterance owes its speech_done")
    check(!tracker.stopped(), "speech: a stop after it finished owes nothing")

    let old = FakeUtterance(), new = FakeUtterance()
    tracker.started(old)
    tracker.started(new)
    check(!tracker.ended(old), "speech: a replaced utterance's cancel is ignored")
    check(tracker.ended(new), "speech: the replacing utterance still reports")
}

if failures > 0 {
    print("jarvis2 pure checks: \(failures) FAILED")
    exit(1)
}
print("jarvis2 pure checks: PASS")
