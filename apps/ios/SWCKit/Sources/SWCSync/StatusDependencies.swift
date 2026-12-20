import Foundation
import SWCWire

/// What a listed thread's children and other dependencies are doing, ported
/// from `threadDelegationState` (threadDelegation.ts) and the part of
/// `buildThreadDependencyGraph` (threadStatusEngine.ts) the status needs:
/// whether any dependency is still working, waiting or asking the person.
/// The desktop's labels, chains and timelines are not ported.
struct StatusDependencies {
  /// Peer-wait and obligation targets. A deleted thread is left out, as the
  /// desktop's graph leaves it out: a wait on it is unresolved, so waiting.
  let shells: [String: StatusShell]
  /// Nested subagents by parent id, in shell order (`lineageIndex`).
  let children: [String: [StatusShell]]
  let coordinatorIds: Set<String>
  let unreachable: Set<String>
  let now: Date

  init(shells: [String: StatusShell], order: [StatusShell], coordinatorIds: Set<String>, unreachable: Set<String>, now: Date) {
    self.shells = shells.filter { !$0.value.isDeleted }
    self.coordinatorIds = coordinatorIds
    self.unreachable = unreachable
    self.now = now
    var children: [String: [StatusShell]] = [:]
    for shell in order where !shell.isDeleted && Self.isNestedSubagent(shell.shell, coordinatorIds: coordinatorIds) {
      children[shell.shell.lineage.parentThreadId!, default: []].append(shell)
    }
    self.children = children
  }

  /// Another thread's subagent, never listed as a thread: an advisor under
  /// anything, or a subagent of anything but a coordinator.
  static func isNestedSubagent(_ thread: ThreadShell, coordinatorIds: Set<String>) -> Bool {
    guard let parent = thread.lineage.parentThreadId else { return false }
    if thread.isAdvisorThread { return true }
    guard thread.isSubagent else { return false }
    return !parent.hasPrefix(StatusAttention.coordinatorPrefix) && !coordinatorIds.contains(parent)
  }

  // MARK: - Delegation

  struct Delegation {
    var working = 0
    var stalled = 0
    var unread = 0
    /// The stalled direct children, by id, in shell order; the fold of old
    /// failures dates a lead by them.
    var stalledIds: [String] = []
  }

  private enum OwnWork { case working, stalled, person, unknown, idle }

  /// One child's own state, ignoring anything below it.
  private func ownWork(_ thread: StatusShell, parent: StatusShell) -> OwnWork {
    let status = thread.subagentStatus(parent: parent, unreachable: unreachable)
    if status == "unknown" { return .unknown }
    if thread.runtimeIsActive, StatusShell.isWorkActive(status) {
      // A run blocked on the person waits on them, not on its work.
      if thread.awaitingPerson != nil { return .person }
      return thread.isStalled(now: now) ? .stalled : .working
    }
    return thread.lostWork != nil ? .stalled : .idle
  }

  /// Resolved, archived or deleted: the person dealt with it.
  private func putAway(_ thread: StatusShell) -> Bool { thread.isArchived || thread.isDeleted || thread.isSettled }

  /// The direct children of `parent` that are at work, stalled, or finished
  /// unread. A child counts once however deep the work below it is.
  func delegation(of parent: StatusShell) -> Delegation {
    if unreachable.contains(parent.environmentId) { return Delegation() }
    var seen: Set<String> = [parent.id]
    func below(_ thread: StatusShell, depth: Int) -> (working: Bool, stalled: Bool) {
      var result = (working: false, stalled: false)
      if depth > 16 { return result }
      for child in children[thread.id] ?? [] {
        guard seen.insert(child.id).inserted else { continue }
        let own = ownWork(child, parent: thread)
        let deeper = below(child, depth: depth + 1)
        result.working = result.working || own == .working || deeper.working
        result.stalled = result.stalled || (own == .stalled && !putAway(child)) || deeper.stalled
      }
      return result
    }
    let parentActive = parent.runtimeIsActive
    // A child that finished inside the parent's run was read in that turn.
    let parentRun = parent.latestRun
    let parentEnded = parentRun?.completedAt ?? parentRun?.startedAt ?? parentRun?.requestedAt
    var state = Delegation()
    for child in children[parent.id] ?? [] {
      guard seen.insert(child.id).inserted else { continue }
      let own = ownWork(child, parent: parent)
      let deeper = below(child, depth: 1)
      if own == .working || deeper.working { state.working += 1 }
      else if putAway(child) || own == .unknown { continue }
      else if own == .stalled || deeper.stalled {
        state.stalled += 1
        state.stalledIds.append(child.id)
      }
      else if own == .idle, !parentActive, let parentEnded {
        // A cancelled or stopped run left no result to read.
        if let run = child.latestRun, run.status == .completed || run.status == .failed, let ended = run.completedAt, ended > parentEnded {
          state.unread += 1
        }
      }
    }
    return state
  }

  // MARK: - Dependency nodes

  private enum NodeStatus { case working, waiting, needsYou, failed, stalled, stopped, paused, planned, completed, unknown
    var isActive: Bool { self == .working || self == .waiting || self == .needsYou }
  }

