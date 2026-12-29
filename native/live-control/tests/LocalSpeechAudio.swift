import AVFoundation
import Foundation

/// Opt-in. Feeds clips through `LiveAgentSpeech` in place of the microphone tap, with Apple's
/// recognizer or the local model, and prints what the desktop would receive with timings. It
/// opens no audio input, asks for no grant, shows no window and sends nothing.
///
///   LocalSpeechAudio [options] <apple | model folder> <events.jsonl | -> <clip[=expected words]>...
///
///   --rounds <n>   run every clip n times
///   --paired       run Apple's recognizer right after the local model on each clip
///   --delay <s>    make each local decode take at least this long, to stand in for a busy Mac
///   --load-fails   a model file goes missing after the choice: Apple's recognizer must take over
///
/// `clip=` expects no final text. Per clip the summary counts right, lost (no text) and wrong
/// (other text). A clip named `room-...` holds its own noise before and after the words; lost is
/// allowed there, wrong is not. Times are milliseconds from the first sample of the clip.
@main
struct LocalSpeechAudio {
  static func normalize(_ text: String) -> String {
    text.lowercased().split(whereSeparator: { !$0.isLetter && !$0.isNumber }).joined(separator: " ")
  }

  static func name(_ path: String) -> String {
    ((path as NSString).lastPathComponent as NSString).deletingPathExtension
  }

