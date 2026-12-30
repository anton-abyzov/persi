import AVFoundation
import Foundation
import Testing
import SWCSync
import SWCWire
@testable import SWCVoice

@MainActor @Suite struct ComputerVoiceSpeakerTests {
  final class Local: VoiceSpeaking {
    var onFinish: (() -> Void)?
    var onStop: (() -> Void)?
    var words: [String] = []
    func speak(_ text: String) { words.append(text); onFinish?() }
    func stop() {}
  }

  final class Rpc: VoiceRpc {
    var provider = "elevenlabs"
    var key = "••••••"
    var methods: [String] = []
    /// Runs while the computer reads its settings.
    var duringSettings: (@MainActor () -> Void)?
    func call(_ method: String, _ payload: JSONValue) async throws -> JSONValue {
      methods.append(method)
      if method == "server.getSettings" { duringSettings?() }
      switch method {
      case "server.getSettings": return .object(["voice": .object(["provider": .string(provider), "elevenLabsApiKey": .string(key)])])
      case "voice.synthesize": return .object(["audio": .string("YWJj")])
      default: throw CancellationError()
      }
    }
    func stream(_ method: String, _ payload: JSONValue) async throws -> AsyncThrowingStream<JSONValue, Error> { throw CancellationError() }
  }

  @Test func selectsComputerOnlyWithKeyAndFullSession() async throws {
    let rpc = Rpc()
    #expect(try await ComputerVoiceSpeaker.audio(for: "hello", rpc: rpc, allowed: { true }, unlocked: { false }) == nil)
    #expect(rpc.methods.isEmpty)
    #expect(try await ComputerVoiceSpeaker.audio(for: "hello", rpc: rpc, allowed: { true }, unlocked: { true }) == Data("abc".utf8))
    rpc.provider = "local"
    #expect(try await ComputerVoiceSpeaker.audio(for: "hello", rpc: rpc, allowed: { true }, unlocked: { true }) == nil)
    rpc.key = ""
    rpc.provider = "elevenlabs"
    #expect(try await ComputerVoiceSpeaker.audio(for: "hello", rpc: rpc, allowed: { true }, unlocked: { true }) == nil)
    #expect(rpc.methods.filter { $0 == "voice.synthesize" }.count == 1)
  }

  /// 2128: the check runs before the computer is contacted, so it holds for a
  /// Watch chat on any computer, whatever that computer's own setting says.
  @Test func withoutThisPhonesSwitchTheComputerIsNeverCalled() async throws {
    let rpc = Rpc()
    #expect(try await ComputerVoiceSpeaker.audio(for: "hello", rpc: rpc, allowed: { false }, unlocked: { true }) == nil)
    #expect(rpc.methods.isEmpty, "Not even its settings are read")
  }

  @Test func turningTheSwitchOffWhileSettingsAreReadSendsNoText() async throws {
    let rpc = Rpc()
    var allowed = true
    rpc.duringSettings = { allowed = false }
    #expect(try await ComputerVoiceSpeaker.audio(for: "hello", rpc: rpc, allowed: { allowed }, unlocked: { true }) == nil)
    #expect(rpc.methods == ["server.getSettings"])
  }

  @Test func errorFallsBackOnce() async {
    let local = Local()
    let speaker = ComputerVoiceSpeaker(makeFallback: { local }) { _ in throw CancellationError() }
    await withCheckedContinuation { done in
      speaker.onFinish = { done.resume() }
      speaker.speak("reply")
    }
    #expect(local.words == ["reply"])
  }

  // A 100 ms mono PCM WAV at 8 kHz. Keep it silent and entirely in memory.
  private static var silence: Data {
    var data = Data("RIFF".utf8)
    func append<T: FixedWidthInteger>(_ number: T) {
      withUnsafeBytes(of: number.littleEndian) { data.append(contentsOf: $0) }
    }
    append(UInt32(1636))
    data.append(contentsOf: "WAVEfmt ".utf8)
    append(UInt32(16))
    append(UInt16(1))
    append(UInt16(1))
    append(UInt32(8000))
    append(UInt32(16000))
    append(UInt16(2))
    append(UInt16(16))
    data.append(contentsOf: "data".utf8)
    append(UInt32(1600))
    data.append(Data(count: 1600))
    return data
  }