  /// One dependency's status (`classifyDependencyShellStatus`).
  private func status(of thread: StatusShell, parent: StatusShell?, coordinatorThreadId: String? = nil) -> NodeStatus {
    if unreachable.contains(thread.environmentId) { return .unknown }
    if thread.isArchived || thread.isSettled { return .completed }
    let sub = thread.subagentStatus(parent: parent, unreachable: unreachable)
    if sub == "unknown" { return .unknown }
    let question = StatusAttention.subagentQuestionWait(thread, lead: parent, coordinatorThreadId: coordinatorThreadId)
    if thread.awaitingPerson != nil, question != .settled {
      if question == .lead || (!thread.runtimeFailed && !thread.isStopped && !["failed", "cancelled", "interrupted"].contains(sub)) {
        return .needsYou
      }
    }
    if thread.runtimeFailed || sub == "failed" { return .failed }
    if thread.isHeldIdle { return .stopped }
    if thread.runtimeIsActive, StatusShell.isWorkActive(sub) {
      if thread.isStalled(now: now) { return .stalled }
      return thread.runtime?.status == .waiting || thread.isWaitingOnPeerTool ? .waiting : .working
    }
    if thread.lostWork != nil { return .stalled }
    if thread.isStopped || thread.heldQueuedCount > 0 || sub == "cancelled" || sub == "interrupted" { return .stopped }
    if StatusAttention.dependencyWait(thread) != nil || !thread.activeWatchedPullRequests.isEmpty { return .waiting }
    switch LifecycleEvaluation.evaluate(thread, now: now) {
    case .needsYou?: return .needsYou
    case .stopped?: return .stopped
    case .unknown?, .expired?, .superseded?: return .unknown
    case .waitingObligation?, .waitingGate?: return .waiting
    default: break
    }
    if thread.isPaused(now: now) { return .paused }
    if thread.latestRun == nil, thread.runtime == nil || thread.runtime?.status == .idle, thread.shell.nativeSubagentStatus != "completed" {
      return .planned
    }
    return .completed
  }

  /// Whether any dependency below `root` is working, waiting or asking the
  /// person: its peer-thread wait, nested subagents, pending background work,
  /// watched pull requests, recorded obligations and gates, or a reported
  /// wait, followed through every hop. The desktop's `activeCount > 0`.
  func hasActiveDependency(_ root: StatusShell) -> Bool {
    if unreachable.contains(root.environmentId) { return false }
    var visited: Set<String> = [root.id]
    return walk(root, depth: 1, visited: &visited)
  }

  private func walk(_ current: StatusShell, depth: Int, visited: inout Set<String>) -> Bool {
    if depth > 8 { return false }
    var represented: Set<String> = []

    // 1. An explicit wait on a peer thread.
    if let waitId = current.waitTargetId {
      let target = shells[waitId]
      represented.insert(waitId)
      if visited.insert(target?.id ?? waitId).inserted {
        // A peer this phone has not loaded still holds the thread.
        guard let target else { return true }
        if status(of: target, parent: nil).isActive { return true }
        if walk(target, depth: depth + 1, visited: &visited) { return true }
      }
    }

    // 2. Nested subagents on the same machine.
    for child in children[current.id] ?? [] {
      represented.insert(child.id)
      guard visited.insert(child.id).inserted else { continue }
      if status(of: child, parent: current, coordinatorThreadId: coordinatorIds.contains(current.id) ? current.id : nil).isActive { return true }
      if walk(child, depth: depth + 1, visited: &visited) { return true }
    }

    // 3. Pending background work: workflows, monitors, commands, unlinked subagents.
    if !current.isArchived, !current.isSettled, !current.runtimeFailed, !current.isHeldIdle {
      for task in current.shell.pendingBackgroundTasks {
        if task.kind == .subagent, let child = task.childThreadId, !child.isEmpty, represented.contains(child) { continue }
        return true
      }
    }

    // 4. Watched pull requests.
    if !current.activeWatchedPullRequests.isEmpty { return true }

    let open = !current.isArchived && !current.isDeleted && !current.isSettled && !current.isStopped &&
      !current.isHeldIdle && !current.runtimeFailed && !current.runtimeIsActive

    // 4b. Recorded obligations and pending gates.
    if open {
      let lifecycle = LifecycleEvaluation.evaluate(current, now: now)
      switch lifecycle {
      case .waitingObligation?, .needsYou?:
        for obligation in lifecycle?.obligations ?? [] {
          if obligation.kind == "stopped" || obligation.kind == "unknown" || obligation.needsUserOutput { continue }
          let refs = LifecycleEvaluation.threadRefs(obligation.owner) + LifecycleEvaluation.threadRefs(obligation.nextEvent)
          let direct = shells[obligation.owner.trimmingCharacters(in: .whitespacesAndNewlines)]
          let matchedRef = direct?.id ?? refs.first { shells[$0] != nil } ?? refs.first
          guard let target = direct ?? matchedRef.flatMap({ shells[$0] }) else {
            // A named thread this phone has not loaded, or an outside owner: waiting.
            return true
          }
          if status(of: target, parent: nil).isActive {
            if visited.insert(target.id).inserted { return true }
          } else {
            // The obligation stays open while the peer it names is quiet.
            return true
          }
        }
      case .waitingGate?:
        return true
      default:
        break
      }
    }

    // 5. A wait the latest report names, unless the thread is a finished subagent.
    let terminalSubagent = current.shell.isSubagent && StatusShell.terminalSubagentStatuses.contains(current.subagentStatus())
    if open, !terminalSubagent {
      let wait = current.shell.reportedWait?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
      if !wait.isEmpty { return true }
      if let blocker = current.shell.reportedBlocker, !ThreadAttention.isNoBlockerText(blocker), current.blockerWait != nil {
        return true
      }
    }
    return false
  }
}
