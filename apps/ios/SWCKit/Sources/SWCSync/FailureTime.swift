import Foundation
import SWCWire

/// When a thread listed under Failed failed, as the desktop's fold of old
/// failures dates it (`failureTimeMs` and `failureTimeResolver` in
/// apps/web/src/studio/failedThreadFold.ts). Nil when nothing dates it, and
/// such a failure is never folded.
struct FailureTime {
  /// Live subagents by parent id: a fork, or a thread put away, dates nothing.
  private let children: [String: [StatusShell]]
  private let shells: [String: StatusShell]

  init(shells: [String: StatusShell], order: [StatusShell]) {
    self.shells = shells
    var children: [String: [StatusShell]] = [:]
    for shell in order {
      guard let parent = shell.shell.lineage.parentThreadId, shell.shell.isSubagent, !Self.putAway(shell) else { continue }
      children[parent, default: []].append(shell)
    }
    self.children = children
  }

  private static func putAway(_ shell: StatusShell) -> Bool {
    shell.isArchived || shell.isDeleted || shell.isSettled
  }

  /// Subagents rarely nest deeply; the cap only stops a malformed cycle.
  private static let maxDepth = 16

  /// The row's activity time (`threadActivityAt`): when it was made, its
  /// latest run was asked for, or the person last wrote, whichever is latest.
  static func activityAt(_ thread: StatusShell) -> Date {
    [thread.shell.createdAt, thread.latestRun?.requestedAt, thread.shell.latestUserMessageAt].compactMap(\.self).max() ?? thread.shell.createdAt
  }

  /// When a stalled child last did anything: its run's last event, else when its run ended.
  static func stallTime(_ child: StatusShell) -> Date {
    child.shell.activeRunActivityAt ?? child.latestRun?.completedAt ?? child.shell.updatedAt
  }

  /// The failed run's end, or for a lead listed for a stalled subagent whose
  /// own run did not fail, the latest activity under its stalled children;
  /// never earlier than the row's activity time.
  static func time(_ thread: StatusShell, stalledSubtree: [StatusShell] = []) -> Date {
    let stalls = thread.runtimeFailed ? [] : stalledSubtree.map(stallTime)
    return ([thread.latestRun?.completedAt, activityAt(thread)].compactMap(\.self) + stalls).max() ?? activityAt(thread)
  }

  /// - Parameter stalled: The thread's stalled direct children, by id, as its
  ///   delegation lists them. A child that is not loaded leaves it undated.
  func time(of thread: StatusShell, stalled: [String]) -> Date? {
    if stalled.isEmpty || thread.runtimeFailed { return Self.time(thread) }
    var subtree: [StatusShell] = []
    var seen: Set<String> = [thread.id]
    func collect(_ shell: StatusShell, depth: Int) {
      guard depth <= Self.maxDepth, seen.insert(shell.id).inserted else { return }
      subtree.append(shell)
      for child in children[shell.id] ?? [] { collect(child, depth: depth + 1) }
    }
    for id in stalled {
      guard let child = shells[id] else { return nil }
      collect(child, depth: 1)
    }
    return Self.time(thread, stalledSubtree: subtree)
  }
}
