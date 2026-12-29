import Foundation
import SWCWire

/// The desktop's one status rule (`classifyCanonicalThreadStatus` in
/// packages/client-runtime/src/state/threadStatusEngine.ts), fed the way the
/// desktop's Threads pane feeds it (`expectedFor` in
/// apps/web/src/studio/threadStatusCases.ts). Pure and UI-free: it reads one
/// machine's shells, whether the machine answers, and the clock.
/// packages/shared/src/threadStatusCases/ holds the desktop's answers;
/// ThreadStatusCasesTests checks the phone gives the same ones.
public enum ThreadStatusEngine {
  /// One machine's threads, as the phone has them.
  public struct Machine {
    public var environmentId: String
    /// Every thread shell the machine sent, listed or not: subagents, the
    /// coordinator and peers are what a listed thread waits on.
    public var shells: [ThreadShell]
    /// The machine cannot be reached and is past its first attempt.
    public var offline: Bool
    /// Each project's coordinator thread id, by project id.
    public var coordinators: [String: String]

    public init(environmentId: String, shells: [ThreadShell], offline: Bool, coordinators: [String: String]) {
      self.environmentId = environmentId
      self.shells = shells
      self.offline = offline
      self.coordinators = coordinators
    }
  }

  /// A listed thread's state, and for a failure, when it failed.
  public struct Verdict: Sendable, Hashable {
    public var state: CanonicalThreadState
    /// Only for a failed thread: the time the fold of old failures dates it
    /// by. Nil when nothing dates it, and it is then never folded.
    public var failedAt: Date?
  }

  /// The verdict on each thread in `listed`, by thread id.
  public static func classify(_ machine: Machine, listed: Set<String>, now: Date) -> [String: Verdict] {
    let order = machine.shells.map { StatusShell($0, environmentId: machine.environmentId) }
    var shells: [String: StatusShell] = [:]
    for shell in order where shells[shell.id] == nil { shells[shell.id] = shell }
    let unreachable: Set<String> = machine.offline ? [machine.environmentId] : []
    let coordinatorIds = Set(machine.coordinators.values)
    let dependencies = StatusDependencies(shells: shells, order: order, coordinatorIds: coordinatorIds, unreachable: unreachable, now: now)
    // Every listed thread is an attention root, as is each project's coordinator.
    // The desktop roots a person's own thread only where its pane lists it (a
    // linked project); the phone lists those threads everywhere, so a
    // subagent's ask always reaches the thread the person sees.
    var roots: [String: String?] = [:]
    for id in listed { roots[id] = shells[id].flatMap { machine.coordinators[$0.shell.projectId] } }
    for (_, coordinator) in machine.coordinators where shells[coordinator] != nil { roots[coordinator] = coordinator }
    let attention = machine.offline ? [:] : StatusAttention.aggregate(shells: shells, order: order, roots: roots)
    let failure = FailureTime(shells: shells, order: order)
    var result: [String: Verdict] = [:]
    for id in listed {
      guard let thread = shells[id] else { continue }
      let delegation = dependencies.delegation(of: thread)
      let state = classify(Input(
        thread: thread,
        hostOffline: machine.offline,
        attention: attention[id],
        delegation: delegation,
        hasActiveDependencies: dependencies.hasActiveDependency(thread),
        now: now
      ))
      result[id] = Verdict(state: state, failedAt: state == .failed ? failure.time(of: thread, stalled: delegation.stalledIds) : nil)
    }
    return result
  }

