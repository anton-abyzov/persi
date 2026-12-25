// The local speech model for Persi Jarvis. Compiled only with -D LIVE_LOCAL_SPEECH, which needs
// the sherpa-onnx static library; without the flag only the word rules below are built and
// Apple's recognizer is the only backend.
import AVFoundation
import os

/// What a growing utterance may show before it ends. A decode of unfinished audio guesses at the
/// word being spoken ("Nobody" reads "No but", "Stopwatch" reads "Stop."), and a stop word in a
/// partial stops the task. So only words that two decodes in a row agree on are shown, never the
/// last of them, unless the audio ends in quiet: then the last word is finished and the decode
/// stands. Pure.
enum LocalSpeechWords {
  static func key(_ word: String) -> String {
    word.lowercased().unicodeScalars.filter { CharacterSet.alphanumerics.contains($0) }.map(String.init).joined()
  }

  static func words(_ text: String) -> [String] {
    text.split(whereSeparator: { $0 == " " || $0 == "\n" || $0 == "\t" }).map(String.init)
  }

  /// Sounds the model writes for a hum or a tone. Measured: a 1 kHz tone reads "M" and a mains
  /// hum "Mm-hmm."; real words never came from the noise clips.
  static let hums: Set<String> = ["m", "mm", "mmm", "hm", "hmm", "mhm", "mmhmm", "mmhm", "uh", "um", "uhhuh", "ah", "eh"]

  /// The decode, or nothing when it holds no word: a hum is not a request.
  static func spoken(_ text: String) -> String {
    words(text).contains { word in
      let key = key(word)
      return !key.isEmpty && !hums.contains(key)
    } ? text : ""
  }

  /// The text to show for the newest decode.
  static func shown(previous: String?, current: String, tailQuiet: Bool) -> String {
    if tailQuiet { return current }
    guard let previous else { return "" }
    let before = words(previous).map(key), now = words(current)
    var agreed = 0
    while agreed < before.count, agreed < now.count, before[agreed] == key(now[agreed]), !before[agreed].isEmpty {
      agreed += 1
    }
    guard agreed >= 2 else { return "" }
    return now[..<(agreed - 1)].joined(separator: " ")
  }
}

/// Where the sound of a segment is loud and where it is quiet, in 30 ms frames of 16 kHz audio.
/// For pauses, quiet is 20 dB under the loudest frame so far. For the end of a word, it is 20 dB
/// under the speech level: the 4th loudest frame of the last 1.5 s, so a tap or click of up to
/// three frames never sets it, held while no frame is loud so a long quiet does not lower it,
/// and falling 10 dB a second so speech after a cough is heard again. Pure.
struct LocalSpeechLevels {
  static let frame = 480
  static let under: Float = 20
  /// A frame this quiet is never the loudest: digital silence has no level to compare with.
  static let floor: Float = -70
  /// The speech level is taken over this many frames (1.5 s), from the `rank`th loudest of them.
  static let window = 50
  static let rank = 4
  /// How far the held speech level falls per frame while no frame is loud.
  static let decay: Float = 0.3

  private(set) var peak: Float = -100
  /// The sample just past the last loud frame, 0 before any.
  private(set) var loudEnd = 0
  /// The sample just past the last frame at speech level, 0 before any.
  private(set) var voiceEnd = 0
  private var recent: [Float] = []
  private var speech: Float = -100
  private var levels: [Float] = []
  private var carry: [Float] = []
  private var measured = 0

  mutating func add(_ samples: [Float]) {
    carry += samples
    var start = 0
    while carry.count - start >= Self.frame {
      var sum: Float = 0
      for index in start..<(start + Self.frame) { sum += carry[index] * carry[index] }
      let level = 20 * log10(max(sqrt(sum / Float(Self.frame)), 1e-7))
      levels.append(level)
      measured += Self.frame
      if level > Self.floor {
        peak = max(peak, level)
        if level > peak - Self.under { loudEnd = measured }
        recent.append(level)
        if recent.count > Self.window { recent.removeFirst() }
        speech -= Self.decay
        if recent.count >= Self.rank {
          let reference = recent.sorted(by: >)[Self.rank - 1]
          if level > max(reference, speech) - Self.under {
            voiceEnd = measured
            speech = reference
          }
        }
      }
      start += Self.frame
    }
    carry.removeFirst(start)
  }

