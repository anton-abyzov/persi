import Foundation
import SWCWire

/// The desktop's rules for what asks the person and what a quiet thread waits
/// on, over the derived runtime (packages/client-runtime/src/state/projectAttention.ts
/// and packages/shared/src/projectAttention.ts). The report text rules are the
/// ones `ThreadAttention` already ports.
enum StatusAttention {
  static let coordinatorPrefix = "project-coordinator:"

  /// A child's report is read by an agent, not the person (`reportsToParentAgent`).
  static func reportsToParentAgent(_ thread: StatusShell, coordinatorThreadId: String?) -> Bool {
    ThreadAttention.reportsToParentAgent(thread.shell, coordinatorIds: coordinatorThreadId.map { [$0] } ?? [])
  }

  /// An ordinary question card a nested subagent's lead may answer
  /// (`isLeadHandledPendingRequest`): not a secret, payment, send or other
  /// person-only card, and not an unreadable-page card.
  static func isLeadHandled(_ request: PendingRuntimeRequestSummary?) -> Bool {
    guard let request, request.kind == .userInput else { return false }
    let personOnly = request.unreadablePage != true && (request.secretRequest == true || ThreadAttention.isPersonOnlyQuestionCard(request.id))
    return !personOnly
  }

  enum QuestionWait { case lead, settled }

  /// Who an open question on a worker's own subagent waits on
  /// (`subagentQuestionWait`): its lead while either still works, settled once
  /// the lead completed a turn that began after the asker's run ended, nil
  /// when the person must answer.
  static func subagentQuestionWait(_ asker: StatusShell, lead: StatusShell?, coordinatorThreadId: String?) -> QuestionWait? {
    guard let pending = asker.shell.pendingRuntimeRequest, isLeadHandled(pending),
          reportsToParentAgent(asker, coordinatorThreadId: coordinatorThreadId) else { return nil }
    guard asker.awaitingPerson?.kind == .answer else { return nil }
    let leadAlive = lead.map { !$0.isArchived && !$0.isDeleted } ?? false
    if pending.unreadablePage == true || asker.shell.isAdvisorThread {
      return asker.runtimeIsActive || (leadAlive && lead?.runtimeIsActive == true) ? .lead : .settled
    }
    guard leadAlive, let lead else { return nil }
    if let coordinatorThreadId, lead.id == coordinatorThreadId { return nil }
    if asker.runtimeIsActive || lead.runtimeIsActive { return .lead }
    let askerEnded = asker.latestRun?.completedAt
    let leadStarted = lead.latestRun?.startedAt ?? lead.latestRun?.requestedAt
    if let askerEnded, let leadStarted, leadStarted > askerEnded, lead.latestRun?.status == .completed { return .settled }
    return nil
  }

  /// One thread's requests to the person, as `observeProjectThread` records them.
  struct Observation {
    var excluded: Bool
    var settled: Bool
    var settledAt: Date?
    var active: Bool
    /// When each request was made; nil when that is not known.
    var requests: [Date?]

    /// `classifyProjectActions(...).length > 0`: a resolved thread reopens
    /// only for a request made after it was resolved.
    var hasActions: Bool {
      if excluded { return false }
      return requests.contains { created in
        !settled || (settledAt != nil && created != nil && created! > settledAt!)
      }
    }
  }

  static func observe(_ thread: StatusShell, questionGoesToLead: Bool, coordinatorThreadId: String?) -> Observation {
    let reportsToAgent = reportsToParentAgent(thread, coordinatorThreadId: coordinatorThreadId)
    let pending = thread.shell.pendingRuntimeRequest
    let suppressedPending = pending != nil && reportsToAgent &&
      (pending?.unreadablePage == true || (thread.shell.isAdvisorThread && isLeadHandled(pending)))
    let person = pending == nil || questionGoesToLead || suppressedPending ? nil : thread.awaitingPerson
    var requests: [Date?] = []
    if person != nil, let pending {
      // Reopening is not a fresh ask: a restored card keeps the original question's time.
      requests.append(pending.id.hasPrefix("update-reopen") ? pending.reopenedFromAskedAt : pending.createdAt)
    }
    if thread.shell.hasActionableProposedPlan && !reportsToAgent { requests.append(nil) }
    // A final report can still ask for a decision after the request closed.
    // A child's report that an agent reads is its parent's to relay.
    if let blocker = thread.shell.reportedBlocker, !blocker.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
       !ThreadAttention.isNoBlockerText(blocker), !reportsToAgent,
       thread.blockerWait == nil, !thread.runtimeIsActive, person == nil {
      requests.append(nil)
    }
    if person == nil, let stop = usageLimitStop(thread, coordinatorThreadId: coordinatorThreadId) { requests.append(stop) }
    // A held queue is not a request to the person: an agent or the person
    // resumes it, and the row says "Queue held".
    return Observation(
      excluded: thread.isArchived || thread.isDeleted,
      settled: thread.isSettled,
      settledAt: thread.shell.settledAt,
      active: thread.runtimeIsActive,
      requests: requests
    )
  }

  /// A turn a usage limit stopped with nothing run since, on the copy that
  /// runs it: the time it stopped, or `.some(nil)` when that is unknown.
  static func usageLimitStop(_ thread: StatusShell, coordinatorThreadId: String?) -> Date?? {
    guard let runtime = thread.runtime, runtime.status == .failed, runtime.lastErrorClass == .usageLimit else { return nil }
    if thread.shell.executionState == .fenced { return nil }
    if let machine = thread.shell.executionMachineId, machine != thread.environmentId { return nil }
    if reportsToParentAgent(thread, coordinatorThreadId: coordinatorThreadId) { return nil }
    return .some(runtime.lastErrorAt ?? thread.latestRun?.completedAt)
  }

