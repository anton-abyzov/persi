// Local Parakeet speech for Jarvis 2: the engine in native/live-control/LiveLocalSpeech.swift
// (sherpa-onnx, only with -D LIVE_LOCAL_SPEECH), fed from this helper's microphone tap. Audio
// stays in this process; only text is reported. Nothing is downloaded here: the weights are the
// ones Persi's server already fetched and verified, and they are hashed again before use.
import AVFoundation
import CryptoKit
import Foundation

/// The four Parakeet files with their pinned bytes and SHA-256. These repeat
/// `PARAKEET_V3_ASSETS` in apps/server/src/speechModel/speechModelDownload.ts; a desktop test
/// keeps the two lists equal.
enum Jarvis2LocalSpeechWeights {
    static let folderName = "parakeet-tdt-0.6b-v3-int8"
    static let pinned: [(file: String, bytes: Int, sha256: String)] = [
        ("encoder.int8.onnx", 653_312_901, "269c3819b33395c9a85b68afa6378d76cb52ccb2f38cb9e657285c23e0a1ebe8"),
        ("decoder.int8.onnx", 11_845_274, "0222a86147299d4dee90edf95b6d13827edb42ad8b7c9cf0b2582f030937c0b5"),
        ("joiner.int8.onnx", 6_355_277, "cbd02f3696e9944970111fb439d9c3fd365a80374565f13f2b9c7007d253fc98"),
        ("tokens.txt", 93_939, "d58544679ea4bc6ac563d1f545eb7d474bd6cfa467f0a6e2c1dc1c7d37e3c35d"),
    ]

    enum Verdict: Equatable {
        case verified
        case missing(String)
        case wrongSize(String)
        case wrongHash(String)
        case refusedPath(String)

        var reason: String {
            switch self {
            case .verified: return "verified"
            case .missing(let file): return "weights_missing:\(file)"
            case .wrongSize(let file): return "weights_wrong_size:\(file)"
            case .wrongHash(let file): return "weights_wrong_hash:\(file)"
            case .refusedPath(let why): return "weights_path_refused:\(why)"
            }
        }
    }

    /// Streams a file through SHA-256 without reading it into memory.
    static func sha256(of path: String) -> String? { sha256(of: path, shouldContinue: { true }) }

    /// Nil when the file cannot be read or `shouldContinue` turns false between 4 MB chunks.
    static func sha256(of path: String, shouldContinue: () -> Bool) -> String? {
        guard let handle = FileHandle(forReadingAtPath: path) else { return nil }
        defer { try? handle.close() }
        var hasher = SHA256()
        while true {
            guard shouldContinue() else { return nil }
            let chunk: Data
            do { chunk = try handle.read(upToCount: 4 << 20) ?? Data() } catch { return nil }
            if chunk.isEmpty { break }
            hasher.update(data: chunk)
        }
        return hasher.finalize().map { String(format: "%02x", $0) }.joined()
    }

    /// The folder must be absolute, end in the model folder name, and contain no link; every file
    /// must be a regular file (not a link) of its pinned size whose bytes hash to its pinned SHA-256.
    /// The `verified.json` the server writes is not trusted on its own: it does not bind to the
    /// bytes that are on disk now. `pins` is replaceable only for tests.
    static func verify(
        directory: String,
        pins: [(file: String, bytes: Int, sha256: String)] = pinned,
        hash: (String) -> String? = sha256(of:)
    ) -> Verdict {
        guard directory.hasPrefix("/") else { return .refusedPath("relative") }
        let standardized = (directory as NSString).standardizingPath
        guard standardized == directory, (directory as NSString).lastPathComponent == folderName else {
            return .refusedPath("folder")
        }
        guard URL(fileURLWithPath: directory).resolvingSymlinksInPath().path == directory else {
            return .refusedPath("link")
        }
        let fm = FileManager.default
        for pin in pins {
            let path = (directory as NSString).appendingPathComponent(pin.file)
            guard let attributes = try? fm.attributesOfItem(atPath: path) else { return .missing(pin.file) }
            guard (attributes[.type] as? FileAttributeType) == .typeRegular else { return .refusedPath("not_a_file:\(pin.file)") }
            guard (attributes[.size] as? NSNumber)?.intValue == pin.bytes else { return .wrongSize(pin.file) }
        }
        for pin in pins {
            let path = (directory as NSString).appendingPathComponent(pin.file)
            guard hash(path) == pin.sha256 else { return .wrongHash(pin.file) }
        }
        return .verified
    }
}