  /// Speech was heard and at least `seconds` of quiet follows it.
  func tailQuiet(_ seconds: Double = 0.15) -> Bool {
    voiceEnd > 0 && measured - voiceEnd >= Int(seconds * 16000)
  }

  /// The middle of the longest quiet stretch between `from` and `to` (samples), nil when none
  /// lasts 150 ms. With `force`, the quietest 150 ms is taken instead.
  func pause(from: Int, to: Int, force: Bool) -> Int? {
    let first = max(0, from / Self.frame), last = min(levels.count, to / Self.frame)
    guard last - first >= 5 else { return nil }
    var best: (start: Int, count: Int)?
    var run = 0
    for index in first..<last {
      if levels[index] <= peak - Self.under {
        run += 1
        if run > (best?.count ?? 0) { best = (index - run + 1, run) }
      } else {
        run = 0
      }
    }
    if let best, best.count >= 5 { return (best.start + best.count / 2) * Self.frame }
    guard force else { return nil }
    var lowest = Float.infinity, at = first
    for index in first..<(last - 4) {
      let mean = levels[index..<(index + 5)].reduce(0, +) / 5
      if mean < lowest { lowest = mean; at = index }
    }
    return (at + 2) * Self.frame
  }

  /// The first `count` samples were committed: positions now start after them.
  mutating func drop(_ count: Int) {
    let frames = min(levels.count, count / Self.frame)
    levels.removeFirst(frames)
    measured -= frames * Self.frame
    loudEnd = max(0, loudEnd - frames * Self.frame)
    voiceEnd = max(0, voiceEnd - frames * Self.frame)
  }
}

#if LIVE_LOCAL_SPEECH
/// NVIDIA Parakeet TDT 0.6b v3 (int8) through sherpa-onnx, inside this process. Audio never
/// leaves it and nothing is written to disk. One decode runs at a time, on its own queue.
@available(macOS 14, *)
final class LocalSpeechBackend: LoadedSpeechBackend {
  static let name = "parakeet-v3"
  static let files = ["encoder.int8.onnx", "decoder.int8.onnx", "joiner.int8.onnx", "tokens.txt"]

  enum State { case idle, loading, ready, failed }

  let id = LocalSpeechBackend.name
  let directory: String
  /// On a busy Mac a final can wait for the decode before it and take seconds itself: it comes
  /// late, not never. Each decode gets this long, counted from the end of the one before it.
  let finalLimit = 7.5
  /// The slowest load measured, 12.8 s at a load average of 130 on 18 cores, and two slow decodes fit.
  let finalBound = 20.0
  #if LIVE_SPEECH_FIXTURE
  /// The least seconds a decode takes, to stand in for a busy Mac.
  static var fixtureDelay = 0.0
  #endif
  var onFailed: (() -> Void)?
  /// The person is waiting on these words, and "stop" must not queue behind a build. The decode
  /// runs at this priority; the extra threads the model makes were measured at the default one.
  fileprivate let work = DispatchQueue(label: "persi.agent.speech.local", qos: .userInteractive)
  private let lock = NSLock()
  private var current = State.idle
  /// Segments whose audio ended and whose final is still to come.
  private var owed = 0
  /// Seconds the last decode took.
  private var took = 0.0
  /// When the model finished loading or a decode last returned.
  private var answered: Double?
  /// Decode queue.
  private var recognizer: OpaquePointer?
  private static let trace = Logger(subsystem: "dev.persi.jarvis", category: "speech")

  init(directory: String) {
    self.directory = directory
  }

  deinit {
    if let recognizer { SherpaOnnxDestroyOfflineRecognizer(recognizer) }
  }

  var state: State {
    lock.lock()
    defer { lock.unlock() }
    return current
  }

  /// No partial starts while the model loads or a final waits: the one decode queue is in order, so
  /// a partial would only delay the final, and a newer utterance's partial would reach the desktop
  /// first and close the utterance the final belongs to.
  fileprivate var holdsPartials: Bool {
    lock.lock()
    defer { lock.unlock() }
    return current == .loading || owed > 0
  }