  /// A resolved conversation settles the asks of the subagents folded into it
  /// (`inheritRootSettlement`): only a later request reopens it.
  static func inheritRootSettlement(_ observation: Observation, threadId: String, root: StatusShell) -> Observation {
    guard root.id != threadId, root.isSettled else { return observation }
    var inherited = observation
    let rootSettledAt = root.shell.settledAt
    inherited.settledAt = observation.settled && observation.settledAt != nil && rootSettledAt != nil
      ? max(observation.settledAt!, rootSettledAt!)
      : rootSettledAt
    inherited.settled = true
    return inherited
  }

  /// Live background work on a thread whose turn ended (`threadBackgroundWait`).
  static func backgroundWait(_ thread: StatusShell) -> String? {
    let tasks = thread.shell.pendingBackgroundTasks
    if tasks.isEmpty || thread.isArchived || thread.isDeleted || thread.isSettled || thread.runtimeIsActive || thread.runtimeFailed ||
      thread.heldQueuedCount > 0 || thread.shell.hasActionableProposedPlan {
      return nil
    }
    if let blocker = thread.shell.reportedBlocker, !blocker.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
       !ThreadAttention.isNoBlockerText(blocker), !reportsToParentAgent(thread, coordinatorThreadId: nil),
       thread.blockerWait == nil {
      return nil
    }
    if tasks.allSatisfy({ $0.kind == .command }) { return "Background command running" }
    return tasks.allSatisfy { $0.kind == .subagent } ? "Waiting for subagents" : "Waiting for background work"
  }

  /// What a thread waits on other than the person (`threadDependencyWait`).
  /// A failed run waits on nothing. An empty string is a wait the desktop
  /// counts but does not name, so it is kept apart from nil.
  static func dependencyWait(_ thread: StatusShell) -> String? {
    if thread.isArchived || thread.isDeleted || thread.isSettled || thread.runtimeFailed { return nil }
    if let background = backgroundWait(thread) { return background }
    if thread.shell.isSubagent, StatusShell.terminalSubagentStatuses.contains(thread.subagentStatus()) { return nil }
    if thread.runtime?.status == .waiting {
      if let wait = thread.shell.activeWork?.waitThreadId, !wait.isEmpty { return "Waiting for subagents" }
      return thread.labelWait ?? "Waiting for background work"
    }
    if thread.runtimeIsActive || reportsToParentAgent(thread, coordinatorThreadId: nil) { return nil }
    if let blocker = thread.shell.reportedBlocker, !blocker.isEmpty, !ThreadAttention.isNoBlockerText(blocker), thread.blockerWait == nil {
      return nil
    }
    return thread.shell.reportedWait ?? thread.blockerWait
  }

  /// The words a root goes by while a subagent's question waits on its lead.
  static let subagentQuestionWaitLabel = "Waiting for subagents"

  /// What every subagent below a listed thread lifts to it
  /// (`aggregateProjectAttention` for one live machine): whether any of them,
  /// or the thread itself, asks the person, and the waits they name.
  struct Root {
    var hasActions = false
    var waits: [String] = []
  }

  /// - Parameters:
  ///   - roots: Each root thread's project coordinator id, by thread id.
  static func aggregate(shells: [String: StatusShell], order: [StatusShell], roots rootCoordinators: [String: String?]) -> [String: Root] {
    var roots: [String: Root] = [:]
    for (id, _) in rootCoordinators where shells[id].map({ !$0.isArchived && !$0.isDeleted }) == true { roots[id] = Root() }
    for thread in order where !thread.isArchived && !thread.isDeleted {
      var current = thread
      var visited: Set<String> = []
      var rootId: String? = roots[current.id] == nil ? nil : current.id
      while rootId == nil, current.shell.isSubagent || current.shell.lineage.parentThreadId != nil || current.shell.forkedFrom?["type"]?.stringValue == "run" {
        guard visited.insert(current.id).inserted else { break }
        guard let parentId = current.leadThreadId, let parent = shells[parentId] else { break }
        if parent.isArchived || parent.isDeleted { break }
        current = parent
        if roots[current.id] != nil { rootId = current.id }
      }
      guard let rootId, let rootShell = shells[rootId] else { continue }
      if roots[thread.id] == nil, !thread.shell.isSubagent { continue }
      let coordinator = rootCoordinators[rootId] ?? nil
      let lead = thread.leadThreadId.flatMap { shells[$0] }
      let question = subagentQuestionWait(thread, lead: lead, coordinatorThreadId: coordinator)
      let observation = inheritRootSettlement(observe(thread, questionGoesToLead: question != nil, coordinatorThreadId: coordinator), threadId: thread.id, root: rootShell)
      if observation.hasActions { roots[rootId]?.hasActions = true }
      // A root whose own run failed reads as failed, even with a subagent still waiting.
      let wait: String? = observation.settled || rootShell.runtimeFailed
        ? nil
        : question == .lead ? subagentQuestionWaitLabel : dependencyWait(thread)
      if let wait, !wait.isEmpty, roots[rootId]?.waits.contains(wait) == false { roots[rootId]?.waits.append(wait) }
    }
    return roots
  }
}