/// When an utterance has ended, from the sound alone: speech was heard, then `quietSeconds` of
/// quiet (LocalSpeechLevels, the same measure the engine uses for its own pauses). A sound shorter
/// than `minVoiceSeconds` is not speech, and an utterance never runs past `maxSeconds`. Pure.
struct Jarvis2SpeechEndpointer {
    let quietSeconds: Double
    let minVoiceSeconds: Double
    let maxSeconds: Double
    private(set) var levels = LocalSpeechLevels()
    private(set) var samples = 0
    private var firstVoice: Int?

    init(quietSeconds: Double = 0.8, minVoiceSeconds: Double = 0.12, maxSeconds: Double = 30) {
        self.quietSeconds = quietSeconds
        self.minVoiceSeconds = minVoiceSeconds
        self.maxSeconds = maxSeconds
    }

    enum Decision: Equatable { case listening, endUtterance, tooLong }

    /// 16 kHz mono samples.
    mutating func add(_ fresh: [Float]) -> Decision {
        levels.add(fresh)
        samples += fresh.count
        if firstVoice == nil, levels.voiceEnd > 0 { firstVoice = max(0, levels.voiceEnd - LocalSpeechLevels.frame) }
        if Double(samples) >= maxSeconds * 16000 { return firstVoice == nil ? .listening : .tooLong }
        guard let first = firstVoice else { return .listening }
        let voiced = Double(max(levels.voiceEnd, levels.loudEnd) - first) / 16000
        guard voiced >= minVoiceSeconds else { return .listening }
        return levels.tailQuiet(quietSeconds) ? .endUtterance : .listening
    }

    mutating func reset() { self = Jarvis2SpeechEndpointer(quietSeconds: quietSeconds, minVoiceSeconds: minVoiceSeconds, maxSeconds: maxSeconds) }
}

/// One listening session over any SpeechBackend, confined to `queue`. Each utterance is one
/// segment; at its end the segment is told `endAudio()` and a new one starts at once, so words after
/// a pause are not lost. Only the current segment's partials are reported, each new text once; a
/// closed segment may still report its final, once; anything from a cancelled or older segment,
/// or after `cancel()`, is dropped.
final class Jarvis2LocalListenSession {
    struct Output {
        let partial: (String) -> Void
        let final: (String) -> Void
        /// True: the backend itself is down; the session has stopped.
        let failed: (Bool) -> Void
    }

    private let backend: SpeechBackend
    private let queue: DispatchQueue
    private let output: Output
    private var endpointer: Jarvis2SpeechEndpointer
    private var generation: UInt64 = 0
    private var current: (id: UInt64, segment: SpeechSegment)?
    /// Segments told `endAudio()` whose final is still owed.
    private var closing: [UInt64: SpeechSegment] = [:]
    private var lastPartial = ""
    private var stopped = false
    private var converter: AVAudioConverter?

    init(backend: SpeechBackend, queue: DispatchQueue, output: Output, endpointer: Jarvis2SpeechEndpointer = Jarvis2SpeechEndpointer()) {
        self.backend = backend
        self.queue = queue
        self.output = output
        self.endpointer = endpointer
    }

    var isRunning: Bool { !stopped && current != nil }
    var owedFinals: Int { closing.count }

    /// False when the backend cannot start a segment.
    func start() -> Bool {
        stopped = false
        return openSegment()
    }

    private func openSegment() -> Bool {
        generation &+= 1
        let id = generation
        lastPartial = ""
        endpointer.reset()
        let events = SpeechSegmentEvents(
            result: { [weak self] text, isFinal in self?.handle(id: id, text: text, isFinal: isFinal) },
            failed: { [weak self] unavailable in self?.handleFailure(id: id, unavailable: unavailable) }
        )
        guard let segment = backend.segment(on: queue, preroll: [], events: events) else {
            current = nil
            return false
        }
        current = (id, segment)
        return true
    }

    /// A tap buffer at the device's rate; `samples16k` is the same audio as 16 kHz mono, for the
    /// endpointer. `append(_:)` converts it itself.
    func append(_ buffer: AVAudioPCMBuffer, samples16k: [Float]) {
        guard !stopped, let current else { return }
        current.segment.append(buffer)
        switch endpointer.add(samples16k) {
        case .listening: return
        case .endUtterance, .tooLong: endUtterance()
        }
    }

    func append(_ buffer: AVAudioPCMBuffer) {
        append(buffer, samples16k: Jarvis2LocalListenSession.convert(buffer, with: &converter))
    }