  /// The Mac is busy and decodes are slow: one started in mid-speech would still run when the
  /// audio ends, and the final would wait for it. Only the decode at a quiet is worth its time.
  fileprivate var slow: Bool {
    lock.lock()
    defer { lock.unlock() }
    return took > 1
  }

  /// A load counts as work all along: words spoken during it are decoded once it ends.
  var answeredAt: Double? {
    lock.lock()
    defer { lock.unlock() }
    return current == .loading ? ProcessInfo.processInfo.systemUptime : answered
  }

  fileprivate func owe(_ change: Int) {
    lock.lock()
    owed += change
    lock.unlock()
  }

  private func set(_ state: State) {
    lock.lock()
    current = state
    if state == .ready { answered = ProcessInfo.processInfo.systemUptime }
    lock.unlock()
  }

  /// Every file the model needs is there. Their bytes were checked when they were downloaded.
  static func installed(_ directory: String) -> Bool {
    files.allSatisfy { file in
      let path = (directory as NSString).appendingPathComponent(file)
      var folder: ObjCBool = false
      guard FileManager.default.fileExists(atPath: path, isDirectory: &folder), !folder.boolValue else { return false }
      let size = (try? FileManager.default.attributesOfItem(atPath: path)[.size] as? NSNumber)?.intValue ?? 0
      return size > 0
    }
  }

  var ready: Bool { state != .failed && Self.installed(directory) }

  /// Main thread. Loads the model ahead of the first words; about a second. Audio that comes
  /// sooner is kept by its segment and decoded once the model is there.
  func prepare() {
    guard state == .idle else { return }
    guard Self.installed(directory) else {
      set(.failed)
      DispatchQueue.main.async { self.onFailed?() }
      return
    }
    set(.loading)
    work.async { [weak self] in
      guard let self else { return }
      let began = ProcessInfo.processInfo.systemUptime
      let loaded = self.load()
      self.set(loaded ? .ready : .failed)
      Self.trace.info("local model loaded=\(loaded) ms=\(Int((ProcessInfo.processInfo.systemUptime - began) * 1000))")
      if !loaded { DispatchQueue.main.async { self.onFailed?() } }
    }
  }

  /// Decode queue.
  private func load() -> Bool {
    var config = SherpaOnnxOfflineRecognizerConfig()
    memset(&config, 0, MemoryLayout<SherpaOnnxOfflineRecognizerConfig>.size)
    let path = { (file: String) in (self.directory as NSString).appendingPathComponent(file) }
    let strings = [path(Self.files[0]), path(Self.files[1]), path(Self.files[2]), path(Self.files[3]),
                   "nemo_transducer", "cpu", "greedy_search"].map { (text: String) -> UnsafeMutablePointer<CChar>? in strdup(text) }
    defer { for string in strings { free(string) } }
    config.feat_config.sample_rate = 16000
    config.feat_config.feature_dim = 80
    config.model_config.transducer.encoder = UnsafePointer(strings[0])
    config.model_config.transducer.decoder = UnsafePointer(strings[1])
    config.model_config.transducer.joiner = UnsafePointer(strings[2])
    config.model_config.tokens = UnsafePointer(strings[3])
    config.model_config.model_type = UnsafePointer(strings[4])
    config.model_config.provider = UnsafePointer(strings[5])
    // Measured on a busy 18-core Mac: 4 threads decode a short command as fast as 8 (median 229 and
    // 289 ms) and leave the rest of the Mac alone.
    config.model_config.num_threads = Int32(max(2, min(4, ProcessInfo.processInfo.activeProcessorCount / 2)))
    config.decoding_method = UnsafePointer(strings[6])
    recognizer = SherpaOnnxCreateOfflineRecognizer(&config)
    return recognizer != nil
  }