  static func buffers(_ path: String, lead: Double) throws -> (buffers: [AVAudioPCMBuffer], seconds: Double, rate: Double) {
    let file = try AVAudioFile(forReading: URL(fileURLWithPath: path))
    precondition(file.length > 0)
    let format = file.processingFormat
    var out: [AVAudioPCMBuffer] = []
    for _ in 0..<Int(lead * format.sampleRate / 1024) {
      let quiet = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 1024)!
      quiet.frameLength = 1024
      out.append(quiet)
    }
    let led = Double(out.count * 1024) / format.sampleRate
    while file.framePosition < file.length {
      let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 1024)!
      try file.read(into: buffer, frameCount: 1024)
      if buffer.frameLength == 0 { break }
      out.append(buffer)
    }
    return (out, led + Double(file.length) / format.sampleRate, format.sampleRate)
  }

  struct Heard {
    var lines: [[String: Any]] = []
    var finals: [String] = []
    var partials: [String] = []
    var firstPartial: Int?
    var firstFinal: Int?
    /// From the end of the sound to the final, as the helper measures it.
    var afterSound: Int?
    var failure: String?
    var started = 0
    var ended = 0
    /// A later utterance's words came before an earlier final: the desktop would drop that final.
    var outOfOrder = false
  }

  struct Tally {
    var right = 0, lost = 0, wrong = 0
    var afterSound: [Int] = []
    var texts: [String: Int] = [:]
  }

  /// The controller's wiring of a chosen model that cannot load, for the speech now running.
  @MainActor static var speechFailed: (() -> Void)?

  @MainActor static func run(_ path: String) async throws -> (Heard, Double, Double) {
    let lead = name(path).hasPrefix("room-") ? 0 : 0.4
    let clip = try buffers(path, lead: lead)
    LiveAgentSpeech.fixtureAudio = clip.buffers
    let speech = LiveAgentSpeech()
    var heard = Heard()
    var began = 0.0
    let ms = { Int((ProcessInfo.processInfo.systemUptime - began - lead) * 1000) }
    func wire(_ message: [String: Any]) {
      precondition(AgentMessages.event(message), "an event the desktop would refuse: \(message)")
      var line = message
      line["atMs"] = ms()
      heard.lines.append(line)
    }
    speechFailed = { [weak speech] in speech?.chosenFailed() }
    speech.onSpeechStart = { heard.started += 1 }
    speech.onPartial = { utterance, revision, text in
      if utterance > heard.ended + 1 { heard.outOfOrder = true }
      if heard.firstPartial == nil { heard.firstPartial = ms() }
      heard.partials.append(text)
      wire(["event": "partial", "utterance": utterance, "revision": revision, "text": text])
    }
    speech.onFinal = { utterance, revision, text, until in
      if utterance <= heard.ended { heard.outOfOrder = true }
      heard.ended = max(heard.ended, utterance)
      var message: [String: Any] = ["event": "final", "utterance": utterance, "revision": revision, "text": text]
      if let until {
        let ago = Int((ProcessInfo.processInfo.systemUptime - until) * 1000)
        message["audioEndMsAgo"] = max(0, min(60_000, ago))
        if heard.afterSound == nil { heard.afterSound = ago }
      }
      if !text.isEmpty {
        if heard.firstFinal == nil { heard.firstFinal = ms() }
        heard.finals.append(text)
      }
      wire(message)
    }
    speech.onFailure = { reason in heard.failure = reason }
    began = ProcessInfo.processInfo.systemUptime
    speech.start()
    try await Task.sleep(nanoseconds: UInt64((clip.seconds + 1.5) * 1e9))
    // A final that never comes is expired by the helper itself.
    let limit = ProcessInfo.processInfo.systemUptime + max(8, LiveAgentSpeech.finalBound + 1)
    while heard.ended < heard.started, ProcessInfo.processInfo.systemUptime < limit {
      try await Task.sleep(nanoseconds: 50_000_000)
    }
    speech.stop()
    try await Task.sleep(nanoseconds: 200_000_000)
    return (heard, clip.seconds - lead, clip.rate)
  }

  @MainActor static func main() async throws {
    var arguments = Array(CommandLine.arguments.dropFirst())
    var rounds = 1, paired = false, delay = 0.0, loadFails = false
    while let option = arguments.first, option.hasPrefix("--") {
      arguments.removeFirst()
      switch option {
      case "--paired": paired = true
      case "--load-fails": loadFails = true
      case "--rounds": rounds = max(1, arguments.isEmpty ? 1 : Int(arguments.removeFirst()) ?? 1)
      case "--delay": delay = arguments.isEmpty ? 0 : Double(arguments.removeFirst()) ?? 0
      default: arguments = []
      }
    }
    guard arguments.count >= 3 else {
      FileHandle.standardError.write(Data(("Usage: LocalSpeechAudio [--rounds n] [--paired] [--delay s] [--load-fails] "
        + "<apple | model folder> <events.jsonl | -> <clip[=expected words]>...\n").utf8))
      exit(2)
    }
    var backends: [SpeechBackend?] = [nil]
    var fallbacks: [String] = []
    if arguments[0] != "apple" {
      #if LIVE_LOCAL_SPEECH
      var folder = arguments[0]
      if loadFails {
        folder = NSTemporaryDirectory() + "persi-model-\(ProcessInfo.processInfo.processIdentifier)"
        try FileManager.default.createDirectory(atPath: folder, withIntermediateDirectories: true)
        for file in LocalSpeechBackend.files {
          try FileManager.default.createSymbolicLink(atPath: folder + "/" + file, withDestinationPath: arguments[0] + "/" + file)
        }
      }
      let local = LocalSpeechBackend(directory: folder)
      LocalSpeechBackend.fixtureDelay = delay
      local.onFailed = {
        LiveAgentSpeech.fallBack("model_failed")
        speechFailed?()
      }
      LiveAgentSpeech.onFallback = { _, reason in fallbacks.append(reason) }
      if loadFails {
        try FileManager.default.removeItem(atPath: folder)
      } else {
        let loading = ProcessInfo.processInfo.systemUptime
        // Not loaded ahead with a delay: the first clip then also shows words spoken while it loads.
        if delay == 0 {
          local.prepare()
          while local.state == .loading { try await Task.sleep(nanoseconds: 20_000_000) }
          guard local.state == .ready else {
            print("The local model did not load from \(folder).")
            exit(1)
          }
          print("model loaded in \(Int((ProcessInfo.processInfo.systemUptime - loading) * 1000)) ms")
        }
      }
      backends = paired ? [local, nil] : [local]
      #else
      print("This build has no local speech model. Build it with -D LIVE_LOCAL_SPEECH.")
      exit(2)
      #endif
    }
    var failed = false
    var out = Data()
    var tallies: [String: Tally] = [:]
    var order: [String] = []
    for round in 1...rounds {
      for argument in arguments.dropFirst(2) {
        let parts = argument.split(separator: "=", maxSplits: 1, omittingEmptySubsequences: false).map(String.init)
        let name = name(parts[0])
        for chosen in backends {
          LiveAgentSpeech.choose(chosen)
          let backend = chosen?.id ?? "apple"
          let (heard, seconds, rate) = try await run(parts[0])
          let text = heard.finals.joined(separator: " ")
          var verdict = ""
          if parts.count == 2 {
            let key = "\(backend) \(name)"
            if tallies[key] == nil { order.append(key) }
            var tally = tallies[key] ?? Tally()
            if normalize(text) == normalize(parts[1]) {
              verdict = " right"
              tally.right += 1
            } else if text.isEmpty {
              verdict = " LOST expected \"\(parts[1])\""
              tally.lost += 1
              if !name.hasPrefix("room-") { failed = true }
            } else {
              verdict = " WRONG expected \"\(parts[1])\""
              tally.wrong += 1
              failed = true
            }
            tally.texts[text, default: 0] += 1
            if let ms = heard.afterSound, !text.isEmpty { tally.afterSound.append(ms) }
            tallies[key] = tally
          }
          if heard.outOfOrder {
            verdict += " OUT OF ORDER"
            failed = true
          }
          let show = { (value: Int?) in value.map(String.init) ?? "-" }
          print("\(backend) \(name) \(Int(rate)) Hz \(String(format: "%.1f", seconds)) s: final \"\(text)\" at \(show(heard.firstFinal)) ms, "
            + "\(show(heard.afterSound)) ms after the sound ended; first partial at \(show(heard.firstPartial)) ms; "
            + "\(heard.partials.count) partials\(heard.failure.map { "; failure \($0)" } ?? "")\(verdict)")
          for line in heard.lines {
            var entry = line
            entry["clip"] = name
            entry["backend"] = backend
            entry["round"] = round
            out.append(try JSONSerialization.data(withJSONObject: entry, options: [.sortedKeys]))
            out.append(0x0A)
          }
        }
      }
    }
    if rounds > 1 || paired {
      print("backend clip: right lost wrong of rounds, median ms after the sound ended, texts")
      for key in order {
        guard let tally = tallies[key] else { continue }
        let times = tally.afterSound.sorted()
        let texts = tally.texts.sorted { $0.value > $1.value }.map { "\"\($0.key)\" x\($0.value)" }.joined(separator: ", ")
        print("\(key): \(tally.right) \(tally.lost) \(tally.wrong) of \(rounds), "
          + "\(times.isEmpty ? "-" : String(times[times.count / 2])), \(texts)")
      }
    }
    if loadFails {
      print("fallbacks: \(fallbacks)")
      if fallbacks != ["model_failed"] { failed = true }
    }
    if arguments[1] != "-" { try out.write(to: URL(fileURLWithPath: arguments[1])) }
    print("No audio input opened, no window shown, no event sent, nothing run.")
    // As the helper does: a decode may still run, and exit() would tear the engine down under it.
    fflush(stdout)
    _exit(failed ? 1 : 0)
  }
}
