import Foundation

/// The rules that keep the Watch and its iPhone quiet when nobody looks (1870),
/// apart from any view or WatchConnectivity call so they can be tested.

/// When the session mark may move.
public enum WatchMotion {
  /// True when the mark must ask for no timed frames. Only speech, listening
  /// and the thinking cursor move, and only with the app in front and the wrist up.
  public static func isStill(_ phase: SessionPhase, inFront: Bool, reduceMotion: Bool = false, frozen: Bool = false) -> Bool {
    guard inFront, !reduceMotion, !frozen else { return true }
    switch phase {
    case .ready, .heard, .needsYou: return true
    case .listening, .thinking, .talking: return false
    }
  }

  /// The mark's 0 to 1 loudness for a microphone reading in decibels. Nil when
  /// nobody can see it: a new level redraws the mark even while its timer is paused.
  public static func level(power: Float, seen: Bool) -> Double? {
    seen ? Double(max(0, min(1, (power + 50) / 40))) : nil
  }
}

/// How the Watch looks for a reply whose push got lost.
public enum WatchReplyFallback {
  /// How long the iPhone keeps its connections up after a Watch message.
  public static let phoneWindow: Duration = .seconds(25)
  /// The first check still finds a missing run at 20 s. Later checks let the
  /// phone's window close in between. Ten minutes in all.
  public static let waits: [Duration] = [.seconds(20), .seconds(40)] + Array(repeating: .seconds(60), count: 9)
}

/// When the iPhone hands its lists to a Watch it cannot reach right now.
public enum WatchContextPace {
  public static let window: Duration = .seconds(30)

  /// How long to hold `new` back, zero for at once, nil when the Watch already
  /// has it. `elapsed` is the time since `old` was handed over.
  public static func wait(from old: WatchSnapshot?, to new: WatchSnapshot, elapsed: Duration?) -> Duration? {
    guard let old else { return .zero }
    if old == new { return nil }
    guard let elapsed, elapsed < window,
          old.needsYou.map(\.target) == new.needsYou.map(\.target),
          old.machinesOnline == new.machinesOnline, old.machinesTotal == new.machinesTotal,
          old.signedOut == new.signedOut, old.isLoading == new.isLoading,
          old.sample == new.sample
    else { return .zero }
    return window - elapsed
  }
}
