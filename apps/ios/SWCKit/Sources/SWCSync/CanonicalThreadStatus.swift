import Foundation

/// A thread's state in the desktop's words (`CANONICAL_THREAD_STATES` in
/// packages/client-runtime/src/state/threadStatusEngine.ts). Raw values are
/// the desktop's, so the shared cases compare them directly.
public enum CanonicalThreadState: String, Sendable, CaseIterable, Hashable {
  case needsYou = "needs_you"
  case working
  case waiting
  case failed
  case stopped
  case planned
  case paused
  case unknown
  case finished
  case resolved

  /// The group a project's thread list shows it under.
  public var group: CanonicalThreadGroup {
    CanonicalThreadGroup.ordered.first { $0.states.contains(self) }?.group ?? .unknown
  }

  /// The word a row and the thread's info sheet say for it.
  public var label: String {
    switch self {
    case .needsYou: "Needs you"
    case .working: "Working"
    case .waiting: "Waiting"
    case .failed: "Failed"
    case .stopped: "Stopped"
    case .planned: "Planned"
    case .paused: "Paused"
    case .unknown: "Unknown"
    case .finished: "Finished"
    case .resolved: "Resolved"
    }
  }
}

/// The groups a project's thread list is shown in. Raw values are the
/// desktop's group names (`CANONICAL_THREAD_GROUPS`).
public enum CanonicalThreadGroup: String, Sendable, CaseIterable, Hashable {
  case needsYou = "Needs you"
  case working = "Working"
  case waiting = "Waiting"
  case failed = "Failed"
  case stopped = "Stopped"
  case planned = "Planned"
  case unknown = "Unknown"
  case finished = "Finished"
  case resolved = "Resolved"

  public struct Entry: Sendable, Hashable {
    public let group: CanonicalThreadGroup
    public let heading: String
    public let states: [CanonicalThreadState]
  }

  /// The one place the phone writes down the group order, headings and
  /// states, as packages/shared/src/threadStatusGroups.json does for every
  /// app. Every view walks this list; nothing else may assume an order. A
  /// test fails when it differs from the shared file.
  public static let ordered: [Entry] = [
    Entry(group: .needsYou, heading: "Needs you", states: [.needsYou]),
    Entry(group: .working, heading: "Working", states: [.working]),
    Entry(group: .waiting, heading: "Waiting", states: [.waiting]),
    Entry(group: .failed, heading: "Failed", states: [.failed]),
    Entry(group: .stopped, heading: "Stopped", states: [.stopped]),
    Entry(group: .planned, heading: "Planned & paused", states: [.planned, .paused]),
    Entry(group: .unknown, heading: "Unknown & offline", states: [.unknown]),
    Entry(group: .finished, heading: "Finished, not resolved", states: [.finished]),
    Entry(group: .resolved, heading: "Resolved", states: [.resolved]),
  ]

  /// Groups a list keeps behind a toggle until opened.
  public static let foldedByDefault: Set<CanonicalThreadGroup> = [.resolved]

  /// Failures older than this many days fold behind one "N older" line.
  public static let failedFoldAfterDays = 7

  public var heading: String {
    Self.ordered.first { $0.group == self }?.heading ?? rawValue
  }

  public var isFoldedByDefault: Bool { Self.foldedByDefault.contains(self) }
}

/// Splits a Failed group into the failures shown as rows and the older ones
/// kept behind one "N older" line, as the desktop does (increment 1984).
public enum FailedFold {
  public struct Split<Row> {
    public var recent: [Row]
    public var older: [Row]
  }

  /// - Parameters:
  ///   - failedAt: When each row failed; nil when its time is unknown, and
  ///     such a row is always shown.
  ///   - searching: While searching every failure is a row.
  /// A failure exactly `days` old is still a row. Order is kept.
  public static func split<Row>(_ rows: [Row], failedAt: (Row) -> Date?, now: Date, searching: Bool = false, days: Int = CanonicalThreadGroup.failedFoldAfterDays) -> Split<Row> {
    guard !searching else { return Split(recent: rows, older: []) }
    let cutoff = now.addingTimeInterval(-Double(days) * 86_400)
    var recent: [Row] = []
    var older: [Row] = []
    for row in rows {
      if let at = failedAt(row), at < cutoff { older.append(row) } else { recent.append(row) }
    }
    return Split(recent: recent, older: older)
  }
}