    /// Ends the current utterance now and starts the next.
    func endUtterance() {
        guard !stopped, let current else { return }
        closing[current.id] = current.segment
        self.current = nil
        current.segment.endAudio()
        if !stopped, !openSegment() {
            stop()
            output.failed(true)
        }
    }

    /// Nothing more is reported; owed finals are dropped.
    func cancel() { stop() }

    private func stop() {
        stopped = true
        current?.segment.cancel()
        current = nil
        for segment in closing.values { segment.cancel() }
        closing.removeAll()
    }

    private func handle(id: UInt64, text: String, isFinal: Bool) {
        guard !stopped else { return }
        let words = text.trimmingCharacters(in: .whitespacesAndNewlines)
        if isFinal {
            if closing.removeValue(forKey: id) != nil || current?.id == id {
                if current?.id == id {
                    // A final without endAudio: the segment ended by itself.
                    self.current = nil
                    if !openSegment() { stop(); output.failed(true); return }
                }
                if !words.isEmpty { output.final(words) }
            }
            return
        }
        guard current?.id == id, !words.isEmpty, words != lastPartial else { return }
        lastPartial = words
        output.partial(words)
    }

    private func handleFailure(id: UInt64, unavailable: Bool) {
        guard !stopped else { return }
        closing.removeValue(forKey: id)
        guard current?.id == id || unavailable else { return }
        stop()
        output.failed(unavailable)
    }

    /// The tap's audio as 16 kHz mono. The converter is kept, so its filter runs across buffers.
    static func convert(_ buffer: AVAudioPCMBuffer, with converter: inout AVAudioConverter?) -> [Float] {
        guard buffer.frameLength > 0,
              let target = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: 16000, channels: 1, interleaved: false)
        else { return [] }
        if converter == nil || converter?.inputFormat != buffer.format {
            converter = AVAudioConverter(from: buffer.format, to: target)
        }
        let capacity = AVAudioFrameCount(Double(buffer.frameLength) * 16000 / buffer.format.sampleRate) + 64
        guard let converter, let out = AVAudioPCMBuffer(pcmFormat: target, frameCapacity: capacity) else { return [] }
        var given = false
        var error: NSError?
        let status = converter.convert(to: out, error: &error) { _, state in
            if given { state.pointee = .noDataNow; return nil }
            given = true
            state.pointee = .haveData
            return buffer
        }
        guard status != .error, error == nil, let data = out.floatChannelData, out.frameLength > 0 else { return [] }
        return Array(UnsafeBufferPointer(start: data[0], count: Int(out.frameLength)))
    }
}

enum Jarvis2LocalSpeechAvailability {
    /// Whether this helper was built with the engine linked.
    static var engineLinked: Bool {
        #if JARVIS2_SPEECH_FIXTURE
        if let engineLinkedOverride { return engineLinkedOverride }
        #endif
        #if LIVE_LOCAL_SPEECH
        return true
        #else
        return false
        #endif
    }

    #if JARVIS2_SPEECH_FIXTURE
    /// Tests only: stands in for a linked or unlinked build.
    static var engineLinkedOverride: Bool?
    #endif

    /// Verifications already done in this process, keyed by folder and the files' sizes and dates,
    /// so 670 MB are hashed once per helper run, and again when any file changes.
    private static var cache: [String: Jarvis2LocalSpeechWeights.Verdict] = [:]
    private static let lock = NSLock()

    static func fingerprint(_ directory: String) -> String {
        let fm = FileManager.default
        return Jarvis2LocalSpeechWeights.pinned.map { pin -> String in
            let path = (directory as NSString).appendingPathComponent(pin.file)
            let attributes = try? fm.attributesOfItem(atPath: path)
            let size = (attributes?[.size] as? NSNumber)?.intValue ?? -1
            let date = (attributes?[.modificationDate] as? Date)?.timeIntervalSince1970 ?? -1
            let inode = (attributes?[.systemFileNumber] as? NSNumber)?.intValue ?? -1
            return "\(pin.file):\(size):\(date):\(inode)"
        }.joined(separator: "|") + "@" + directory
    }

    /// Whether a start may reuse an earlier verification: the folder and every pinned file's size,
    /// date and inode are unchanged since `verifiedFingerprint` was taken. A path alone is not
    /// enough, since the weights can be replaced in place.
    static func stillVerified(_ verifiedFingerprint: String?, directory: String) -> Bool {
        guard let verifiedFingerprint else { return false }
        return verifiedFingerprint == fingerprint(directory)
    }

