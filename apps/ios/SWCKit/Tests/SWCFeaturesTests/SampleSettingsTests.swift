import Foundation
import Testing
@testable import SWCFeatures
import SWCSync

/// Which voice and dictation services Settings names, on sample data and on real machines.
@MainActor
@Suite("Sample settings")
struct SampleSettingsTests {
  @Test func onlyRealMachinesAndTheProviderSamplesNameServices() {
    #expect(!SampleDataMode.hidesServices(in: nil), "Real machines keep every row")
    let named = FixtureScenario.allCases.filter { !SampleDataMode.hidesServices(in: $0) }
    #expect(named == [.streaming, .providers], "Sample mode and the store screenshots name no service")
  }

  @Test func exploringSampleDataHidesServices() {
    let empty = AppModel(engine: FixtureEngine(scenario: .empty))
    let sample = AppBootstrap.makeSampleModel(beside: empty)
    defer {
      AppBootstrap.release(sample)
      AppBootstrap.release(empty)
    }
    #expect(sample.hidesServices)
    #expect(!AppModel(engine: FixtureEngine(scenario: .providers)).hidesServices)
  }

  @Test func theDictationLineKeepsItsRealText() {
    #expect(SampleDataMode.dictationFooter(noun: "iPhone", hidesServices: false) == "Tap the mic in any chat. Words appear in the message unsent. Recognition stays on this iPhone when your language allows. Keyboard dictation, Wispr Flow included, works too.")
    #expect(SampleDataMode.dictationFooter(noun: "iPhone", hidesServices: true) == "Tap the mic in any chat. Words appear in the message unsent. Recognition stays on this iPhone when your language allows. Keyboard dictation works too.")
  }
}
