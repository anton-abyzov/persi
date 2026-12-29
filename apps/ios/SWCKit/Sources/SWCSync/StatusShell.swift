import Foundation
import SWCWire

/// A wire thread shell with what the desktop derives from it before any
/// status rule reads it: the runtime and the latest run (`presentThreadShell`
/// and `shellRuntime` in packages/client-runtime/src/state/models.ts). Every
/// status rule reads these, never the raw `status`, so the phone and the
/// desktop agree on a thread that parks at idle or never ran.
struct StatusShell {
  struct Runtime {
    /// A run status or `idle`.
    var status: ThreadStatus
    var activeRunId: String?
    var activityStartedAt: Date?
    var lastError: String?
    var lastErrorClass: ProviderFailureClass?
    /// When the run that owns `lastError` ended.
    var lastErrorAt: Date?
  }

  struct Run {
    var runId: String
    var status: ThreadStatus
    var requestedAt: Date?
    var startedAt: Date?
    var completedAt: Date?
  }

  let shell: ThreadShell
  let environmentId: String
  let runtime: Runtime?
  let latestRun: Run?
  /// The dependency wait the latest report names, read once per shell: the
  /// report rules are the costly part of a build, and the attention, wait and
  /// dependency rules all ask.
  let blockerWait: String?
  /// The same for a waiting step's label.
  let labelWait: String?

  init(_ shell: ThreadShell, environmentId: String) {
    self.shell = shell
    self.environmentId = environmentId
    let runtime = Self.runtime(of: shell)
    self.runtime = runtime
    latestRun = Self.latestRun(of: shell)
    let blocker = shell.reportedBlocker ?? ""
    blockerWait = blocker.isEmpty ? nil : ThreadAttention.reportWaitReason(blocker)
    labelWait = runtime?.status == .waiting ? ThreadAttention.reportWaitReason(shell.activeWork?.label ?? "") : nil
  }

  var id: String { shell.id }

  // Park runtime at idle when the background work left behind holds the run's
  // completion; commands it left running (a dev server) do not. A failed run
  // outranks that work, so the failure stays visible.
  static func runtime(of thread: ThreadShell) -> Runtime? {
    let parkAtIdle = backgroundWorkHoldsCompletion(thread.pendingBackgroundTasks) && thread.status != .failed
    // A pull request watch can hold a thread that never ran, and a
    // provider-native subagent works without app runs.
    if thread.latestRunId == nil, thread.activeProviderThreadId == nil, !parkAtIdle, thread.activityRunStatus == nil {
      return nil
    }
    let status = parkAtIdle ? .idle : (thread.activityRunStatus.map { ThreadStatus(rawValue: $0.rawValue) } ?? thread.status)
    return Runtime(
      status: status,
      activeRunId: thread.activeRunId,
      activityStartedAt: thread.activityRunStartedAt,
      lastError: thread.lastError,
      lastErrorClass: thread.lastErrorClass,
      lastErrorAt: thread.lastError == nil ? nil : thread.latestRunCompletedAt
    )
  }

  static func latestRun(of thread: ThreadShell) -> Run? {
    guard let runId = thread.latestRunId else { return nil }
    let status = thread.status == .idle ? ThreadStatus.completed : thread.status
    // An older server omits the completion time: an ended run then counts as
    // finished at the shell's last update.
    let completedAt = thread.reportsLatestRunCompletedAt
      ? thread.latestRunCompletedAt
      : (thread.status == .idle || isTerminal(thread.status) ? thread.updatedAt : nil)
    return Run(runId: runId, status: status, requestedAt: thread.latestRunRequestedAt, startedAt: thread.latestRunStartedAt, completedAt: completedAt)
  }

  /// Subagents, monitors, workflows and work the adapter cannot name wake the
  /// agent, so they hold a completion; commands do not.
  static func backgroundWorkHoldsCompletion(_ tasks: [PendingBackgroundTask]) -> Bool {
    tasks.contains { $0.kind != .command }
  }

  static func isTerminal(_ status: ThreadStatus) -> Bool {
    switch status.known {
    case .completed, .interrupted, .failed, .cancelled, .rolledBack: true
    default: false
    }
  }

  // MARK: - Facts the rules share

  var isArchived: Bool { shell.archivedAt != nil }
  var isDeleted: Bool { shell.deletedAt != nil }
  /// Only an explicit Resolve counts; a settled time alone does not.
  var isSettled: Bool { shell.settledOverride == .settled }
  var heldQueuedCount: Int { shell.heldQueuedCount ?? 0 }
  var runtimeFailed: Bool { runtime?.status == .failed }

  /// `threadRuntimeIsActive`: preparing, queued, starting, running or waiting.
  var runtimeIsActive: Bool { runtime?.status.isWorking == true }

  /// The latest run was stopped or interrupted and nothing runs now.
  var isStopped: Bool {
    if runtimeIsActive || runtimeFailed { return false }
    let status = latestRun?.status ?? runtime?.status
    return status == .cancelled || status == .interrupted
  }

  /// A held queue on a thread that is not running its own turn.
  var isHeldIdle: Bool {
    guard heldQueuedCount > 0 else { return false }
    return !(runtimeIsActive && runtime?.status != .waiting)
  }

  /// Pull requests Persi watches on an open thread that is not failed,
  /// stopped or held, whose last snapshot is open or not synced yet.
  var activeWatchedPullRequests: [ThreadPullRequestLink] {
    if isArchived || isDeleted || isSettled || runtimeFailed || isStopped || isHeldIdle { return [] }
    return shell.pullRequestLinks.filter { $0.watched && $0.isOpen }
  }