  @Test func playableAudioFinishesOnceWithoutSpeakingLocally() async {
    let local = Local()
    let speaker = ComputerVoiceSpeaker(makeFallback: { local }) { _ in Self.silence }
    var stops = 0
    speaker.onStop = { stops += 1 }
    await withCheckedContinuation { done in
      speaker.onFinish = { done.resume() }
      speaker.speak("reply")
    }
    speaker.stop()
    #expect(stops == 0)
    #expect(local.words.isEmpty)
  }

  @Test func invalidAudioFallsBackToTheSameReply() async {
    let local = Local()
    let speaker = ComputerVoiceSpeaker(makeFallback: { local }) { _ in Data("invalid".utf8) }
    await withCheckedContinuation { done in
      speaker.onFinish = { done.resume() }
      speaker.speak("reply")
    }
    #expect(local.words == ["reply"])
  }

  @Test(arguments: [true, false])
  func playbackStartOrDelegateFailureFallsBackOnce(started: Bool) async {
    let local = Local()
    let speaker = ComputerVoiceSpeaker(makeFallback: { local }) { _ in Self.silence }
    speaker.startPlayback = { [weak speaker] player in
      if started {
        speaker?.audioPlayerDecodeErrorDidOccur(player, error: nil)
        speaker?.audioPlayerDidFinishPlaying(player, successfully: false)
      }
      return started
    }
    await withCheckedContinuation { done in
      speaker.onFinish = { done.resume() }
      speaker.speak("reply")
    }
    await Task.yield()
    #expect(local.words == ["reply"])
  }

  @Test func stoppingAnUncooperativeFetchSuppressesItsLateResult() async {
    let local = Local()
    var delayed: CheckedContinuation<Data?, Never>?
    var started: CheckedContinuation<Void, Never>?
    var stops = 0
    var finishes = 0
    let speaker = ComputerVoiceSpeaker(makeFallback: { local }) { _ in
      await withCheckedContinuation {
        delayed = $0
        started?.resume()
      }
    }
    speaker.onStop = { stops += 1 }
    speaker.onFinish = { finishes += 1 }
    await withCheckedContinuation {
      started = $0
      speaker.speak("interrupted")
    }
    speaker.stop()
    delayed?.resume(returning: Data("invalid".utf8))
    await Task.yield()
    #expect(local.words.isEmpty)
    #expect(stops == 1)
    #expect(finishes == 0)
  }

  @Test func lateResponseAfterTimeoutCannotSpeakAgain() async {
    let local = Local()
    var delayed: CheckedContinuation<Data?, Never>?
    let speaker = ComputerVoiceSpeaker(timeout: .milliseconds(5), makeFallback: { local }) { _ in
      await withCheckedContinuation { delayed = $0 }
    }
    await withCheckedContinuation { done in
      speaker.onFinish = { done.resume() }
      speaker.speak("reply")
    }
    delayed?.resume(returning: nil)
    await Task.yield()
    #expect(local.words == ["reply"])
  }

  /// A voice that keeps speaking, as the system voice does for a real reply.
  final class Speaking: VoiceSpeaking {
    var onFinish: (() -> Void)?
    var onStop: (() -> Void)?
    var words: [String] = []
    var onSpeak: (() -> Void)?
    func speak(_ text: String) { words.append(text); onSpeak?() }
    func stop() {}
  }

  /// A sleep that has already ended returns normally when cancelled: the timer
  /// resumes only after the answer has settled the request.
  @Test func answerThatBeatsAnAlreadyWokenTimerSpeaksOnce() async {
    let local = Speaking()
    var answer: CheckedContinuation<Data?, Never>?
    var wake: CheckedContinuation<Void, Never>?
    var timerEnded = false
    let speaker = ComputerVoiceSpeaker(makeFallback: { local }) { _ in
      await withCheckedContinuation { answer = $0 }
    }
    speaker.sleepUntil = { _ in
      await withCheckedContinuation { wake = $0 }
      timerEnded = true
    }
    speaker.speak("reply")
    while answer == nil || wake == nil { await Task.yield() }
    await withCheckedContinuation { spoken in
      local.onSpeak = { local.onSpeak = nil; spoken.resume() }
      answer?.resume(returning: nil)
    }
    wake?.resume()
    while !timerEnded { await Task.yield() }
    await Task.yield()
    #expect(local.words == ["reply"])
  }
}
