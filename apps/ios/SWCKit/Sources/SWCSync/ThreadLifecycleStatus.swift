import Foundation
import SWCWire

/// What a thread's delivery receipt says now, against the phone's clock and
/// the thread's latest run. A port of `evaluateLifecycleSummary` in
/// packages/client-runtime/src/state/threadLifecycleStatus.ts.
enum LifecycleEvaluation {
  case needsYou(ThreadLifecycleSummary.Obligation, all: [ThreadLifecycleSummary.Obligation])
  case stopped(ThreadLifecycleSummary.Obligation, all: [ThreadLifecycleSummary.Obligation])
  case unknown(ThreadLifecycleSummary.Obligation, all: [ThreadLifecycleSummary.Obligation])
  case waitingObligation(ThreadLifecycleSummary.Obligation, all: [ThreadLifecycleSummary.Obligation])
  case waitingGate(ThreadLifecycleSummary.PendingGate)
  case expired
  case superseded
  case scopedReady
  case verifiedUnsettled

  static func evaluate(_ thread: StatusShell, now: Date) -> LifecycleEvaluation? {
    guard let summary = thread.shell.lifecycleSummary else { return nil }
    let run = thread.latestRun
    let latestCompleted = run?.status == .completed
    let expectedRevision = summary.threadLifecycleRevision ?? run?.runId
    let matchesCurrentRun = latestCompleted && summary.runId == run?.runId && summary.acceptanceRevision == expectedRevision
    let requested = WireCoding.parseDate(summary.requestedAt)
    let recorded = WireCoding.parseDate(summary.recordedAt)
    let validUntil = WireCoding.parseDate(summary.validUntil)
    let hasCurrentWindow: Bool = {
      guard let requested, let recorded, let validUntil else { return false }
      return recorded >= requested && recorded <= now && validUntil > now && validUntil > recorded
    }()
    let isCurrentReceipt = matchesCurrentRun && hasCurrentWindow

    // Unresolved goal work stays visible across turns. With a current receipt,
    // goal and turn obligations combine, so a pending goal never hides a
    // concrete user action or stop hold from this turn.
    let goal = summary.goalObligations
    let receipt = isCurrentReceipt ? summary.obligations : []
    if !goal.isEmpty || !receipt.isEmpty {
      let prioritized = receipt + goal
      let all = goal + receipt
      if let stopped = prioritized.first(where: { $0.kind == "stopped" }) { return .stopped(stopped, all: all) }
      // Only current evidence promotes an obligation into Needs you.
      if isCurrentReceipt, let asks = prioritized.first(where: \.needsUserOutput) { return .needsYou(asks, all: all) }
      if let unknown = prioritized.first(where: { $0.kind == "unknown" }) { return .unknown(unknown, all: all) }
      return .waitingObligation(goal.first ?? receipt[0], all: all)
    }
    guard latestCompleted else { return nil }
    guard matchesCurrentRun else { return .superseded }
    guard hasCurrentWindow else { return .expired }
    if let gate = summary.pendingGates.first { return .waitingGate(gate) }
    if summary.scopedDeploymentExempt == true { return .scopedReady }
    return .verifiedUnsettled
  }

  /// The obligations behind a waiting or Needs-you verdict.
  var obligations: [ThreadLifecycleSummary.Obligation] {
    switch self {
    case let .needsYou(_, all), let .stopped(_, all), let .unknown(_, all), let .waitingObligation(_, all): all
    default: []
    }
  }

  /// Thread ids (`mcp:…`, `thread:…`, `project-coordinator:…`) named in an
  /// obligation's owner or next event (`extractLifecycleThreadRefs`).
  static func threadRefs(_ text: String) -> [String] {
    var unique: [String] = []
    for match in text.matches(of: refPattern) {
      var cleaned = String(match.output)
      while let last = cleaned.last, ".,;:)".contains(last) { cleaned.removeLast() }
      if !cleaned.isEmpty, !unique.contains(cleaned) { unique.append(cleaned) }
    }
    return unique
  }

  nonisolated(unsafe) private static let refPattern = /\b(?:mcp|thread|project-coordinator):[A-Za-z0-9._:-]+/
}
