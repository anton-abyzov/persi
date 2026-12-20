import Foundation
import Testing
import SWCWire
@testable import SWCSync

/// The desktop's status on the phone: the failed fold, shells from older
/// servers, and rows that follow time and their children.
@Suite struct CanonicalStatusTests {
  static let now = Date(timeIntervalSince1970: 1_800_000_000)
  static let day: TimeInterval = 86_400

  struct Row: Equatable { let id: String; let at: Date? }

  // MARK: Failed fold

  @Test func failuresUpToSevenDaysOldAreRowsAndOlderOnesFold() {
    let rows = [
      Row(id: "today", at: Self.now),
      Row(id: "older", at: Self.now.addingTimeInterval(-8 * Self.day)),
      Row(id: "exactly-seven", at: Self.now.addingTimeInterval(-7 * Self.day)),
      Row(id: "no-time", at: nil),
      Row(id: "just-past", at: Self.now.addingTimeInterval(-7 * Self.day - 1)),
    ]
    let split = FailedFold.split(rows, failedAt: \.at, now: Self.now)
    // Order is kept on both sides; a failure with no usable time is shown.
    #expect(split.recent.map(\.id) == ["today", "exactly-seven", "no-time"])
    #expect(split.older.map(\.id) == ["older", "just-past"])
  }

  @Test func searchingShowsEveryFailure() {
    let rows = [Row(id: "a", at: Self.now.addingTimeInterval(-30 * Self.day)), Row(id: "b", at: Self.now)]
    let split = FailedFold.split(rows, failedAt: \.at, now: Self.now, searching: true)
    #expect(split.recent.map(\.id) == ["a", "b"])
    #expect(split.older.isEmpty)
  }

  @Test func theFoldAgeIsSevenDays() {
    #expect(CanonicalThreadGroup.failedFoldAfterDays == 7)
  }

  /// When a run failed: the latest run's end, never earlier than the
  /// thread's activity; nil when the run's end is unknown.
  @Test func failureTimeIsTheRunsEndNeverBeforeActivity() throws {
    var thread = try TestData.thread()
    thread.latestRunId = "run-1"
    thread.status = .failed
    thread.lastError = "exit 1"
    thread.updatedAt = Self.now
    func failedAt() -> Date? {
      ShellSummaries.threadSummary(thread, environmentId: "env", projectTitle: nil, machineLabel: "Mac", machineOnline: true).failedAt
    }
    let activity = ShellSummaries.threadSummary(thread, environmentId: "env", projectTitle: nil, machineLabel: "Mac", machineOnline: true).activityAt
    thread.latestRunCompletedAt = activity.addingTimeInterval(60)
    thread.reportsLatestRunCompletedAt = true
    #expect(failedAt() == activity.addingTimeInterval(60))
    thread.latestRunCompletedAt = activity.addingTimeInterval(-3 * Self.day)
    #expect(failedAt() == activity)
    thread.latestRunCompletedAt = nil
    #expect(failedAt() == nil)
  }

  // MARK: Older servers

  /// A shell from a server that sends none of the newer status fields still
  /// decodes and gets a state.
  @Test func aShellFromAnOlderServerDecodesAndClassifies() throws {
    let thread = try TestData.thread()
    #expect(thread.lifecycleSummary == nil)
    #expect(thread.lostBackgroundWork == nil)
    #expect(thread.nativeSubagentStatus == nil)
    #expect(thread.nativeSubagentCompletedAt == nil)
    #expect(thread.activeRunActivityAt == nil)
    #expect(thread.pullRequestLinks.isEmpty)
    let rows = try Self.rows([thread])
    #expect(rows.first?.canonicalState == .planned)
  }

  /// Values this build does not know never fail the shell.
  @Test func unknownValuesDoNotFailAShell() throws {
    var json = try #require(JSONSerialization.jsonObject(with: Data(FixtureJSON.threadShell.utf8)) as? [String: Any])
    json["latestRunId"] = "run-1"
    json["status"] = "running"
    json["activeWork"] = ["label": "Doing a new thing", "startedAt": "2026-10-18T04:00:00.000Z", "kind": "hologram"]
    json["nativeSubagentStatus"] = "teleported"
    json["lostBackgroundWork"] = ["a task", 7]
    json["lifecycleSummary"] = ["runId": 12, "obligations": [["kind": "brand-new", "reason": "r"], "junk"], "pendingGates": "nope"]
    json["pullRequests"] = [["number": "x"], ["number": 4, "url": "https://example.com/pr/4", "watched": true]]
    let thread = try WireCoding.decoder.decode(ThreadShell.self, from: JSONSerialization.data(withJSONObject: json))
    #expect(thread.activeWork?.label == "Doing a new thing")
    #expect(thread.activeWork?.kind == nil)
    #expect(thread.nativeSubagentStatus == "teleported")
    let rows = try Self.rows([thread])
    #expect(rows.first?.canonicalState == .working)
  }

  // MARK: Rows that follow time and children

  @Test func aChildThatStartsWaitingRebuildsItsParentsRow() throws {
    var parent = try TestData.thread(id: "thr_parent")
    parent.latestRunId = "run-p"
    parent.status = .completed
    var child = try TestData.thread(id: "thr_child")
    child.lineage = ThreadLineage(parentThreadId: "thr_parent", relationshipToParent: .subagent, rootThreadId: "thr_parent")
    child.latestRunId = "run-c"
    child.status = .completed
    let cache = ShellSummaries.Cache()
    func parentState(_ threads: [ThreadShell]) throws -> CanonicalThreadState? {
      let machine = ShellSummaries.Machine(environmentId: "env", label: "Mac", online: true, snapshot: try TestData.shell(threads: threads))
      let rows = ShellSummaries.build([machine], cache: cache, now: Self.now).threadsByProject.values.flatMap { $0 }
      return rows.first { $0.ref.threadId == "thr_parent" }?.canonicalState
    }
    #expect(try parentState([parent, child]) == .finished)
    child.status = .running
    child.activeRunId = "run-c"
    child.updatedAt = Self.now
    #expect(try parentState([parent, child]) == .waiting)
    #expect(cache.summarized["env"] == 2)
  }

  @Test func rowsAreRebuiltWhenTimeAloneCanChangeThem() throws {
    var thread = try TestData.thread()
    thread.latestRunId = "run-1"
    thread.activeRunId = "run-1"
    thread.status = .running
    thread.updatedAt = Self.now
    let machine = ShellSummaries.Machine(environmentId: "env", label: "Mac", online: true, snapshot: try TestData.shell(threads: [thread]))
    let cache = ShellSummaries.Cache()
    _ = ShellSummaries.build([machine], cache: cache, now: Self.now)
    _ = ShellSummaries.build([machine], cache: cache, now: Self.now.addingTimeInterval(60))
    #expect(cache.summarized["env"] == 1)
    // A running turn quiet for the stall time may read differently.
    _ = ShellSummaries.build([machine], cache: cache, now: Self.now.addingTimeInterval(StatusShell.stallIdle + 1))
    #expect(cache.summarized["env"] == 2)
  }

  static func rows(_ threads: [ThreadShell]) throws -> [ThreadSummary] {
    let machine = ShellSummaries.Machine(environmentId: "env", label: "Mac", online: true, snapshot: try TestData.shell(threads: threads))
    return ShellSummaries.build([machine], now: now).threadsByProject.values.flatMap { $0 }
  }
}
