// Headless checks for Jarvis 2 local speech: weights verification, probe states, endpointing,
// segment handling and the verification gate. No microphone, no speech permission, no window and
// no download: the backend is a scripted fake and the audio is synthetic. Built with
// -D JARVIS2_SPEECH_FIXTURE and without LIVE_LOCAL_SPEECH, so the sherpa-onnx engine itself is not
// exercised here (its own checks are `native/live-control/tests/check.sh localspeech`).
//
// Usage: jarvis2-speech-tests [--real-weights <folder>]
import AVFoundation
import Foundation

var failures = 0
func check(_ ok: Bool, _ name: String) {
    if ok { print("ok   \(name)") } else { failures += 1; print("FAIL \(name)") }
}

// MARK: weights

let fm = FileManager.default
let root = (NSTemporaryDirectory() as NSString).appendingPathComponent("jarvis2-speech-tests-\(getpid())")
try? fm.removeItem(atPath: root)
try! fm.createDirectory(atPath: root, withIntermediateDirectories: true)
defer { try? fm.removeItem(atPath: root) }

func makeFolder(_ name: String, files: [String: String]) -> String {
    let dir = (root as NSString).appendingPathComponent("\(name)/\(Jarvis2LocalSpeechWeights.folderName)")
    try! fm.createDirectory(atPath: dir, withIntermediateDirectories: true)
    for (file, body) in files { try! body.write(toFile: (dir as NSString).appendingPathComponent(file), atomically: true, encoding: .utf8) }
    return dir
}
func pin(_ file: String, _ body: String) -> (file: String, bytes: Int, sha256: String) {
    let path = (root as NSString).appendingPathComponent("pin-\(file)")
    try! body.write(toFile: path, atomically: true, encoding: .utf8)
    return (file, body.utf8.count, Jarvis2LocalSpeechWeights.sha256(of: path)!)
}
let pins = [pin("a.onnx", "alpha weights"), pin("b.txt", "tokens")]
let good = ["a.onnx": "alpha weights", "b.txt": "tokens"]

check(Jarvis2LocalSpeechWeights.verify(directory: makeFolder("good", files: good), pins: pins) == .verified, "weights: pinned files verify")
let corrupt = makeFolder("corrupt", files: ["a.onnx": "alphX weights", "b.txt": "tokens"])
try! "{\"files\":[],\"verifiedAt\":\"2026-12-26T07:06:56.955Z\"}".write(toFile: (corrupt as NSString).appendingPathComponent("verified.json"), atomically: true, encoding: .utf8)
check(Jarvis2LocalSpeechWeights.verify(directory: corrupt, pins: pins) == .wrongHash("a.onnx"), "weights: same-size corruption fails the hash even with a verified.json marker")
check(Jarvis2LocalSpeechWeights.verify(directory: makeFolder("resized", files: ["a.onnx": "alpha weights!", "b.txt": "tokens"]), pins: pins) == .wrongSize("a.onnx"), "weights: replaced file of another size fails")
check(Jarvis2LocalSpeechWeights.verify(directory: makeFolder("missing", files: ["a.onnx": "alpha weights"]), pins: pins) == .missing("b.txt"), "weights: missing file fails")
check(Jarvis2LocalSpeechWeights.verify(directory: "relative/\(Jarvis2LocalSpeechWeights.folderName)", pins: pins) == .refusedPath("relative"), "weights: relative path refused")
let misnamed = (root as NSString).appendingPathComponent("other-folder")
try! fm.createDirectory(atPath: misnamed, withIntermediateDirectories: true)
check(Jarvis2LocalSpeechWeights.verify(directory: misnamed, pins: pins) == .refusedPath("folder"), "weights: wrong folder name refused")
check(Jarvis2LocalSpeechWeights.verify(directory: makeFolder("good", files: good) + "/../\(Jarvis2LocalSpeechWeights.folderName)", pins: pins) == .refusedPath("folder"), "weights: unnormalized path refused")
let linkParent = (root as NSString).appendingPathComponent("linked")
try! fm.createDirectory(atPath: linkParent, withIntermediateDirectories: true)
let linkedFolder = (linkParent as NSString).appendingPathComponent(Jarvis2LocalSpeechWeights.folderName)
try! fm.createSymbolicLink(atPath: linkedFolder, withDestinationPath: makeFolder("good", files: good))
check(Jarvis2LocalSpeechWeights.verify(directory: linkedFolder, pins: pins) == .refusedPath("link"), "weights: symlinked folder refused")
let fileLink = makeFolder("filelink", files: ["b.txt": "tokens"])
try! fm.createSymbolicLink(atPath: (fileLink as NSString).appendingPathComponent("a.onnx"), withDestinationPath: (makeFolder("good", files: good) as NSString).appendingPathComponent("a.onnx"))
check(Jarvis2LocalSpeechWeights.verify(directory: fileLink, pins: pins) == .refusedPath("not_a_file:a.onnx"), "weights: symlinked file refused")
check(Jarvis2LocalSpeechWeights.sha256(of: (makeFolder("good", files: good) as NSString).appendingPathComponent("a.onnx"), shouldContinue: { false }) == nil, "weights: hashing stops when told to")