  /// The earliest time after `now` at which a thread on the machine may
  /// change state with no new shell: a snooze ends, a receipt expires, or a
  /// running turn could go quiet long enough to stall. Nil when nothing will.
  public static func nextChange(_ machine: Machine, after now: Date) -> Date? {
    // An unreachable machine's rows read Unknown or Resolved whatever the time.
    if machine.offline { return nil }
    var next: Date?
    func consider(_ date: Date?) {
      guard let date, date > now else { return }
      next = min(next ?? date, date)
    }
    for shell in machine.shells {
      consider(shell.snoozedUntil)
      if let summary = shell.lifecycleSummary {
        consider(WireCoding.parseDate(summary.validUntil))
        consider(WireCoding.parseDate(summary.recordedAt))
      }
      let status = StatusShell.runtime(of: shell)?.status
      if status == .running || status == .waiting {
        let last = shell.activeRunActivityAt ?? shell.updatedAt
        consider(last.addingTimeInterval(StatusShell.stallIdle))
        consider(last.addingTimeInterval(StatusShell.stallWaitingIdle))
      }
    }
    return next
  }

  struct Input {
    var thread: StatusShell
    var hostOffline: Bool
    var attention: StatusAttention.Root?
    var delegation: StatusDependencies.Delegation
    var hasActiveDependencies: Bool
    var now: Date
  }

  /// Precedence, as on the desktop:
  /// 1. Archived -> resolved
  /// 2. Machine unreachable -> resolved if resolved, else unknown
  /// 3. Its own or a subagent's open ask to the person -> needs you
  /// 4. Resolved -> resolved
  /// 5. Failed run -> failed
  /// 6. Held queue -> stopped
  /// 7. Its own turn running -> working
  /// 8. Stopped with no live child or background work -> stopped
  /// 9. Delivery record: user action, stop hold or unknown. An expired or
  ///    superseded record counts as no record and falls through.
  /// 10. Live dependencies or recorded waits -> waiting
  /// 11. A stalled child or lost background work -> failed
  /// 12. Snoozed or goal paused -> paused
  /// 13. Never ran -> planned
  /// 14. Anything else that ran -> finished
  static func classify(_ input: Input) -> CanonicalThreadState {
    let thread = input.thread
    let now = input.now
    if thread.isArchived { return .resolved }
    if input.hostOffline { return thread.isSettled ? .resolved : .unknown }

    // The pane asks this without a lead or coordinator; a coordinator's own
    // view of the thread comes in through the lifted attention.
    let question = StatusAttention.subagentQuestionWait(thread, lead: nil, coordinatorThreadId: nil)
    let ownNeedsYou = StatusAttention.observe(thread, questionGoesToLead: question != nil, coordinatorThreadId: nil).hasActions
    if ownNeedsYou || input.attention?.hasActions == true { return .needsYou }

    if thread.isSettled { return .resolved }
    if thread.runtimeFailed { return .failed }
    if thread.isHeldIdle { return .stopped }

    let waitingOnPeerTool = thread.isWaitingOnPeerTool
    let isWaitingStep = thread.runtime?.status == .waiting || waitingOnPeerTool
    let isOwnActiveRun = thread.runtimeIsActive && !isWaitingStep
    let stopped = thread.isStopped
    let depWait = stopped ? StatusAttention.backgroundWait(thread) : StatusAttention.dependencyWait(thread)
    let prWatches = thread.activeWatchedPullRequests
    let childWorkingCount = input.delegation.working
    let attentionWait = !stopped && !(input.attention?.waits.isEmpty ?? true)
    let liveWaiting = isWaitingStep || childWorkingCount > 0 || depWait != nil || attentionWait || !prWatches.isEmpty || input.hasActiveDependencies

    if isOwnActiveRun { return .working }
    // Stop is kept unless child or background work is still running.
    if stopped, childWorkingCount == 0, depWait == nil { return .stopped }

    let lifecycle = stopped ? nil : LifecycleEvaluation.evaluate(thread, now: now)
    switch lifecycle {
    case .stopped?: return .stopped
    case .needsYou?: return .needsYou
    case .unknown?: return .unknown
    default: break
    }
    let hasRecordedWait: Bool = switch lifecycle {
    case .waitingObligation?, .waitingGate?: true
    default: false
    }
    if liveWaiting || hasRecordedWait { return .waiting }
    if input.delegation.stalled > 0 || thread.lostWork != nil { return .failed }
    if thread.isPaused(now: now) { return .paused }
    if thread.latestRun == nil { return .planned }
    return .finished
  }
}