    /// A verification cut short by `shouldContinue` is not cached.
    static func verdict(directory: String, shouldContinue: @escaping () -> Bool = { true }) -> Jarvis2LocalSpeechWeights.Verdict? {
        let key = fingerprint(directory)
        lock.lock()
        if let known = cache[key] { lock.unlock(); return known }
        lock.unlock()
        var interrupted = false
        let result = Jarvis2LocalSpeechWeights.verify(directory: directory, hash: { path in
            let digest = Jarvis2LocalSpeechWeights.sha256(of: path, shouldContinue: shouldContinue)
            if digest == nil, !shouldContinue() { interrupted = true }
            return digest
        })
        if interrupted { return nil }
        lock.lock()
        cache[key] = result
        lock.unlock()
        return result
    }

    /// "ready", or why local speech cannot start. Hashes on first use, never on the main thread
    /// in this helper (see Jarvis2LocalStartGate).
    static func readiness(directory: String?, shouldContinue: @escaping () -> Bool = { true }) -> String {
        guard engineLinked else { return "engine_not_linked" }
        guard let directory, !directory.isEmpty else { return "weights_path_missing" }
        guard let result = verdict(directory: directory, shouldContinue: shouldContinue) else { return "cancelled" }
        return result == .verified ? "ready" : result.reason
    }

    /// For the capabilities probe: no hashing, only whether the engine is linked and the files have
    /// their pinned sizes. The real check runs when listening starts.
    static func probe(directory: String?) -> String {
        guard engineLinked else { return "engine_not_linked" }
        guard let directory, !directory.isEmpty else { return "not_installed" }
        let fm = FileManager.default
        for pin in Jarvis2LocalSpeechWeights.pinned {
            let path = (directory as NSString).appendingPathComponent(pin.file)
            let size = ((try? fm.attributesOfItem(atPath: path))?[.size] as? NSNumber)?.intValue
            if size != pin.bytes { return "not_installed" }
        }
        return "weights_present"
    }
}

/// Starts local speech only after the weights are verified, off the caller's queue: hashing 670 MB
/// never blocks the voice queue or the main thread, and a stop during it wins. Each `begin` gets a
/// generation; `cancel()` or a newer `begin` makes an older verification's result count for
/// nothing and stops its hashing at the next chunk. Results arrive on `callbackQueue`.
final class Jarvis2LocalStartGate {
    enum Outcome: Equatable { case ready, failed(String), cancelled }

    private let verifyQueue: DispatchQueue
    private let callbackQueue: DispatchQueue
    private let verifier: (_ directory: String, _ shouldContinue: @escaping () -> Bool) -> String
    private let lock = NSLock()
    private var generation: UInt64 = 0

    /// `verifier` returns "ready" or a reason; the default checks linking, then hashes once per change.
    init(
        callbackQueue: DispatchQueue,
        verifyQueue: DispatchQueue = DispatchQueue(label: "com.persi.jarvis2.speech.verify", qos: .utility),
        verifier: @escaping (_ directory: String, _ shouldContinue: @escaping () -> Bool) -> String = { directory, shouldContinue in
            Jarvis2LocalSpeechAvailability.readiness(directory: directory, shouldContinue: shouldContinue)
        }
    ) {
        self.callbackQueue = callbackQueue
        self.verifyQueue = verifyQueue
        self.verifier = verifier
    }

    var pending: Bool {
        lock.lock()
        defer { lock.unlock() }
        return active
    }
    private var active = false

    /// Returns at once. `done` runs on the callback queue unless cancelled first.
    func begin(directory: String, done: @escaping (Outcome) -> Void) {
        lock.lock()
        generation &+= 1
        let mine = generation
        active = true
        lock.unlock()
        let current: () -> Bool = { [weak self] in
            guard let self else { return false }
            self.lock.lock()
            defer { self.lock.unlock() }
            return self.generation == mine
        }
        verifyQueue.async { [weak self, verifier, callbackQueue] in
            let result = current() ? verifier(directory, current) : "cancelled"
            callbackQueue.async { [weak self] in
                guard let self else { return }
                self.lock.lock()
                let stillMine = self.generation == mine
                if stillMine { self.active = false }
                self.lock.unlock()
                guard stillMine else { return }
                done(result == "ready" ? .ready : .failed(result))
            }
        }
    }

    func cancel() {
        lock.lock()
        generation &+= 1
        active = false
        lock.unlock()
    }
}