  /// Decode queue. Nil when the model is not loaded.
  fileprivate func decode(_ samples: [Float]) -> String? {
    guard let recognizer else { return nil }
    let began = ProcessInfo.processInfo.systemUptime
    defer {
      lock.lock()
      let now = ProcessInfo.processInfo.systemUptime
      took = now - began
      answered = now
      lock.unlock()
    }
    #if LIVE_SPEECH_FIXTURE
    // Runs before the lines above: a decode the Mac already slowed is not slowed twice.
    defer {
      let left = Self.fixtureDelay - (ProcessInfo.processInfo.systemUptime - began)
      if left > 0 { Thread.sleep(forTimeInterval: left) }
    }
    #endif
    guard !samples.isEmpty, let stream = SherpaOnnxCreateOfflineStream(recognizer) else { return "" }
    defer { SherpaOnnxDestroyOfflineStream(stream) }
    samples.withUnsafeBufferPointer {
      SherpaOnnxAcceptWaveformOffline(stream, 16000, $0.baseAddress, Int32(samples.count))
    }
    SherpaOnnxDecodeOfflineStream(recognizer, stream)
    guard let result = SherpaOnnxGetOfflineStreamResult(stream) else { return "" }
    defer { SherpaOnnxDestroyOfflineRecognizerResult(result) }
    guard let text = result.pointee.text else { return "" }
    return LocalSpeechWords.spoken(String(cString: text).trimmingCharacters(in: .whitespacesAndNewlines))
  }

  func segment(on queue: DispatchQueue, preroll: [AVAudioPCMBuffer], events: SpeechSegmentEvents) -> SpeechSegment? {
    guard state != .failed else { return nil }
    let segment = LocalSpeechSegment(backend: self, queue: queue, events: events)
    for buffer in preroll { segment.append(buffer) }
    return segment
  }
}

/// One segment: audio in at the tap's rate, text out through the seam. Speech queue, except the
/// decode itself.
@available(macOS 14, *)
private final class LocalSpeechSegment: SpeechSegment {
  /// A partial decode this often while audio arrives.
  static let every = 0.3
  /// Speech this long is committed up to a pause, so no decode grows past a few seconds and the
  /// final comes soon after the audio ends.
  static let commitAfter = 5 * 16000
  static let commitForce = 9 * 16000

  private enum Job { case partial, commit(Int), final }

  /// Set once a segment is closed, so a decode still in the queue costs nothing.
  private final class Closed {
    private let lock = NSLock()
    private var on = false
    var isSet: Bool {
      lock.lock()
      defer { lock.unlock() }
      return on
    }
    func set() {
      lock.lock()
      on = true
      lock.unlock()
    }
  }

  private let backend: LocalSpeechBackend
  private let queue: DispatchQueue
  private let events: SpeechSegmentEvents
  private var converter: AVAudioConverter?
  private var samples: [Float] = []
  private var levels = LocalSpeechLevels()
  private var committed: [String] = []
  private var timer: DispatchSourceTimer?
  private var busy = false
  private var ended = false
  private var done = false
  private let closed = Closed()
  /// The samples a commit now running takes away.
  private var committing = 0
  /// The audio ended and the backend counts this segment's final as owed.
  private var owes = false
  /// The newest decode of the uncommitted audio: its text and how many samples it covered.
  private var last: (text: String, count: Int)?
  private var before: String?
  private var decodedCount = 0

  init(backend: LocalSpeechBackend, queue: DispatchQueue, events: SpeechSegmentEvents) {
    self.backend = backend
    self.queue = queue
    self.events = events
    let timer = DispatchSource.makeTimerSource(queue: queue)
    timer.schedule(deadline: .now() + Self.every, repeating: Self.every)
    timer.setEventHandler { [weak self] in self?.tick() }
    timer.resume()
    self.timer = timer
  }

  deinit {
    close()
  }

  func append(_ buffer: AVAudioPCMBuffer) {
    guard !done, !ended else { return }
    let fresh = Self.convert(buffer, with: &converter)
    guard !fresh.isEmpty else { return }
    let wasQuiet = levels.tailQuiet()
    samples += fresh
    levels.add(fresh)
    // The word just ended: decode now, not at the next tick.
    if !wasQuiet, levels.tailQuiet(), samples.count > decodedCount { run(.partial) }
  }

  func endAudio() {
    guard !done, !ended else { return }
    ended = true
    timer?.cancel()
    timer = nil
    // Also while a decode runs: it can add nothing to one that already heard every sound.
    if let heard { deliver(heard); return }
    owes = true
    backend.owe(1)
    // Queued now, also behind a running decode of this segment: waiting for that one to return
    // would let the next utterance's final go first, and the desktop would drop this one.
    run(.final)
  }

  func cancel() { close() }

