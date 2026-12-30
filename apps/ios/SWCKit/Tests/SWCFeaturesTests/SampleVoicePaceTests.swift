import Foundation
import Testing
@testable import SWCFeatures
@testable import SWCSync

/// Sample data's scripted voice turn: quick for tests and captures, and slow
/// enough to watch, with its Live Activity, for a person exploring the app.
@MainActor @Suite struct SampleVoicePaceTests {
  func model() async -> AppModel {
    let engine = FixtureEngine(scenario: .default)
    engine.latency = .milliseconds(5)
    engine.streamDelay = .zero
    let model = AppModel(engine: engine, defaults: UserDefaults(suiteName: "sample-voice-\(UUID().uuidString)")!)
    for _ in 0..<200 where model.isLoading { try? await Task.sleep(for: .milliseconds(5)) }
    return model
  }

  @Test func theQuickPaceIsWhatTestsAndCapturesAlwaysHad() {
    #expect(VoiceTalk.SamplePace.quick.listening == .milliseconds(300))
    #expect(VoiceTalk.SamplePace.quick.speaking(String(repeating: "a", count: 500)) == .milliseconds(800))
    #expect(VoiceTalk().samplePace == .quick)
  }

  @Test func theWatchablePaceLeavesTimeToLockThePhone() {
    let pace = VoiceTalk.SamplePace.watchable
    #expect(pace.listening == .seconds(4))
    #expect(pace.speaking("") == .seconds(5), "A short reply still shows for a while")
    #expect(pace.speaking(String(repeating: "a", count: 100)) == .seconds(6))
    #expect(pace.speaking(String(repeating: "a", count: 5_000)) == .seconds(12), "A long reply never outlasts the background time")
  }

  @Test func aTurnOnSampleDataSaysSo() async {
    let talk = VoiceTalk()
    #expect(!talk.isSampleTurn, "No turn yet")
    _ = await talk.talk(model: await model())
    #expect(talk.isSampleTurn)
    await talk.waitUntilDone()
  }

  @Test func aTurnWithItsOwnListenerIsNotASampleTurn() async {
    let talk = VoiceTalk()
    talk.listener = { ScriptedListener(words: "status") }
    _ = await talk.talk(model: await model())
    #expect(!talk.isSampleTurn)
    await talk.waitUntilDone()
  }

  @Test func theScriptedMicrophoneWaitsAsLongAsAsked() async throws {
    let clock = ContinuousClock()
    let start = clock.now
    let heard = try await ScriptedListener(words: "hello", wait: .milliseconds(120)).listen(locale: Locale(identifier: "en_US"), hints: [])
    #expect(heard == "hello")
    #expect(clock.now - start >= .milliseconds(110))
  }

  @Test func theScriptedMicrophoneHearsNothingOnceStopped() async throws {
    let listener = ScriptedListener(words: "hello", wait: .seconds(4))
    let clock = ContinuousClock()
    let start = clock.now
    let heard = Task { try await listener.listen(locale: Locale(identifier: "en_US"), hints: []) }
    try await Task.sleep(for: .milliseconds(50))
    listener.cancel()
    #expect(try await heard.value == "")
    #expect(clock.now - start < .seconds(2))
    // Stopping one turn does not close the next.
    let next = ScriptedListener(words: "again", wait: .milliseconds(20))
    next.cancel()
    #expect(try await next.listen(locale: Locale(identifier: "en_US"), hints: []) == "again")
  }

  @Test func theSilentVoiceFinishesAfterItsPace() async {
    let speaker = QuietSpeaker(pace: .quick)
    var finished = false
    speaker.onFinish = { finished = true }
    speaker.speak("Done.")
    for _ in 0..<400 where !finished { try? await Task.sleep(for: .milliseconds(5)) }
    #expect(finished)
  }
}