// A start reuses an earlier verification only while the weights are unchanged, not by path alone.
let realPinFile = Jarvis2LocalSpeechWeights.pinned[0].file
let replaced = makeFolder("replaced", files: [realPinFile: "first weights"])
let verifiedPrint = Jarvis2LocalSpeechAvailability.fingerprint(replaced)
check(Jarvis2LocalSpeechAvailability.stillVerified(verifiedPrint, directory: replaced), "weights: an unchanged folder stays verified")
check(!Jarvis2LocalSpeechAvailability.stillVerified(nil, directory: replaced), "weights: a folder never verified is not verified")
Thread.sleep(forTimeInterval: 0.01)
try! "other weights!".write(toFile: (replaced as NSString).appendingPathComponent(realPinFile), atomically: true, encoding: .utf8)
check(!Jarvis2LocalSpeechAvailability.stillVerified(verifiedPrint, directory: replaced), "weights: weights replaced in place need verifying again")

// MARK: probe states (fixture override stands in for a linked or unlinked build)

Jarvis2LocalSpeechAvailability.engineLinkedOverride = false
check(Jarvis2LocalSpeechAvailability.probe(directory: "/nowhere/\(Jarvis2LocalSpeechWeights.folderName)") == "engine_not_linked", "probe: unlinked build says engine_not_linked")
check(Jarvis2LocalSpeechAvailability.readiness(directory: makeFolder("good", files: good)) == "engine_not_linked", "readiness: unlinked build never verifies")
Jarvis2LocalSpeechAvailability.engineLinkedOverride = true
check(Jarvis2LocalSpeechAvailability.probe(directory: nil) == "not_installed", "probe: linked, no folder: not_installed")
check(Jarvis2LocalSpeechAvailability.probe(directory: "/nowhere/\(Jarvis2LocalSpeechWeights.folderName)") == "not_installed", "probe: linked, missing weights: not_installed")
check(Jarvis2LocalSpeechAvailability.probe(directory: makeFolder("good", files: good)) == "not_installed", "probe: linked, files without the real pinned sizes: not_installed")
check(Jarvis2LocalSpeechAvailability.readiness(directory: nil) == "weights_path_missing", "readiness: linked, no folder")
check(Jarvis2LocalSpeechAvailability.readiness(directory: "/nowhere/\(Jarvis2LocalSpeechWeights.folderName)") == "weights_missing:encoder.int8.onnx", "readiness: linked, missing weights")
check(Jarvis2LocalSpeechAvailability.readiness(directory: makeFolder("good", files: good)) == "weights_missing:encoder.int8.onnx", "readiness: linked, other files: first pinned file missing")
let tiny = Dictionary(uniqueKeysWithValues: Jarvis2LocalSpeechWeights.pinned.map { ($0.file, "x") })
check(Jarvis2LocalSpeechAvailability.readiness(directory: makeFolder("tiny", files: tiny)) == "weights_wrong_size:encoder.int8.onnx", "readiness: linked, pinned names with wrong sizes")
Jarvis2LocalSpeechAvailability.engineLinkedOverride = nil

// MARK: endpointer, synthetic 16 kHz audio