  /// Nothing more is reported.
  private func close() {
    done = true
    closed.set()
    timer?.cancel()
    timer = nil
    if owes { backend.owe(-1) }
    owes = false
  }

  private func tick() {
    guard !done, !ended, samples.count > decodedCount else { return }
    // Long speech still decodes, or it would never be committed.
    if backend.slow, !levels.tailQuiet(), samples.count < Self.commitAfter { return }
    run(.partial)
  }

  /// The last decode's text when it heard every sound of the segment and 100 ms after it, so its
  /// last word is whole and it can be the final. A decode that missed sound is never a final: it
  /// could read "Stop" for "Stopwatch".
  private var heard: String? {
    guard let last, last.count >= min(samples.count, max(levels.loudEnd, levels.voiceEnd) + 1600) else { return nil }
    return last.text
  }

  private func run(_ job: Job) {
    guard !done else { return }
    let audio: [Float]
    switch job {
    case .partial:
      guard !busy, !backend.holdsPartials else { return }
      audio = samples
    case .commit(let cut):
      guard !busy else { return }
      committing = cut
      audio = Array(samples[..<cut])
    case .final:
      audio = Array(samples[committing...])
    }
    busy = true
    let quiet = levels.tailQuiet()
    backend.work.async { [backend, queue, closed] in
      guard !closed.isSet else { return }
      let text = backend.decode(audio)
      // Handled before the next decode starts: a final queued behind this one is then skipped when
      // this one already heard everything. The speech queue never waits for the decode queue.
      queue.sync { [weak self] in self?.decoded(job, text, count: audio.count, quiet: quiet) }
    }
  }

  private func decoded(_ job: Job, _ text: String?, count: Int, quiet: Bool) {
    busy = false
    guard !done else { return }
    guard let text else {
      close()
      events.failed(true)
      return
    }
    switch job {
    case .final:
      deliver(text)
      return
    case .commit(let cut):
      if !text.isEmpty { committed.append(text) }
      samples.removeFirst(cut)
      committing = 0
      levels.drop(cut)
      last = nil
      before = nil
      decodedCount = 0
    case .partial:
      decodedCount = count
      let shown = LocalSpeechWords.shown(previous: before, current: text, tailQuiet: quiet)
      before = text
      last = (text, count)
      let whole = (committed + [shown]).filter { !$0.isEmpty }.joined(separator: " ")
      if !ended, !shown.isEmpty { events.result(AgentText.line(whole, max: AgentWire.maxText), false) }
    }
    if ended {
      // The final is already queued; it is skipped when this decode heard everything.
      if let heard { deliver(heard) }
      return
    }
    if samples.count >= Self.commitAfter,
       let cut = levels.pause(from: 2 * 16000, to: samples.count - 16000, force: samples.count >= Self.commitForce) {
      run(.commit(cut))
    } else if samples.count > decodedCount, levels.tailQuiet() {
      run(.partial)
    }
  }

  private func deliver(_ text: String) {
    close()
    let whole = (committed + [text]).filter { !$0.isEmpty }.joined(separator: " ")
    events.result(AgentText.line(whole, max: AgentWire.maxText), true)
  }

  /// The tap's audio as 16 kHz mono. The converter is kept, so its filter runs across buffers.
  private static func convert(_ buffer: AVAudioPCMBuffer, with converter: inout AVAudioConverter?) -> [Float] {
    guard buffer.frameLength > 0,
          let target = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: 16000, channels: 1, interleaved: false)
    else { return [] }
    if converter == nil || converter?.inputFormat != buffer.format {
      converter = AVAudioConverter(from: buffer.format, to: target)
    }
    let capacity = AVAudioFrameCount(Double(buffer.frameLength) * 16000 / buffer.format.sampleRate) + 64
    guard let converter, let output = AVAudioPCMBuffer(pcmFormat: target, frameCapacity: capacity) else { return [] }
    var given = false
    var error: NSError?
    let status = converter.convert(to: output, error: &error) { _, state in
      if given {
        state.pointee = .noDataNow
        return nil
      }
      given = true
      state.pointee = .haveData
      return buffer
    }
    guard status != .error, error == nil, let data = output.floatChannelData, output.frameLength > 0 else { return [] }
    return Array(UnsafeBufferPointer(start: data[0], count: Int(output.frameLength)))
  }
}
#endif
