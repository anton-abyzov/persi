import Foundation
import Testing
import SWCWire
@testable import SWCSync
@testable import SWCFeatures

/// "Resolved" and the Needs-you count follow the desktop's state everywhere
/// a row is hidden, grouped, counted or offered Resolve or Reopen. Rows come
/// from shells through the real pipeline, never built by hand.
@MainActor
@Suite("Resolved and counts follow the state") struct ResolvedAndCountsTests {
  static func scenario(_ name: String) throws -> ThreadStatusCasesTests.Scenario {
    try #require(ThreadStatusCasesTests.file.scenarios.first { $0.name == name }, "no shared scenario named \(name)")
  }

  static func row(_ name: String, _ id: String) throws -> ThreadSummary {
    let rows = try ThreadStatusCasesTests.rows(try scenario(name))
    return try #require(rows.first { $0.ref.threadId == id })
  }

  /// Every list that drops resolved rows: the wide sidebar and the Watch.
  static func hidden(_ row: ThreadSummary) -> (sidebar: Bool, watch: Bool) {
    let engine = FixtureEngine(scenario: .default)
    let model = AppModel(engine: engine)
    model.recentThreads = [row]
    model.threadsByProject = [:]
    // The wide list over every project, where recents are listed.
    let router = AppRouter()
    router.sidebarShowsAllProjects = true
    let sidebar = !router.sidebarThreads(in: model).contains { $0.ref == row.ref }
    let watch = !WatchBridge.current([row]).contains { $0.ref == row.ref }
    return (sidebar, watch)
  }

  /// A settled time without an explicit Resolve is Finished, not resolved:
  /// listed everywhere and offered Resolve.
  @Test func aSettledTimeAloneIsFinishedAndOffersResolve() throws {
    let row = try Self.row("settled time without the override", "thr_settled_at_only")
    #expect(row.state == .finished)
    #expect(!row.isResolved)
    #expect(row.resolveAction == .resolve)
    #expect(ThreadGroups([row]).threads(in: .finished).map(\.ref) == [row.ref])
    #expect(ThreadGroups([row]).threads(in: .resolved).isEmpty)
    let hidden = Self.hidden(row)
    #expect(!hidden.sidebar)
    #expect(!hidden.watch)
  }

  /// A request after Resolve, the thread's own or its subagent's, needs
  /// you: counted, shown under Needs you, never hidden, offered Resolve.
  @Test(arguments: [
    ("approval asked after Resolve", "thr_ask_after_settle"),
    ("subagent asks after its lead was resolved", "thr_lead_resolved_ask"),
  ])
  func aRequestAfterResolveNeedsYouAndIsShown(_ name: String, _ id: String) throws {
    let row = try Self.row(name, id)
    #expect(row.state == .needsYou)
    #expect(!row.isResolved)
    #expect(row.needsAttention)
    #expect(row.resolveAction == .resolve)
    #expect(ThreadGroups([row]).needsYou.map(\.ref) == [row.ref])
    let hidden = Self.hidden(row)
    #expect(!hidden.sidebar)
    #expect(!hidden.watch)
    #expect(WatchBridge.row(row).needsYou)
  }

  /// A thread the desktop calls resolved is hidden and offers Reopen.
  @Test func aResolvedThreadIsHiddenAndOffersReopen() throws {
    let resolved = try ThreadStatusCasesTests.file.scenarios.lazy.compactMap { scenario -> ThreadSummary? in
      try? ThreadStatusCasesTests.rows(scenario).first { $0.state == .resolved }
    }.first
    let row = try #require(resolved)
    #expect(row.isResolved)
    #expect(row.resolveAction == .unresolve)
    let hidden = Self.hidden(row)
    #expect(hidden.sidebar)
    #expect(hidden.watch)
  }

  /// A request the desktop does not count is not announced in the row's preview.
  @Test func anOfflineRequestIsNotAnnouncedAsOne() throws {
    let row = try Self.row("offline, asked for approval", "thr_offline_approval")
    #expect(row.state == .unknown)
    #expect(!row.needsAttention)
    #expect(row.preview != "Approval requested")
  }