func tone(_ seconds: Double, amplitude: Float = 0.3) -> [Float] {
    (0..<Int(seconds * 16000)).map { amplitude * sin(Float($0) * 2 * .pi * 220 / 16000) }
}
func quiet(_ seconds: Double) -> [Float] { [Float](repeating: 0.0005, count: Int(seconds * 16000)) }
func feed(_ e: inout Jarvis2SpeechEndpointer, _ samples: [Float], chunk: Int = 1600) -> [Jarvis2SpeechEndpointer.Decision] {
    stride(from: 0, to: samples.count, by: chunk).map { e.add(Array(samples[$0..<min($0 + chunk, samples.count)])) }
}
var ep = Jarvis2SpeechEndpointer()
check(!feed(&ep, quiet(2)).contains(.endUtterance), "endpointer: silence alone never ends")
check(!feed(&ep, tone(0.6) + quiet(0.4)).contains(.endUtterance), "endpointer: a 0.4 s pause inside speech does not end")
check(feed(&ep, quiet(0.6)).contains(.endUtterance), "endpointer: 0.8 s of quiet after speech ends the utterance")
ep.reset()
check(!feed(&ep, tone(0.03) + quiet(1.5)).contains(.endUtterance), "endpointer: a 30 ms click is not speech")
ep.reset()
var long = feed(&ep, tone(29.9))
check(!long.contains(.tooLong) && !long.contains(.endUtterance), "endpointer: 29.9 s of speech still listens")
long = feed(&ep, tone(0.3))
check(long.contains(.tooLong), "endpointer: speech is cut at 30 s")
ep.reset()
check(!feed(&ep, [Float](repeating: 0, count: 31 * 16000)).contains(.tooLong), "endpointer: 31 s of digital silence is not too long")
ep.reset()
check(!feed(&ep, quiet(31)).contains(.endUtterance), "endpointer: 31 s of steady room noise never ends an utterance by quiet (at most a 30 s cut, whose empty final reports nothing)")

// MARK: session over a scripted fake backend

final class FakeSegment: SpeechSegment {
    let events: SpeechSegmentEvents
    var appended = 0, ended = false, cancelled = false
    init(events: SpeechSegmentEvents) { self.events = events }
    func append(_ buffer: AVAudioPCMBuffer) { appended += 1 }
    func endAudio() { ended = true }
    func cancel() { cancelled = true }
}
final class FakeBackend: SpeechBackend {
    let id = "fake"
    var ready = true
    var refuse = false
    var segments: [FakeSegment] = []
    func segment(on queue: DispatchQueue, preroll: [AVAudioPCMBuffer], events: SpeechSegmentEvents) -> SpeechSegment? {
        if refuse { return nil }
        let s = FakeSegment(events: events)
        segments.append(s)
        return s
    }
}
let q = DispatchQueue(label: "test.speech")
let format = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: 16000, channels: 1, interleaved: false)!
func buffer(_ samples: [Float]) -> AVAudioPCMBuffer {
    let b = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(samples.count))!
    b.frameLength = AVAudioFrameCount(samples.count)
    samples.withUnsafeBufferPointer { b.floatChannelData![0].update(from: $0.baseAddress!, count: samples.count) }
    return b
}
func speakInto(_ session: Jarvis2LocalListenSession, _ samples: [Float]) {
    for start in stride(from: 0, to: samples.count, by: 1600) {
        let part = Array(samples[start..<min(start + 1600, samples.count)])
        session.append(buffer(part), samples16k: part)
    }
}

