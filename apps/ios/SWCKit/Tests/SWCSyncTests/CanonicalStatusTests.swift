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
    let split = FailedFold.split(rows, failedAt: \.at, now: Self.now, showAll: true)
    #expect(split.recent.map(\.id) == ["a", "b"])
    #expect(split.older.isEmpty)
  }

  @Test func theFoldAgeIsSevenDays() {
    #expect(CanonicalThreadGroup.failedFoldAfterDays == 7)
  }

  // MARK: The Failed section a list draws

  static let mixed = [
    Row(id: "recent", at: now.addingTimeInterval(-2 * day)),
    Row(id: "old", at: now.addingTimeInterval(-12 * day)),
    Row(id: "undated", at: nil),
  ]

  @Test func theHeadingCountsEveryFailureAndTheLineStartsFolded() {
    let section = FailedFold.section(Self.mixed, failedAt: \.at, now: Self.now)
    #expect(section.total == 3)
    #expect(section.rows.map(\.id) == ["recent", "undated"])
    #expect(section.older.map(\.id) == ["old"])
    #expect(section.showsOlderLine)
    #expect(section.olderRows.isEmpty)
    // Opened, the older failures sit under the line, in place.
    let open = FailedFold.section(Self.mixed, failedAt: \.at, now: Self.now, olderOpen: true)
    #expect(open.rows.map(\.id) == ["recent", "undated"])
    #expect(open.olderRows.map(\.id) == ["old"])
  }

  @Test func whenEveryFailureIsOlderTheHeadingKeepsTheTotalAndTheLine() {
    let rows = [Row(id: "a", at: Self.now.addingTimeInterval(-9 * Self.day)), Row(id: "b", at: Self.now.addingTimeInterval(-40 * Self.day))]
    let section = FailedFold.section(rows, failedAt: \.at, now: Self.now)
    #expect(section.total == 2)
    #expect(section.rows.isEmpty)
    #expect(section.showsOlderLine)
    #expect(section.older.count == 2)
  }

  @Test func aSearchShowsEveryFailureAsARowWithNoLine() {
    let section = FailedFold.section(Self.mixed, failedAt: \.at, now: Self.now, showAll: true, olderOpen: true)
    #expect(section.total == 3)
    #expect(section.rows.map(\.id) == ["recent", "old", "undated"])
    #expect(!section.showsOlderLine)
    #expect(section.olderRows.isEmpty)
  }

  @Test func foldingTheFailedGroupHidesTheLine() {
    let section = FailedFold.section(Self.mixed, failedAt: \.at, now: Self.now, groupFolded: true, olderOpen: true)
    #expect(section.total == 3)
    #expect(section.rows.isEmpty)
    #expect(!section.showsOlderLine)
    #expect(section.olderRows.isEmpty)
  }

  @Test func noFailureNoLine() {
    let section = FailedFold.section([Row(id: "a", at: Self.now)], failedAt: \.at, now: Self.now)
    #expect(section.total == 1)
    #expect(!section.showsOlderLine)
  }

  // MARK: Failure time

  /// When a run failed: the latest run's end, never earlier than the
  /// thread's activity. With no end known, the activity time dates it.
  @Test func failureTimeIsTheRunsEndNeverBeforeActivity() throws {
    var thread = try TestData.thread()
    thread.latestRunId = "run-1"
    thread.status = .failed
    thread.lastError = "exit 1"
    thread.updatedAt = Self.now
    thread.reportsLatestRunCompletedAt = true
    let activity = thread.createdAt
    func failedAt() throws -> Date? {
      let row = try #require(try Self.rows([thread]).first)
      #expect(row.state == .failed)
      return row.failedAt
    }
    thread.latestRunCompletedAt = activity.addingTimeInterval(60)
    #expect(try failedAt() == activity.addingTimeInterval(60))
    thread.latestRunCompletedAt = activity.addingTimeInterval(-3 * Self.day)
    #expect(try failedAt() == activity)
    thread.latestRunCompletedAt = nil
    #expect(try failedAt() == activity)
    // The person writing to it moves it forward.
    thread.latestUserMessageAt = activity.addingTimeInterval(Self.day)
    #expect(try failedAt() == activity.addingTimeInterval(Self.day))
  }

  /// Only a Failed row carries a failure time.
  @Test func aRowThatIsNotFailedHasNoFailureTime() throws {
    var thread = try TestData.thread()
    thread.latestRunId = "run-1"
    thread.status = .completed
    let row = try #require(try Self.rows([thread]).first)
    #expect(row.state == .finished)
    #expect(row.failedAt == nil)
  }

  /// A lead listed for a stalled child that is not loaded is left undated,
  /// so it is shown rather than folded on a guess.
  @Test func aStalledChildThatIsNotLoadedLeavesTheLeadUndated() throws {
    var lead = try TestData.thread(id: "thr_lead")
    lead.latestRunId = "run-lead"
    lead.status = .completed
    lead.latestRunCompletedAt = Self.now.addingTimeInterval(-20 * Self.day)
    lead.reportsLatestRunCompletedAt = true
    let shell = StatusShell(lead, environmentId: "env")
    let resolver = FailureTime(shells: [shell.id: shell], order: [shell])
    #expect(resolver.time(of: shell, stalled: ["thr_missing"]) == nil)
    #expect(resolver.time(of: shell, stalled: []) == lead.latestRunCompletedAt)
    #expect(FailedFold.isOlder(nil, now: Self.now) == false)
  }

  // MARK: Older servers

  /// A shell as a server from before the status fields sends it: none of
  /// lifecycleSummary, lostBackgroundWork, nativeSubagentStatus,
  /// activeRunActivityAt, typed pullRequests, activeWork or the run's end.
  static func olderShell(_ id: String, _ fields: [String: Any] = [:]) throws -> ThreadShell {
    var json = try #require(JSONSerialization.jsonObject(with: Data(FixtureJSON.threadShell.utf8)) as? [String: Any])
    json["id"] = id
    json["lineage"] = ["parentThreadId": NSNull(), "relationshipToParent": NSNull(), "rootThreadId": id]
    json["updatedAt"] = WireCoding.formatDate(now.addingTimeInterval(-60))
    for (key, value) in fields { json[key] = value }
    for key in ["lifecycleSummary", "lostBackgroundWork", "nativeSubagentStatus", "nativeSubagentCompletedAt", "activeRunActivityAt", "pullRequests", "activeWork", "latestRunCompletedAt"] {
      #expect(json[key] == nil, "\(key) is not something an older server sends")
    }
    let thread = try WireCoding.decoder.decode(ThreadShell.self, from: JSONSerialization.data(withJSONObject: json))
    #expect(thread.lifecycleSummary == nil)
    #expect(thread.lostBackgroundWork == nil)
    #expect(thread.nativeSubagentStatus == nil)
    #expect(thread.activeRunActivityAt == nil)
    #expect(thread.pullRequestLinks.isEmpty)
    #expect(thread.activeWork == nil)
    #expect(!thread.reportsActiveWork)
    #expect(!thread.reportsLatestRunCompletedAt)
    return thread
  }

  @Test func aShellFromAnOlderServerDecodesAndClassifies() throws {
    let rows = try Self.rows([try Self.olderShell("thr_new")])
    #expect(rows.first?.canonicalState == .planned)
  }

  /// Older shells reach every state a run gives: working, finished,
  /// stopped, failed, and a lead waiting on a running child.
  @Test func olderServerShellsReachEveryRunState() throws {
    let threads = [
      try Self.olderShell("thr_running", ["latestRunId": "run-r", "activeRunId": "run-r", "status": "running"]),
      try Self.olderShell("thr_done", ["latestRunId": "run-d", "status": "completed"]),
      try Self.olderShell("thr_stopped", ["latestRunId": "run-s", "status": "interrupted"]),
      try Self.olderShell("thr_failed", ["latestRunId": "run-f", "status": "failed", "lastError": "exit 1"]),
      try Self.olderShell("thr_lead", ["latestRunId": "run-l", "status": "completed"]),
      try Self.olderShell("sub_running", [
        "lineage": ["parentThreadId": "thr_lead", "relationshipToParent": "subagent", "rootThreadId": "thr_lead"],
        "latestRunId": "run-c", "activeRunId": "run-c", "status": "running",
      ]),
    ]
    let rows = try Self.rows(threads)
    let states = Dictionary(uniqueKeysWithValues: rows.map { ($0.ref.threadId, $0.state) })
    #expect(states == [
      "thr_running": .working,
      "thr_done": .finished,
      "thr_stopped": .stopped,
      "thr_failed": .failed,
      "thr_lead": .waiting,
    ])
    // With no run end sent, the failure is dated by the shell's last update.
    let failed = try #require(rows.first { $0.ref.threadId == "thr_failed" })
    #expect(failed.failedAt == threads[3].updatedAt)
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

  /// The phone builds again when time alone can move a row, a second after
  /// the boundary, so a quiet fleet still sees a snooze end.
  @Test func theNextWakeIsTheEarliestTimeARowCanChange() throws {
    var snoozed = try TestData.thread(id: "thr_snoozed")
    snoozed.latestRunId = "run-s"
    snoozed.status = .completed
    snoozed.snoozedUntil = Self.now.addingTimeInterval(300)
    var quiet = try TestData.thread(id: "thr_quiet")
    quiet.latestRunId = "run-q"
    quiet.status = .completed
    let cache = ShellSummaries.Cache()
    func build(_ threads: [ThreadShell], at now: Date) throws -> CanonicalThreadState? {
      let machine = ShellSummaries.Machine(environmentId: "env", label: "Mac", online: true, snapshot: try TestData.shell(threads: threads))
      let rows = ShellSummaries.build([machine], cache: cache, now: now).threadsByProject.values.flatMap { $0 }
      return rows.first { $0.ref.threadId == "thr_snoozed" }?.canonicalState
    }
    #expect(try build([snoozed, quiet], at: Self.now) == .paused)
    let wake = try #require(cache.nextWake(after: Self.now))
    #expect(wake == Self.now.addingTimeInterval(301))
    #expect(try build([snoozed, quiet], at: wake) == .finished)
    #expect(cache.nextWake(after: wake) == nil)
  }

  static func rows(_ threads: [ThreadShell]) throws -> [ThreadSummary] {
    let machine = ShellSummaries.Machine(environmentId: "env", label: "Mac", online: true, snapshot: try TestData.shell(threads: threads))
    return ShellSummaries.build([machine], now: now).threadsByProject.values.flatMap { $0 }
  }
}
