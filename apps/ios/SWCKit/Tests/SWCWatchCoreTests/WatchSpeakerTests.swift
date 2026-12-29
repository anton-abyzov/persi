import AVFoundation
import Foundation
import Testing
@testable import SWCWatchCore

/// The watch's own playback of a reply (1707 AC-02). Real players and
/// utterances, but no sound: starting them is recorded instead.
@MainActor @Suite struct WatchSpeakerTests {
  /// One speaker with its iPhone, its clock and its sound under the test's control.
  @MainActor final class Bench {
    var reachable = true
    /// The iPhone's answer to each request, in order.
    var answers: [Data] = []
    var offsets: [Int] = []
    /// Set to leave the iPhone's answer open until `answerLate`.
    var holdsAnswer = false
    var held: CheckedContinuation<Data, Never>?
    var deadline: ContinuousClock.Instant?
    var wake: CheckedContinuation<Void, Never>?
    var players: [AVAudioPlayer] = []
    var starts = true
    var utterances: [AVSpeechUtterance] = []
    var finishes = 0
    var stops = 0
    private(set) var speaker: SystemSpeaker!

    init() {
      speaker = SystemSpeaker(isReachable: { [unowned self] in reachable }, receive: { [unowned self] in await answer($0) })
      speaker.sleepUntil = { [unowned self] in deadline = $0; await withCheckedContinuation { wake = $0 } }
      speaker.startPlayback = { [unowned self] in players.append($0); return starts }
      speaker.startSpeech = { [unowned self] in utterances.append($1) }
      speaker.onFinish = { [unowned self] in finishes += 1 }
      speaker.onStop = { [unowned self] in stops += 1 }
    }

    private func answer(_ request: Data) async -> Data {
      offsets.append((try? PropertyListDecoder().decode(WatchReplyAudioRequest.self, from: request))?.offset ?? -1)
      if holdsAnswer { return await withCheckedContinuation { held = $0 } }
      return answers.isEmpty ? Data() : answers.removeFirst()
    }

    func speak(rate: @escaping () -> SpeechRate?) {
      let target = WatchTarget(kind: .project, environmentId: "mac", itemId: "persi")
      speaker.speakReply("reply", request: .init(target: target, replyId: "a1", utteranceId: "u1", question: nil), rate: rate)
    }

    func wait(_ condition: () -> Bool) async {
      for _ in 0..<2_000 where !condition() { await Task.yield() }
    }

    /// Lets everything already due on the main actor run.
    func settle() async { for _ in 0..<50 { await Task.yield() } }

    /// Ends the open sleep and answer, so no task outlives the test.
    func close() async {
      wake?.resume(); wake = nil
      held?.resume(returning: Data()); held = nil
      await settle()
    }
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
  func playsTheComputersAudioAtTheChosenSpeed(rate: SpeechRate, speed: Float) async throws {
    let bench = Bench()
    bench.answers = [Data([0]) + Self.audio.prefix(1000), Data([1]) + Self.audio.dropFirst(1000)]
    bench.speak { rate }
    await bench.wait { !bench.players.isEmpty }
    let player = try #require(bench.players.first)
    #expect(player.data == Self.audio)
    #expect(bench.offsets == [0, 1000])
    #expect(player.enableRate)
    #expect(abs(player.rate - speed) < 0.001)
    bench.speaker.audioPlayerDidFinishPlaying(player, successfully: true)
    await bench.wait { bench.finishes == 1 }
    await bench.close()
    #expect(bench.players.count == 1)
    #expect(bench.utterances.isEmpty)
    #expect(bench.finishes == 1 && bench.stops == 0)
  }

  @Test func fallsBackOnceAfterSixSecondsAndIgnoresALateAnswer() async throws {
    let bench = Bench()
    bench.holdsAnswer = true
    let before = ContinuousClock.now
    bench.speak { .faster }
    let after = ContinuousClock.now
    await bench.wait { bench.held != nil && bench.wake != nil }
    let deadline = try #require(bench.deadline)
    #expect(deadline >= before + .seconds(6) && deadline <= after + .seconds(6))
    #expect(bench.utterances.isEmpty)
    bench.wake?.resume(); bench.wake = nil
    await bench.wait { !bench.utterances.isEmpty }
    bench.held?.resume(returning: Data([1]) + Self.audio); bench.held = nil
    await bench.settle()
    #expect(bench.utterances.map(\.speechString) == ["reply"])
    #expect(bench.utterances.first?.rate == SpeechRate.faster.value)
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
    if failure == .brokeWhilePlaying {
      await bench.wait { !bench.players.isEmpty }
      if let player = bench.players.first {
        bench.speaker.audioPlayerDecodeErrorDidOccur(player, error: nil)
        bench.speaker.audioPlayerDidFinishPlaying(player, successfully: false)
      }
    }
    await bench.wait { !bench.utterances.isEmpty }
    // The six seconds end after the fallback already speaks.
    await bench.close()
    #expect(bench.utterances.map(\.speechString) == ["reply"])
    #expect(bench.utterances.first?.rate == SpeechRate.slower.value)
  }

  /// "Speak replies" turned off, or the chat left, while the audio is on its way.
  @Test(arguments: [true, false])
  func staysSilentWhenMutedMeanwhile(audioArrives: Bool) async {
    let bench = Bench()
    bench.holdsAnswer = true
    var rate: SpeechRate? = .normal
    bench.speak { rate }
    await bench.wait { bench.held != nil && bench.wake != nil }
    rate = nil
    if audioArrives { bench.held?.resume(returning: Data([1]) + Self.audio); bench.held = nil } else { bench.wake?.resume(); bench.wake = nil }
    await bench.wait { bench.stops == 1 }
    await bench.close()
    #expect(bench.players.isEmpty && bench.utterances.isEmpty)
    #expect(bench.stops == 1 && bench.finishes == 0)
  }
}
