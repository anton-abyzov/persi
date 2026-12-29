import AVFoundation
import Foundation
import NaturalLanguage

/// Reads a reply aloud.
@MainActor
public protocol Speaking: AnyObject {
  /// The reply was read to its end.
  var onFinish: (() -> Void)? { get set }
  /// Reading was cut short. Never a reason to listen again by itself.
  var onStop: (() -> Void)? { get set }
  func speak(_ text: String, rate: SpeechRate)
  func stop()
}

public enum SpeechRate: String, CaseIterable, Identifiable, Sendable {
  case slower, normal, faster
  public var id: String { rawValue }

  public var label: String {
    switch self {
    case .slower: "Slower"
    case .normal: "Normal"
    case .faster: "Faster"
    }
  }

  public var value: Float {
    switch self {
    case .slower: AVSpeechUtteranceDefaultSpeechRate * 0.85
    case .normal: AVSpeechUtteranceDefaultSpeechRate
    case .faster: AVSpeechUtteranceDefaultSpeechRate * 1.15
    }
  }
}

/// The system voice, in the watch's language, and the computer's voice for a
/// reply the iPhone can fetch. The watch app hands in its link to the iPhone.
@MainActor
public final class SystemSpeaker: NSObject, Speaking, AVSpeechSynthesizerDelegate, AVAudioPlayerDelegate {
  public var onFinish: (() -> Void)?
  public var onStop: (() -> Void)?
  private let isReachable: @MainActor () -> Bool
  private let receive: @Sendable (Data) async -> Data
  // Replaced only by tests.
  var sleepUntil: @MainActor (ContinuousClock.Instant) async throws -> Void = { try await Task.sleep(until: $0, clock: .continuous) }
  var startPlayback: @MainActor (AVAudioPlayer) -> Bool = { $0.play() }
  var startSpeech: @MainActor (AVSpeechSynthesizer, AVSpeechUtterance) -> Void = { $0.speak($1) }
  private let synthesizer = AVSpeechSynthesizer()

  private var pending: UUID?
  private(set) var fetch: Task<Void, Never>?
  private(set) var timeout: Task<Void, Never>?
  private var player: AVAudioPlayer?
  private var activeUtterance: AVSpeechUtterance?
  private var failedPlayback: (text: String, rate: () -> SpeechRate?)?

  public func speakReply(_ text: String, request: WatchReplyAudioRequest, rate: @escaping () -> SpeechRate?) {
    cancelRemote()
    activeUtterance = nil
    synthesizer.stopSpeaking(at: .immediate)
    pending = request.transfer
    let deadline = ContinuousClock.now + .seconds(6)
    func settle(_ audio: Data?) {
      guard pending == request.transfer else { return }
      pending = nil
      timeout?.cancel()
      fetch?.cancel()
      timeout = nil
      fetch = nil
      // An earlier reply's audio session may still be open: close it too.
      guard let currentRate = rate() else { finished(toTheEnd: false); return }
      if let audio, ContinuousClock.now < deadline, let next = try? AVAudioPlayer(data: audio) {
        openAudio()
        next.delegate = self
        next.enableRate = true
        next.rate = currentRate.value / AVSpeechUtteranceDefaultSpeechRate
        if startPlayback(next) {
          player = next
          failedPlayback = (text, rate)
          return
        }
      }
      speak(text, rate: currentRate)
    }
    timeout = Task { [sleepUntil] in
      try? await sleepUntil(deadline)
      guard !Task.isCancelled else { return }
      settle(nil)
    }
    fetch = Task { [isReachable, receive] in
      var part = request
      var audio = Data()
      while !Task.isCancelled, ContinuousClock.now < deadline, isReachable() {
        guard let bytes = try? PropertyListEncoder().encode(part) else { break }
        let chunk = await receive(bytes)
        guard !Task.isCancelled, (2...WatchReplyAudioRequest.chunkBytes + 1).contains(chunk.count),
              let final = chunk.first, final <= 1 else { break }
        audio.append(chunk.dropFirst())
        if final == 1 { settle(audio); return }
        part.offset = audio.count
      }
      settle(nil)
    }
  }

