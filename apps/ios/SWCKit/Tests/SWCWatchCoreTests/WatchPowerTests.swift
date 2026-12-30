import Foundation
import Testing
@testable import SWCWatchCore

/// The quiet rules of 1870: AC-01 for the mark, AC-05 for lists and lost replies.
@Suite struct WatchPowerTests {
  static let phases: [SessionPhase] = [.ready, .listening, .heard, .thinking, .talking, .needsYou]

  @Test func nothingMovesUnlessThePersonIsLooking() {
    for phase in Self.phases {
      #expect(WatchMotion.isStill(phase, inFront: false), "\(phase) asks for frames while dimmed or inactive")
      #expect(WatchMotion.isStill(phase, inFront: true, reduceMotion: true))
      #expect(WatchMotion.isStill(phase, inFront: true, frozen: true))
    }
  }

  @Test func onlySpeechListeningAndThinkingMoveInFront() {
    #expect(Self.phases.filter { !WatchMotion.isStill($0, inFront: true) } == [.listening, .thinking, .talking])
  }

  @Test func theLevelFollowsTheVoiceOnlyWhileItIsSeen() {
    #expect(WatchMotion.level(power: -80, seen: true) == 0)
    #expect(WatchMotion.level(power: -30, seen: true) == 0.5)
    #expect(WatchMotion.level(power: 0, seen: true) == 1)
    #expect(WatchMotion.level(power: -30, seen: false) == nil)
  }

  @Test func lostRepliesAreCheckedForTenMinutesOutsideThePhonesWindow() {
    let waits = WatchReplyFallback.waits
    #expect(waits.first == .seconds(20))
    #expect(waits.dropFirst().allSatisfy { $0 > WatchReplyFallback.phoneWindow })
    #expect(WatchReplyFallback.phoneWindow == .seconds(25))
    #expect(waits.reduce(.zero, +) == .seconds(600))
  }

  @Test func aSwitchToOrFromSampleDataGoesAtOnce() {
    let real = WatchSnapshot(machinesOnline: 1, machinesTotal: 2)
    var sample = real
    sample.sample = true
    #expect(WatchContextPace.wait(from: real, to: sample, elapsed: .seconds(1)) == .zero)
    #expect(WatchContextPace.wait(from: sample, to: real, elapsed: .seconds(1)) == .zero)
  }

  @Test func ordinaryListChangesWaitForTheRestOfTheWindow() {
    let old = WatchSnapshot(machinesOnline: 1, machinesTotal: 2)
    var new = old
    new.voiceId = "sarah"
    #expect(WatchContextPace.window == .seconds(30))
    #expect(WatchContextPace.wait(from: old, to: new, elapsed: .seconds(10)) == .seconds(20))
    #expect(WatchContextPace.wait(from: old, to: new, elapsed: .seconds(30)) == .zero)
    #expect(WatchContextPace.wait(from: old, to: old, elapsed: .seconds(90)) == nil)
    #expect(WatchContextPace.wait(from: nil, to: new, elapsed: nil) == .zero)
    // A failed hand-over clears its time, so the next change goes at once.
    #expect(WatchContextPace.wait(from: old, to: new, elapsed: nil) == .zero)
  }

  @Test func whatThePersonMustActOnNeverWaits() {
    let old = WatchSnapshot(machinesOnline: 1, machinesTotal: 2)
    let waiting = WatchThread(target: WatchTarget(kind: .thread, environmentId: "m1", itemId: "t1"), title: "Deploy", subtitle: "Shop · m1", needsYou: true, working: false, updatedAt: .distantPast)
    let changes: [(inout WatchSnapshot) -> Void] = [
      { $0.needsYou = [waiting] }, { $0.machinesOnline = 0 }, { $0.machinesTotal = 3 },
      { $0.signedOut = true }, { $0.isLoading = true },
    ]
    for change in changes {
      var new = old
      change(&new)
      #expect(WatchContextPace.wait(from: old, to: new, elapsed: .seconds(1)) == .zero)
    }
  }
}
