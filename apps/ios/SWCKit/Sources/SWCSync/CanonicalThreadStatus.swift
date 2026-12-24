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
    Entry(group: .failed, heading: "Failed", states: [.failed]),
    Entry(group: .working, heading: "Working", states: [.working]),
    Entry(group: .waiting, heading: "Waiting", states: [.waiting]),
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

/// The Failed group as a list draws it, as the desktop does
/// (`foldOlderFailures` in apps/web/src/studio/failedThreadFold.ts and the
/// Threads pane): failures up to 7 days old are rows, older ones wait behind
/// one "N older" line right under them. Presentation only.
public enum FailedFold {
  public struct Split<Row> {
    public var recent: [Row]
    public var older: [Row]
  }

  /// What the list draws for the Failed group.
  public struct Section<Row> {
    /// The heading's count: every failure, counted before the fold.
    public var total: Int
    /// The rows under the heading.
    public var rows: [Row]
    /// The failures behind the line, open or not.
    public var older: [Row]
    /// The "N older" line is drawn, right under `rows`.
    public var showsOlderLine: Bool
    /// The older failures drawn under the line: only while it is open.
    public var olderRows: [Row]
  }

  /// A failure exactly `days` old is still recent; one nothing dates
  /// (`failedAt` nil) is never folded.
  public static func isOlder(_ failedAt: Date?, now: Date, days: Int = CanonicalThreadGroup.failedFoldAfterDays) -> Bool {
    guard let failedAt else { return false }
    return now.timeIntervalSince(failedAt) > Double(days) * 86_400
  }

  /// - Parameter showAll: A search shows every failure as a row, with no line.
  /// Order is kept.
  public static func split<Row>(_ rows: [Row], failedAt: (Row) -> Date?, now: Date, showAll: Bool = false, days: Int = CanonicalThreadGroup.failedFoldAfterDays) -> Split<Row> {
    guard !showAll else { return Split(recent: rows, older: []) }
    var recent: [Row] = []
    var older: [Row] = []
    for row in rows {
      if isOlder(failedAt(row), now: now, days: days) { older.append(row) } else { recent.append(row) }
    }
    return Split(recent: recent, older: older)
  }

  /// - Parameters:
  ///   - showAll: A search: every failure is a row and no line is drawn.
  ///   - groupFolded: The Failed group itself is folded: only its heading
  ///     shows, and the line goes with its rows.
  ///   - olderOpen: The person opened the "N older" line; it starts folded.
  public static func section<Row>(_ rows: [Row], failedAt: (Row) -> Date?, now: Date, showAll: Bool = false, groupFolded: Bool = false, olderOpen: Bool = false) -> Section<Row> {
    let split = split(rows, failedAt: failedAt, now: now, showAll: showAll)
    let line = !groupFolded && !split.older.isEmpty
    return Section(
      total: rows.count,
      rows: groupFolded ? [] : split.recent,
      older: split.older,
      showsOlderLine: line,
      olderRows: line && olderOpen ? split.older : []
    )
  }
}
