import Foundation
import Testing
@testable import SWCFeatures
@testable import SWCSync

/// Opening and leaving sample data tells the app which model is on screen,
/// so Siri and the Apple Watch follow it.
@MainActor @Suite(.serialized) struct SampleModelSwitchTests {
  func model() -> AppModel {
    AppModel(engine: FixtureEngine(scenario: .empty), defaults: UserDefaults(suiteName: "sample-model-\(UUID().uuidString)")!)
  }

  @Test func openingSampleDataNamesItsModelAndSlowsTheVoiceTurn() {
    let own = model()
    let voice = VoiceTalk()
    var shown: [AppModel] = []
    let before = AppBootstrap.activeModelChanged
    defer { AppBootstrap.activeModelChanged = before }
    AppBootstrap.activeModelChanged = { shown.append($0) }

    let sample = AppBootstrap.makeSampleModel(beside: own)
    AppBootstrap.showSample(sample, voice: voice)
    #expect(shown.count == 1)
    #expect(shown.first === sample)
    #expect(voice.samplePace == .watchable)
    #expect(sample.engine is FixtureEngine)
    AppBootstrap.release(sample)
    AppBootstrap.release(own)
  }

  @Test func leavingSampleDataNamesTheOwnModelAndRestoresThePace() {
    let own = model()
    let voice = VoiceTalk()
    voice.samplePace = .watchable
    var shown: [AppModel] = []
    let before = AppBootstrap.activeModelChanged
    defer { AppBootstrap.activeModelChanged = before }
    AppBootstrap.activeModelChanged = { shown.append($0) }

    AppBootstrap.leaveSample(for: own, voice: voice)
    #expect(shown.count == 1)
    #expect(shown.first === own)
    #expect(voice.samplePace == .quick)
  }

  @Test func leavingStopsARunningSampleTurn() async {
    let engine = FixtureEngine(scenario: .default)
    engine.latency = .milliseconds(5)
    let sample = AppModel(engine: engine, defaults: UserDefaults(suiteName: "sample-model-\(UUID().uuidString)")!)
    for _ in 0..<200 where sample.isLoading { try? await Task.sleep(for: .milliseconds(5)) }
    let voice = VoiceTalk()
    var ended = 0
    var hooks = VoiceTalk.Hooks()
    hooks.ended = { ended += 1 }
    voice.hooks = hooks
    voice.samplePace = .watchable
    let turn = Task { await voice.talk(model: sample) }
    for _ in 0..<200 where !voice.isRunning { try? await Task.sleep(for: .milliseconds(5)) }
    #expect(voice.isRunning)
    let before = AppBootstrap.activeModelChanged
    defer { AppBootstrap.activeModelChanged = before }
    AppBootstrap.activeModelChanged = nil
    AppBootstrap.leaveSample(for: model(), voice: voice)
    #expect(!voice.isRunning, "The turn ends with the sample data, and its Live Activity with it")
    #expect(ended == 1)
    // The scripted microphone closes with the turn: nothing is heard or sent later.
    let clock = ContinuousClock()
    let stopped = clock.now
    let heard = await turn.value
    #expect(heard == "")
    #expect(clock.now - stopped < .seconds(2), "The 4 second listening wait ended with the turn")
    #expect(voice.phase == .ready)
    try? await Task.sleep(for: .milliseconds(300))
    #expect(engine.utterances.isEmpty && engine.spokenSends.isEmpty, "A stopped sample turn sends nothing")
    #expect(!voice.isRunning)
    #expect(ended == 1)
  }
}
