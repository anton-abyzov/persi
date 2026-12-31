import Foundation

/// The thread lists' fixtures: a busy project in every group the desktop
/// shows, and a new install's imported sessions.
extension FixtureSample {
  /// The project list's screenshot fixture: the first six sample threads,
  /// spread over the date groups the recents show.
  static func threadLists(_ sample: [ThreadSummary], now: Date) -> [ThreadSummary] {
    var threads = sample
    // Every group the desktop shows in a busy project: one each of needs
    // you, working, waiting, finished and resolved, and two failures either
    // side of the 7-day fold so the "N older" line shows.
    threads = Array(threads.prefix(6))
    let flaky = threads[3]
    var recentFailure = ThreadSummary(
      ref: ThreadRef(environmentId: flaky.ref.environmentId, threadId: "t-lint"),
      projectRef: flaky.projectRef, projectTitle: flaky.projectTitle,
      title: "Fix lint errors in the CLI", activity: .failed, preview: "eslint found 4 errors",
      updatedAt: flaky.updatedAt, machineLabel: flaky.machineLabel, machineOnline: flaky.machineOnline,
      placement: flaky.placement, identity: flaky.identity
    )
    recentFailure.runtimeMode = flaky.runtimeMode
    threads.insert(recentFailure, at: 3)
    for i in threads.indices {
      let days = [0, 1, 4, 2, 12, 40, 45][i]
      let at = Calendar.current.date(byAdding: .day, value: -days, to: now)!
      threads[i].activityAt = at
      threads[i].updatedAt = at
      if threads[i].activity == .failed { threads[i].failedAt = at }
    }
    // The ledger fix waits on its checks rather than running.
    threads[2].activity = .idle
    threads[2].isDone = false
    threads[2].workStartedAt = nil
    threads[2].waitReason = "Waiting for CI"
    threads[2].preview = "Waiting for CI on the ledger branch"
    return threads
  }

  /// A new install's first project, as its machine lists it: the Claude Code
  /// and Codex sessions the welcome step imported, resolved, and the one thread
  /// the coordinator started. One title is what a desktop before the import
  /// fix stored, to show how the row reads until that desktop updates.
  static func importedThreads(now: Date) -> [ThreadSummary] {
    func ago(_ minutes: Double) -> Date { now.addingTimeInterval(-minutes * 60) }
    // listing-lint: off
    let claude = ThreadIdentity(provider: "Claude Code", model: "Opus 5.5", providerBrand: "claude", modelBrand: "claude")
    let codex = ThreadIdentity(provider: "Codex", model: "GPT-5.5", providerBrand: "openai", modelBrand: "openai")
    // listing-lint: on
    func thread(_ id: String, _ title: String, _ identity: ThreadIdentity, updated: Double, resolved: Bool = true) -> ThreadSummary {
      var summary = ThreadSummary(
        ref: ThreadRef(environmentId: studio, threadId: id),
        projectRef: specweave,
        projectTitle: "SpecWeave",
        title: ThreadTitle.shown(title),
        activity: .idle,
        updatedAt: ago(updated),
        isResolved: resolved,
        machineLabel: "Office Mac",
        machineOnline: true,
        identity: identity
      )
      summary.isDone = true
      summary.runtimeMode = .fullAccess
      return summary
    }
    let day = 1440.0
    return [
      thread("i-inventory", "In-progress tasks inventory", claude, updated: 28, resolved: false),
      thread("i-workouts", "Plan this week of workouts", claude, updated: 3 * 60),
      // listing-lint: off
      thread("i-readme", "Initialize Git and add a README.", codex, updated: 26 * 60),
      // listing-lint: on
      thread("i-login", "/sw-do fix the login page", claude, updated: 2 * day),
      thread("i-prices", "Compare the three pricing tables", codex, updated: 4 * day),
      thread("i-older", "<environment_context>", codex, updated: 9 * day),
      thread("i-invoice", "Why does the invoice total round down?", claude, updated: 16 * day),
    ]
  }
}