q.sync {
    var log: [String] = []
    let backend = FakeBackend()
    let session = Jarvis2LocalListenSession(backend: backend, queue: q, output: .init(
        partial: { log.append("p:\($0)") }, final: { log.append("f:\($0)") }, failed: { log.append("x:\($0)") }))
    check(session.start(), "session: starts a segment")
    let first = backend.segments[0]
    first.events.result("open", false)
    first.events.result("open", false)
    first.events.result("  ", false)
    first.events.result("open saf", false)
    check(log == ["p:open", "p:open saf"], "session: duplicate and empty partials are dropped")
    speakInto(session, tone(0.7) + quiet(1.0))
    check(first.ended && first.appended > 0, "session: a pause ends the segment with endAudio")
    check(backend.segments.count == 2 && session.owedFinals == 1, "session: next segment opens at once; one final owed")
    first.events.result("open safa", false)
    check(log.count == 2, "session: a closed segment's late partial is dropped")
    backend.segments[1].events.result("and", false)
    first.events.result("open Safari", true)
    first.events.result("open Safari", true)
    check(log == ["p:open", "p:open saf", "p:and", "f:open Safari"], "session: the owed final arrives once, after the next segment's partial")
    check(session.owedFinals == 0, "session: nothing owed after the final")
    backend.segments[1].events.result("", true)
    check(log.last == "f:open Safari" && backend.segments.count == 3, "session: an empty final reports nothing and listening continues")
    speakInto(session, tone(30.2))
    check(backend.segments[2].ended, "session: 30 s of speech is cut into a final")
    session.cancel()
    check(backend.segments[3].cancelled, "session: cancel cancels the open segment")
    backend.segments[2].events.result("late", true)
    backend.segments[3].events.result("late", false)
    backend.segments[3].events.failed(true)
    check(log.last == "f:open Safari", "session: nothing is reported after cancel")
    check(!session.isRunning, "session: stopped after cancel")
}

q.sync {
    var log: [String] = []
    let backend = FakeBackend()
    let session = Jarvis2LocalListenSession(backend: backend, queue: q, output: .init(
        partial: { log.append("p:\($0)") }, final: { log.append("f:\($0)") }, failed: { log.append("x:\($0)") }))
    _ = session.start()
    backend.segments[0].events.failed(true)
    backend.segments[0].events.failed(true)
    check(log == ["x:true"], "session: backend failure is reported once and stops")
    let refusing = FakeBackend()
    refusing.refuse = true
    let s2 = Jarvis2LocalListenSession(backend: refusing, queue: q, output: .init(partial: { _ in }, final: { _ in }, failed: { _ in }))
    check(!s2.start(), "session: a backend that cannot start a segment fails start()")
}

// MARK: verification gate: off the voice queue, cancellable, never a fallback
// Deterministic: verifiers block on semaphores, and every wait is bounded.

let voice = DispatchQueue(label: "test.voice")
final class Events {
    private let lock = NSLock()
    private var items: [String] = []
    func add(_ item: String) { lock.lock(); items.append(item); lock.unlock() }
    var all: [String] { lock.lock(); defer { lock.unlock() }; return items }
}
func waited(_ sem: DispatchSemaphore, _ seconds: Double = 2) -> Bool { sem.wait(timeout: .now() + seconds) == .success }

do {
    // Cancel while pending.
    let events = Events()
    let started = DispatchSemaphore(value: 0), proceed = DispatchSemaphore(value: 0), returned = DispatchSemaphore(value: 0)
    let gate = Jarvis2LocalStartGate(callbackQueue: voice, verifier: { directory, shouldContinue in
        events.add("start:\(directory)")
        started.signal()
        _ = proceed.wait(timeout: .now() + 2)
        let result = shouldContinue() ? "ready" : "cancelled"
        events.add("return:\(directory):\(result)")
        returned.signal()
        return result
    })
    gate.begin(directory: "/a") { events.add("done:/a:\($0)") }
    check(waited(started), "gate: verifier started")
    let t0 = Date()
    voice.sync {}
    check(Date().timeIntervalSince(t0) < 0.05, "gate: the voice queue stays free while weights are verified")
    check(gate.pending, "gate: pending while verifying")
    let t1 = Date()
    gate.cancel()
    check(Date().timeIntervalSince(t1) < 0.01 && !gate.pending, "gate: cancel returns at once and clears pending")
    proceed.signal()
    check(waited(returned), "gate: verifier returned")
    voice.sync {}
    voice.sync {}
    check(events.all == ["start:/a", "return:/a:cancelled"], "gate: a cancelled verification sees the cancel and reports nothing (\(events.all))")
}

