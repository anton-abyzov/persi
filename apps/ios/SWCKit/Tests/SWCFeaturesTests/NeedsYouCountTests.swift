import Foundation
import Testing
import SWCWire
import SWCSync
@testable import SWCFeatures

/// Every Needs-you count on the phone (the badge, notification clearing,
/// the project list and its header) counts exactly the desktop's needs_you.
@MainActor
@Suite("Needs-you counts") struct NeedsYouCountTests {
  static let at = "2026-11-10T15:00:00.000Z"

  static func shell(_ id: String, _ change: (inout ThreadShell) -> Void) throws -> ThreadShell {
    let json: [String: Any] = [
      "createdBy": "user", "id": id, "projectId": "proj", "title": id,
      "providerInstanceId": "claude", "modelSelection": ["instanceId": "claude", "model": "claude-opus-5-5"],
      "runtimeMode": "full-access", "interactionMode": "default",
      "lineage": ["parentThreadId": NSNull(), "relationshipToParent": NSNull(), "rootThreadId": id] as [String: Any],
      "latestRunId": "run-\(id)", "status": "completed", "hasActionableProposedPlan": false,
      "pendingBackgroundTasks": [Any](), "providerInstanceHistory": [Any](),
      "itemCount": 2, "visibleItemCount": 2, "createdAt": at, "updatedAt": at,
    ]
    var thread = try WireCoding.decoder.decode(ThreadShell.self, from: JSONSerialization.data(withJSONObject: json))
    change(&thread)
    return thread
  }

  static func rows() throws -> [ThreadSummary] {
    let threads = [
      try shell("failed") { $0.status = .failed; $0.lastError = "exit 1"; $0.lastErrorClass = .providerError },
      try shell("held") { $0.status = .interrupted; $0.heldQueuedCount = 1 },
      try shell("finished") { _ in },
      try shell("asks") { $0.pendingRuntimeRequest = PendingRuntimeRequestSummary(id: "req", kind: .userInput, createdAt: WireCoding.parseDate(at)!) },
      try shell("decision") { $0.status = .failed; $0.lastErrorClass = .providerError; $0.reportedBlocker = "Which file should I keep?" },
    ]
    let project = ProjectShell(id: "proj", title: "Counts", workspaceRoot: "/srv/counts", createdAt: at, updatedAt: at)
    let machine = ShellSummaries.Machine(environmentId: "env", label: "Mac", online: true, snapshot: ShellSnapshot(threads: threads, projects: [project]))
    return ShellSummaries.build([machine]).threadsByProject.values.flatMap { $0 }
  }

  @Test func onlyNeedsYouIsCounted() throws {
    let rows = try Self.rows()
    let state = Dictionary(uniqueKeysWithValues: rows.map { ($0.ref.threadId, $0.state) })
    #expect(state == ["failed": .failed, "held": .stopped, "finished": .finished, "asks": .needsYou, "decision": .needsYou])
    let waiting = Set(["asks", "decision"])
    #expect(Set(rows.filter(\.needsAttention).map(\.ref.threadId)) == waiting)
    #expect(Set(ThreadGroups(rows).needsYou.map(\.ref.threadId)) == waiting)

    var machine = MachineSummary(id: "env", label: "Mac", status: .connected)
    machine.caughtUpAt = Date(timeIntervalSince1970: 2_000)
    let plan = NotificationReconcile.plan(machines: [machine], threads: rows, unloaded: [], isLoading: false, since: Date(timeIntervalSince1970: 1_000))
    // The badge counts the two asks; a failed run or a held queue alone clears its notification.
    #expect(plan.badge == 2)
    #expect(Set(plan.notWaiting.map(\.threadId)) == ["failed", "held", "finished"])
  }
}