  /// The peer thread the active turn explicitly waits on.
  var waitTargetId: String? {
    guard runtimeIsActive, let id = shell.activeWork?.waitThreadId?.trimmingCharacters(in: .whitespacesAndNewlines), !id.isEmpty else { return nil }
    return id
  }

  /// The active turn is blocked inside a wait on another thread.
  var isWaitingOnPeerTool: Bool {
    guard runtimeIsActive, let work = shell.activeWork else { return false }
    if work.kind == .thread { return true }
    return work.waitThreadId.map { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty } ?? false
  }

  /// What the open request asks of the person (`threadAwaitingPerson`); nil
  /// when none is open or the app answers it.
  var awaitingPerson: AwaitingPerson? {
    guard let request = shell.pendingRuntimeRequest else { return nil }
    let kind: AwaitingPerson.Kind? = switch request.kind.known {
    case .command, .fileRead, .fileChange, .permission, .mcpElicitation: .approval
    case .userInput: .answer
    case .authRefresh: .signIn
    case .dynamicToolCall, nil: nil
    }
    return kind.map { AwaitingPerson(kind: $0, since: request.createdAt) }
  }

  struct AwaitingPerson {
    enum Kind { case approval, answer, signIn }
    var kind: Kind
    var since: Date
  }

  /// The first background work the latest run lost to a restart, with no run since.
  var lostWork: String? {
    if runtimeIsActive { return nil }
    guard let first = shell.lostBackgroundWork?.lazy.map({ $0.trimmingCharacters(in: .whitespacesAndNewlines) }).first(where: { !$0.isEmpty }) else { return nil }
    return first.count > 60 ? String(first.prefix(59)).trimmingCharacters(in: .whitespaces) + "…" : first
  }

  /// A paused goal, or a snooze that has not ended.
  func isPaused(now: Date) -> Bool {
    if shell.goal?.status == "paused" { return true }
    guard let until = shell.snoozedUntil else { return false }
    return until > now
  }

  /// `threadRunHealth(...).state === "stalled"`: a running turn with no
  /// provider event for longer than its work explains. A turn waiting on the
  /// person, or on another thread, never stalls.
  func isStalled(now: Date) -> Bool {
    let status = runtime?.status
    guard status == .running || status == .waiting else { return false }
    let lastActivity = shell.activeRunActivityAt ?? shell.updatedAt
    let idle = max(0, now.timeIntervalSince(lastActivity))
    if awaitingPerson != nil { return false }
    guard let work = shell.activeWork else {
      // A server that cannot say what is in flight gets as long as a command.
      let limit = shell.reportsActiveWork ? Self.stallIdle : Self.stallWaitingIdle
      return idle >= limit
    }
    return work.waitThreadId == nil && idle >= Self.stallWaitingIdle
  }

  /// A running turn with nothing in flight and no events for this long is stalled.
  static let stallIdle: TimeInterval = 10 * 60
  /// A turn waiting on a command may stay quiet much longer.
  static let stallWaitingIdle: TimeInterval = 2 * 60 * 60

  /// The parent's record and the backing shell's verdict on a subagent
  /// (`subagentExecutionStatus`): `running`, `waiting`, `pending`, `completed`,
  /// `failed`, `cancelled`, `interrupted` or `unknown`.
  func subagentStatus(parent: StatusShell? = nil, unreachable: Set<String> = []) -> String {
    let record = shell.nativeSubagentStatus
    let started = runtime?.activityStartedAt ?? latestRun?.startedAt
    let resumedAfterReceipt = shell.nativeSubagentCompletedAt.flatMap { ended in started.map { $0 > ended } } ?? false
    if let record, Self.terminalSubagentStatuses.contains(record), !resumedAfterReceipt { return record }
    let machine = shell.executionMachineId ?? environmentId
    if shell.executionState == .unknown || unreachable.contains(environmentId) || unreachable.contains(machine) { return "unknown" }
    if runtimeIsActive, !nativeChildOutlivedParent(parent) {
      if runtime?.status == .waiting { return "waiting" }
      if [ThreadStatus.queued, .preparing, .starting].contains(runtime?.status) { return "pending" }
      if let record, Self.isWorkActive(record) { return record }
      return "running"
    }
    if let run = latestRun?.status {
      if run == .failed { return "failed" }
      if run == .cancelled { return "cancelled" }
      if run == .interrupted { return "interrupted" }
      if Self.isTerminal(run) { return "completed" }
    }
    if record == "running" || record == "waiting" { return "interrupted" }
    return record ?? "completed"
  }

  static let terminalSubagentStatuses: Set<String> = ["completed", "failed", "cancelled", "interrupted"]

  /// `isOrchestrationV2WorkActive`: pending, running or waiting.
  static func isWorkActive(_ status: String) -> Bool {
    status == "pending" || status == "running" || status == "waiting"
  }

  /// A provider-native child works only inside its parent's live turn or as
  /// one of its pending background subagents; once the parent shows neither,
  /// a running root left on the child is stale.
  private func nativeChildOutlivedParent(_ parent: StatusShell?) -> Bool {
    guard let parent else { return false }
    if latestRun != nil || shell.creationSource != .provider { return false }
    if parent.runtimeIsActive { return false }
    return !parent.shell.pendingBackgroundTasks.contains { task in
      task.kind == .subagent && (task.childThreadId ?? id) == id
    }
  }

  /// The thread a row reports to: its lineage parent, or the thread it was forked from in a run.
  var leadThreadId: String? {
    if let parent = shell.lineage.parentThreadId { return parent }
    if shell.forkedFrom?["type"]?.stringValue == "run" { return shell.forkedFrom?["threadId"]?.stringValue }
    return nil
  }
}