  // Carry the reference for identity only. Retaining it until delivery prevents
  // a replacement player from reusing its address before this callback runs.
  private nonisolated struct PlayerReference: @unchecked Sendable {
    let player: AVAudioPlayer
  }

  public nonisolated func audioPlayerDidFinishPlaying(_ player: AVAudioPlayer, successfully flag: Bool) {
    let source = PlayerReference(player: player)
    Task { @MainActor in self.playerEnded(source.player, finished: flag) }
  }

  public nonisolated func audioPlayerDecodeErrorDidOccur(_ player: AVAudioPlayer, error: (any Error)?) {
    let source = PlayerReference(player: player)
    Task { @MainActor in self.playerEnded(source.player, finished: false) }
  }

  private func playerEnded(_ source: AVAudioPlayer, finished toEnd: Bool) {
    guard let player, player === source else { return }
    let fallback = failedPlayback
    self.player = nil
    failedPlayback = nil
    if !toEnd, let fallback, let rate = fallback.rate() {
      player.stop()
      speak(fallback.text, rate: rate)
    } else {
      finished(toTheEnd: toEnd)
    }
  }

  public init(isReachable: @escaping @MainActor () -> Bool, receive: @escaping @Sendable (Data) async -> Data) {
    self.isReachable = isReachable
    self.receive = receive
    super.init()
    synthesizer.delegate = self
  }

  public func speak(_ text: String, rate: SpeechRate) {
    cancelRemote()
    activeUtterance = nil
    synthesizer.stopSpeaking(at: .immediate)
    openAudio()
    let utterance = AVSpeechUtterance(string: text)
    utterance.rate = rate.value
    // A Russian reply in a Russian voice, whatever the watch's own language.
    if let language = Self.language(of: text), let voice = AVSpeechSynthesisVoice(language: language) {
      utterance.voice = voice
    }
    activeUtterance = utterance
    startSpeech(synthesizer, utterance)
  }

  private func cancelRemote() {
    pending = nil
    fetch?.cancel()
    timeout?.cancel()
    fetch = nil
    timeout = nil
    failedPlayback = nil
    player?.stop()
    player = nil
  }

  public func stop() {
    let wasSpeaking = pending != nil || player != nil || activeUtterance != nil
    cancelRemote()
    activeUtterance = nil
    synthesizer.stopSpeaking(at: .immediate)
    if wasSpeaking { finished(toTheEnd: false) }
  }

  /// The reply's language among the watch's own languages, English and
  /// Russian. Unconstrained, one short Russian word reads as Bulgarian.
  static func language(of text: String) -> String? {
    let recognizer = NLLanguageRecognizer()
    let own = Locale.preferredLanguages.compactMap { Locale(identifier: $0).language.languageCode?.identifier }.map(NLLanguage.init(rawValue:))
    recognizer.languageConstraints = Array(Set(own + [.english, .russian]))
    recognizer.processString(text)
    return recognizer.dominantLanguage?.rawValue
  }

  private nonisolated struct UtteranceReference: @unchecked Sendable {
    let utterance: AVSpeechUtterance
  }

  public nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didFinish utterance: AVSpeechUtterance) {
    let source = UtteranceReference(utterance: utterance)
    Task { @MainActor in self.localEnded(source, toEnd: true) }
  }

  public nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didCancel utterance: AVSpeechUtterance) {
    let source = UtteranceReference(utterance: utterance)
    Task { @MainActor in self.localEnded(source, toEnd: false) }
  }

  private func localEnded(_ source: UtteranceReference, toEnd: Bool) {
    guard activeUtterance === source.utterance else { return }
    activeUtterance = nil
    finished(toTheEnd: toEnd)
  }

  private func finished(toTheEnd: Bool = true) {
    closeAudio()
    if toTheEnd { onFinish?() } else { onStop?() }
  }

  private func openAudio() {
    #if !os(macOS)
    try? AVAudioSession.sharedInstance().setCategory(.playback, mode: .voicePrompt, options: [.duckOthers])
    try? AVAudioSession.sharedInstance().setActive(true)
    #endif
  }

  private func closeAudio() {
    #if !os(macOS)
    // A recording that began meanwhile owns the audio now: leave it open.
    if AVAudioSession.sharedInstance().category != .record {
      try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    }
    #endif
  }
}