  // MARK: Needs-you count

  static let at = "2026-11-10T15:00:00.000Z"

  static func shell(_ id: String, _ change: (inout ThreadShell) -> Void = { _ in }) throws -> ThreadShell {
    try NeedsYouCountTests.shell(id, change)
  }

  static func rows(_ threads: [ThreadShell]) -> [ThreadSummary] {
    let project = ProjectShell(id: "proj", title: "Counts", workspaceRoot: "/srv/counts", createdAt: at, updatedAt: at)
    let machine = ShellSummaries.Machine(environmentId: "env", label: "Mac", online: true, snapshot: ShellSnapshot(threads: threads, projects: [project]))
    return ShellSummaries.build([machine], now: WireCoding.parseDate(at)!).threadsByProject.values.flatMap { $0 }
  }

  static func badge(_ rows: [ThreadSummary]) -> Int? {
    var machine = MachineSummary(id: "env", label: "Mac", status: .connected)
    machine.caughtUpAt = Date(timeIntervalSince1970: 2_000)
    // Recents repeat project rows; each thread counts once.
    return NotificationReconcile.plan(machines: [machine], threads: rows + rows, unloaded: [], isLoading: false, since: Date(timeIntervalSince1970: 1_000)).badge
  }

  static func request() -> PendingRuntimeRequestSummary {
    PendingRuntimeRequestSummary(id: "req", kind: .command, createdAt: WireCoding.parseDate(at)!)
  }

  /// The badge is the number of rows the Needs you group shows, for the
  /// same threads: a failed run and a held queue add nothing, a request adds
  /// one, also on a thread whose run sits on a machine nobody can reach.
  @Test func theBadgeIsTheNeedsYouGroup() throws {
    var threads = [try Self.shell("finished")]
    func check(_ expected: Int, _ why: Comment) {
      let rows = Self.rows(threads)
      let group = ThreadGroups(rows).needsYou.count
      #expect(group == expected, why)
      #expect(Self.badge(rows) == group, why)
    }
    check(0, "nothing waits")
    threads.append(try Self.shell("failed") { $0.status = .failed; $0.lastError = "exit 1"; $0.lastErrorClass = .providerError })
    check(0, "a failed run adds nothing")
    threads.append(try Self.shell("held") { $0.status = .interrupted; $0.heldQueuedCount = 1 })
    check(0, "a held queue adds nothing")
    threads.append(try Self.shell("asks") { $0.status = .waiting; $0.activeRunId = "run-asks"; $0.pendingRuntimeRequest = Self.request() })
    check(1, "a request adds one")
    threads.append(try Self.shell("asks-away") {
      $0.status = .waiting
      $0.activeRunId = "run-asks-away"
      $0.pendingRuntimeRequest = Self.request()
      $0.executionState = .unknown
    })
    let away = try #require(Self.rows(threads).first { $0.ref.threadId == "asks-away" })
    #expect(away.isUnknown, "its run's machine cannot be reached")
    #expect(away.needsAttention, "its host still says it needs you")
    check(2, "a thread whose run is out of reach counts as its group shows it")
  }

  // MARK: Working