do {
    // A newer begin supersedes an older one; callbacks and order are checked.
    let events = Events()
    let started = DispatchSemaphore(value: 0), proceed = DispatchSemaphore(value: 0), finished = DispatchSemaphore(value: 0)
    let gate = Jarvis2LocalStartGate(callbackQueue: voice, verifier: { directory, shouldContinue in
        events.add("start:\(directory)")
        started.signal()
        _ = proceed.wait(timeout: .now() + 2)
        let result = shouldContinue() ? "ready" : "cancelled"
        events.add("return:\(directory):\(result)")
        return result
    })
    gate.begin(directory: "/old") { events.add("done:/old:\($0)"); finished.signal() }
    check(waited(started), "gate: old verifier started")
    gate.begin(directory: "/new") { events.add("done:/new:\($0)"); finished.signal() }
    proceed.signal()
    check(waited(started), "gate: new verifier started after the old one returned")
    proceed.signal()
    check(waited(finished), "gate: one callback arrived")
    voice.sync {}
    check(!waited(finished, 0.1), "gate: no second callback")
    check(events.all == ["start:/old", "return:/old:cancelled", "start:/new", "return:/new:ready", "done:/new:ready"],
          "gate: old is cancelled before new runs, and only new reports (\(events.all))")
}

do {
    // A failed check reports its reason and nothing else starts.
    let finished = DispatchSemaphore(value: 0)
    var outcome: Jarvis2LocalStartGate.Outcome?
    let gate = Jarvis2LocalStartGate(callbackQueue: voice, verifier: { _, _ in "weights_wrong_hash:encoder.int8.onnx" })
    gate.begin(directory: "/x") { outcome = $0; finished.signal() }
    check(waited(finished) && outcome == .failed("weights_wrong_hash:encoder.int8.onnx"), "gate: a failed check reports its reason")
}

// MARK: optional cold-start benchmark on real, already downloaded weights (read only)

let args = CommandLine.arguments
if let at = args.firstIndex(of: "--real-weights"), at + 1 < args.count {
    let dir = args[at + 1]
    // Production verifier: cancel during real hashing; it must stop within one 4 MB chunk.
    Jarvis2LocalSpeechAvailability.engineLinkedOverride = true
    let returned = DispatchSemaphore(value: 0)
    let hashing = DispatchSemaphore(value: 0)
    var stopAt = Date(), result = ""
    let gate = Jarvis2LocalStartGate(callbackQueue: voice, verifier: { directory, shouldContinue in
        hashing.signal()
        result = Jarvis2LocalSpeechAvailability.readiness(directory: directory, shouldContinue: shouldContinue)
        stopAt = Date()
        returned.signal()
        return result
    })
    gate.begin(directory: dir) { _ in check(false, "real gate: no callback after cancel") }
    _ = waited(hashing)
    Thread.sleep(forTimeInterval: 0.03)
    let cancelAt = Date()
    gate.cancel()
    check(waited(returned, 5), "real gate: verifier returned after cancel")
    voice.sync {}
    check(result == "cancelled", "real gate: interrupted verification says cancelled (\(result))")
    print(String(format: "bench cancel_to_stop_ms=%.1f", stopAt.timeIntervalSince(cancelAt) * 1000))
    check(stopAt.timeIntervalSince(cancelAt) < 0.1, "real gate: hashing stops within 100 ms of cancel")
    Jarvis2LocalSpeechAvailability.engineLinkedOverride = nil
    let t0 = Date()
    let verdict = Jarvis2LocalSpeechWeights.verify(directory: dir)
    let cold = Date().timeIntervalSince(t0)
    check(verdict == .verified, "real weights: \(verdict.reason)")
    let t1 = Date()
    _ = Jarvis2LocalSpeechAvailability.verdict(directory: dir)
    let first = Date().timeIntervalSince(t1)
    let t2 = Date()
    _ = Jarvis2LocalSpeechAvailability.verdict(directory: dir)
    let cached = Date().timeIntervalSince(t2)
    print(String(format: "bench verify_cold_ms=%.0f verify_first_cached_path_ms=%.0f verify_cached_ms=%.2f", cold * 1000, first * 1000, cached * 1000))
}

print(failures == 0 ? "all passed" : "\(failures) failed")
exit(failures == 0 ? 0 : 1)
