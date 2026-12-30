import ActivityKit
import Foundation
import SWCFeatures
import SWCWatchCore
import UIKit

/// Around each voice turn: the Live Activity while the turn runs, and the
/// engine hold that keeps machine connections up in the background.
@MainActor
enum VoiceTurnActivity {
  private static var activity: Activity<VoiceTurnAttributes>?
  /// Background time for a sample-data turn. It plays no sound, so without
  /// this the app is suspended a few seconds after the person goes Home, and
  /// the turn's Live Activity would never end.
  private static var sampleTask: UIBackgroundTaskIdentifier = .invalid
  /// When a sample turn's Live Activity counts as out of date, should the app
  /// be suspended anyway before the turn ends.
  private static var staleDate: Date?
  static let sampleStaleAfter: TimeInterval = 45

  static func install() {
    var hooks = VoiceTalk.Hooks()
    hooks.began = { began() }
    hooks.phase = { phase, _ in update(phase) }
    hooks.ended = { ended() }
    VoiceTalk.shared.hooks = hooks
  }

  private static func began() {
    // Locked, the full session's logins are unreadable: waking its machine
    // connections only stalls them. The turn opens its own voice-only one.
    if VoiceTalk.shared.holdsEngine { EngineHolds.shared.hold("voice") }
    staleDate = nil
    if VoiceTalk.shared.isSampleTurn {
      staleDate = Date().addingTimeInterval(sampleStaleAfter)
      holdSampleTime()
    }
    guard activity == nil, ActivityAuthorizationInfo().areActivitiesEnabled else { return }
    let state = VoiceTurnAttributes.ContentState(phase: SessionPhase.listening.label, listening: true)
    activity = try? Activity.request(attributes: VoiceTurnAttributes(title: "Persi"), content: .init(state: state, staleDate: staleDate))
  }

  private static func holdSampleTime() {
    guard sampleTask == .invalid else { return }
    sampleTask = UIApplication.shared.beginBackgroundTask(withName: "sample-voice") {
      // Out of time: end the turn, and its Live Activity with it.
      MainActor.assumeIsolated {
        VoiceTalk.shared.stop()
        releaseSampleTime()
      }
    }
  }

  private static func releaseSampleTime() {
    guard sampleTask != .invalid else { return }
    UIApplication.shared.endBackgroundTask(sampleTask)
    sampleTask = .invalid
  }

  private static func update(_ phase: SessionPhase) {
    // ActivityKit's handle is safe to use from any thread.
    guard let current = activity else { return }
    // A sample turn started again over its reply: its time starts again too.
    if staleDate != nil, phase == .listening { staleDate = Date().addingTimeInterval(sampleStaleAfter) }
    nonisolated(unsafe) let activity = current
    let state = VoiceTurnAttributes.ContentState(phase: phase.label, listening: phase == .listening)
    let stale = staleDate
    Task { await activity.update(.init(state: state, staleDate: stale)) }
  }

  private static func ended() {
    // A no-op when the turn began locked and took no hold.
    EngineHolds.shared.release("voice")
    staleDate = nil
    guard let current = activity else { releaseSampleTime(); return }
    self.activity = nil
    nonisolated(unsafe) let activity = current
    Task {
      await activity.end(nil, dismissalPolicy: .immediate)
      // The background time goes only once the Live Activity is gone.
      // A turn that began meanwhile keeps it.
      await MainActor.run { if !VoiceTalk.shared.isRunning { releaseSampleTime() } }
    }
  }
}
