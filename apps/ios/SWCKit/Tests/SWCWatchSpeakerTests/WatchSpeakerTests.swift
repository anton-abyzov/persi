import AVFoundation
import Foundation
import Testing
@testable import SWCWatchCore

/// The watch's own playback of a reply (1707 AC-02). Real players and
/// utterances, but no sound: starting them is recorded instead.
@MainActor @Suite struct WatchSpeakerTests {
  /// Holds a caller until the test opens it.
  @MainActor final class Gate {
    private var isOpen = false
    private var waiting: CheckedContinuation<Void, Never>?
    func wait() async { if !isOpen { await withCheckedContinuation { waiting = $0 } } }
    func open() { isOpen = true; waiting?.resume(); waiting = nil }
  }

  /// One speaker with its iPhone, its clock and its sound under the test's control.
  @MainActor final class Bench {
    var reachable = true
    /// The iPhone's answer to each request, in order.
    var answers: [Data] = []
    var offsets: [Int] = []
    /// The iPhone was asked.
    let asked = Gate()
    /// The iPhone answers; open unless the test holds the answer.
    let answered = Gate()
    /// The six seconds are over.
    let timeIsUp = Gate()
    var deadline: ContinuousClock.Instant?
    var players: [AVAudioPlayer] = []
    var starts = true
    var utterances: [AVSpeechUtterance] = []
    var finishes = 0
    var stops = 0
    private(set) var speaker: SystemSpeaker!
    private var fetch: Task<Void, Never>?
    private var timeout: Task<Void, Never>?

    init(holdsAnswer: Bool = false) {
      if !holdsAnswer { answered.open() }
      speaker = SystemSpeaker(isReachable: { self.reachable }, receive: { await self.answer($0) })
      speaker.sleepUntil = { self.deadline = $0; await self.timeIsUp.wait() }
      speaker.startPlayback = { self.players.append($0); return self.starts }
      speaker.startSpeech = { self.utterances.append($1) }
      speaker.onFinish = { self.finishes += 1 }
      speaker.onStop = { self.stops += 1 }
    }

    private func answer(_ request: Data) async -> Data {
      offsets.append((try? PropertyListDecoder().decode(WatchReplyAudioRequest.self, from: request))?.offset ?? -1)
      asked.open()
      await answered.wait()
      return answers.isEmpty ? Data() : answers.removeFirst()
    }

    func speak(rate: @escaping () -> SpeechRate?) {
      let target = WatchTarget(kind: .project, environmentId: "mac", itemId: "persi")
      speaker.speakReply("reply", request: .init(target: target, replyId: "a1", utteranceId: "u1", question: nil), rate: rate)
      (fetch, timeout) = (speaker.fetch, speaker.timeout)
    }

    /// The iPhone's answer, handled to its end.
    func answerEnds() async { answered.open(); await fetch?.value }
    /// The six seconds, handled to their end.
    func timeEnds() async { timeIsUp.open(); await timeout?.value }
    /// The player's callbacks sent so far, handled on the main actor in order.
    func callbacksEnd() async { await Task { @MainActor in }.value }
  }

  /// 100 ms of silence: a mono 8 kHz PCM WAV, in memory.
  static let audio: Data = {
    var data = Data("RIFF".utf8)
    func append<T: FixedWidthInteger>(_ number: T) { withUnsafeBytes(of: number.littleEndian) { data.append(contentsOf: $0) } }
    append(UInt32(1636)); data.append(contentsOf: "WAVEfmt ".utf8)
    append(UInt32(16)); append(UInt16(1)); append(UInt16(1)); append(UInt32(8000)); append(UInt32(16000)); append(UInt16(2)); append(UInt16(16))
    data.append(contentsOf: "data".utf8); append(UInt32(1600)); data.append(Data(count: 1600))
    return data
  }()

  @Test(arguments: [(SpeechRate.slower, Float(0.85)), (.normal, 1), (.faster, 1.15)])
  func playsTheComputersAudioAtTheChosenSpeed(rate: SpeechRate, speed: Float) async {
    let bench = Bench()
    bench.answers = [Data([0]) + Self.audio.prefix(1000), Data([1]) + Self.audio.dropFirst(1000)]
    bench.speak { rate }
    await bench.answerEnds()
    await bench.timeEnds()
    #expect(bench.offsets == [0, 1000])
    #expect(bench.players.count == 1)
    if let player = bench.players.first {
      #expect(player.data == Self.audio)
      #expect(player.enableRate)
      #expect(abs(player.rate - speed) < 0.001)
      bench.speaker.audioPlayerDidFinishPlaying(player, successfully: true)
      await bench.callbacksEnd()
    }
    #expect(bench.utterances.isEmpty)
    #expect(bench.finishes == 1 && bench.stops == 0)
  }

  @Test func fallsBackOnceAfterSixSecondsAndIgnoresALateAnswer() async {
    let bench = Bench(holdsAnswer: true)
    bench.answers = [Data([1]) + Self.audio]
    let before = ContinuousClock.now
    bench.speak { .faster }
    let after = ContinuousClock.now
    await bench.asked.wait()
    #expect(bench.utterances.isEmpty)
    await bench.timeEnds()
    #expect(bench.deadline.map { $0 >= before + .seconds(6) && $0 <= after + .seconds(6) } == true)
    #expect(bench.utterances.map(\.speechString) == ["reply"])
    #expect(bench.utterances.first?.rate == SpeechRate.faster.value)
    await bench.answerEnds()
    #expect(bench.utterances.count == 1)
    #expect(bench.players.isEmpty)
  }

  enum Failure: CaseIterable { case unreachable, declined, undecodable, refusedToStart, brokeWhilePlaying }

  @Test(arguments: Failure.allCases)
  func fallsBackOnceWhenTheAudioCannotBePlayed(failure: Failure) async {
    let bench = Bench()
    bench.reachable = failure != .unreachable
    bench.starts = failure != .refusedToStart
    // The iPhone declines with an empty answer, for example while it is locked.
    bench.answers = [failure == .declined ? Data() : Data([1]) + (failure == .undecodable ? Data("noise".utf8) : Self.audio)]
    bench.speak { .slower }
    await bench.answerEnds()
    if failure == .brokeWhilePlaying, let player = bench.players.first {
      #expect(bench.utterances.isEmpty)
      bench.speaker.audioPlayerDecodeErrorDidOccur(player, error: nil)
      bench.speaker.audioPlayerDidFinishPlaying(player, successfully: false)
      await bench.callbacksEnd()
    }
    // The six seconds end after the fallback already speaks.
    await bench.timeEnds()
    #expect(bench.utterances.map(\.speechString) == ["reply"])
    #expect(bench.utterances.first?.rate == SpeechRate.slower.value)
  }

  /// "Speak replies" turned off, or the chat left, while the audio is on its way.
  @Test(arguments: [true, false])
  func staysSilentWhenMutedMeanwhile(audioArrives: Bool) async {
    let bench = Bench(holdsAnswer: true)
    bench.answers = [Data([1]) + Self.audio]
    var rate: SpeechRate? = .normal
    bench.speak { rate }
    await bench.asked.wait()
    rate = nil
    if audioArrives { await bench.answerEnds(); await bench.timeEnds() } else { await bench.timeEnds(); await bench.answerEnds() }
    #expect(bench.players.isEmpty && bench.utterances.isEmpty)
    #expect(bench.stops == 1 && bench.finishes == 0)
  }
}