  /// The Watch and the agents chip only tell working from not: working or
  /// waiting. A project row counts them apart, as the desktop sidebar and
  /// Android do: "1 working, 1 waiting".
  @Test func workingCountsAreWorkingOrWaiting() throws {
    let rows = Self.rows([
      try Self.shell("running") { $0.status = .running; $0.activeRunId = "run-running"; $0.updatedAt = WireCoding.parseDate(Self.at)! },
      try Self.shell("lead"),
      try Self.shell("child") {
        $0.lineage = ThreadLineage(parentThreadId: "lead", relationshipToParent: .subagent, rootThreadId: "lead")
        $0.status = .running
        $0.activeRunId = "run-child"
        $0.updatedAt = WireCoding.parseDate(Self.at)!
      },
      try Self.shell("asks") { $0.status = .waiting; $0.activeRunId = "run-asks"; $0.pendingRuntimeRequest = Self.request() },
      try Self.shell("failed") { $0.status = .failed; $0.lastError = "exit 1" },
      try Self.shell("finished"),
    ])
    let state = Dictionary(uniqueKeysWithValues: rows.map { ($0.ref.threadId, $0.state) })
    #expect(state == ["running": .working, "lead": .waiting, "asks": .needsYou, "failed": .failed, "finished": .finished])
    #expect(Set(rows.filter(\.countsAsWorking).map(\.ref.threadId)) == ["running", "lead"])
    let project = ShellSummaries.projectSummary(
      ProjectShell(id: "proj", title: "Counts", workspaceRoot: "/srv/counts", createdAt: Self.at, updatedAt: Self.at),
      environmentId: "env", machineLabel: "Mac", machineOnline: true, threads: rows
    )
    #expect(project.workingCount == 1)
    #expect(project.waitingCount == 1)
    #expect(ProjectStatusGlyphs.spoken(project) == "1 working, 1 waiting")
    #expect(Set(rows.filter { WatchBridge.row($0).working }.map(\.ref.threadId)) == ["running", "lead"])
  }

  // MARK: Attention roots

  /// A subagent's ask reaches the listed thread above it, whoever made that
  /// thread and whether or not the project is linked: the phone lists a
  /// person's own threads everywhere, so the ask must show on the row they see.
  @Test func aSubagentsAskReachesTheListedThreadAboveIt() throws {
    func asking(_ id: String, under parent: String) throws -> ThreadShell {
      try Self.shell(id) {
        $0.lineage = ThreadLineage(parentThreadId: parent, relationshipToParent: .subagent, rootThreadId: parent)
        $0.status = .waiting
        $0.activeRunId = "run-\(id)"
        $0.pendingRuntimeRequest = Self.request()
        $0.updatedAt = WireCoding.parseDate(Self.at)!
      }
    }
    let threads = [
      try Self.shell("mine"), try asking("mine-child", under: "mine"),
      try Self.shell("theirs") { $0.createdBy = .agent }, try asking("theirs-child", under: "theirs"),
    ]
    func states(linked: Bool) -> [String: CanonicalThreadState] {
      var project = ProjectShell(id: "proj", title: "Counts", workspaceRoot: "/srv/counts", createdAt: Self.at, updatedAt: Self.at)
      if linked {
        var settings = project.workspaceSettings ?? ProjectWorkspaceSettings()
        settings.logicalProject = LogicalProject(id: "logical", title: "Counts", coordinatorId: "env")
        project.workspaceSettings = settings
      }
      let machine = ShellSummaries.Machine(environmentId: "env", label: "Mac", online: true, snapshot: ShellSnapshot(threads: threads, projects: [project]))
      let rows = ShellSummaries.build([machine], now: WireCoding.parseDate(Self.at)!).threadsByProject.values.flatMap { $0 }
      return Dictionary(uniqueKeysWithValues: rows.map { ($0.ref.threadId, $0.state) })
    }
    #expect(states(linked: false) == ["mine": .needsYou, "theirs": .needsYou])
    #expect(states(linked: true) == ["mine": .needsYou, "theirs": .needsYou])
  }

  /// The recents mark waiting as waiting: not working and not quiet.
  @Test func recentsMarkWaitingApart() throws {
    let rows = Self.rows([
      try Self.shell("lead"),
      try Self.shell("child") {
        $0.lineage = ThreadLineage(parentThreadId: "lead", relationshipToParent: .subagent, rootThreadId: "lead")
        $0.status = .running
        $0.activeRunId = "run-child"
        $0.updatedAt = WireCoding.parseDate(Self.at)!
      },
      try Self.shell("finished"),
    ])
    let lead = try #require(rows.first { $0.ref.threadId == "lead" })
    let finished = try #require(rows.first { $0.ref.threadId == "finished" })
    #expect(lead.state == .waiting)
    #expect(!RecentThreadGlyph.isQuiet(lead))
    #expect(RecentThreadGlyph.symbol(for: lead) == "hourglass")
    #expect(RecentThreadGlyph.spoken(lead).hasPrefix("Waiting"))
    #expect(RecentThreadGlyph.isQuiet(finished))
  }
}
