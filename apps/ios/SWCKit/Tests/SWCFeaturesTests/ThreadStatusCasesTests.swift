import Foundation
import Testing
import SWCWire
import SWCSync
@testable import SWCFeatures

/// The desktop's thread states, from packages/shared/src/threadStatus.cases.json,
/// which the desktop's own Threads pane pipeline writes
/// (apps/web/src/studio/threadStatusCases.ts). Each scenario's shells go
/// through the phone's wire decoder, listing rule and status engine, and must
/// come out listed, grouped and stated exactly as on the desktop. Android runs
/// the same file in apps/android/sync/src/test/kotlin/com/specwithcode/sync/ThreadStatusCasesTest.kt.
@Suite("Thread status, shared cases") struct ThreadStatusCasesTests {
  struct Expectation: Decodable, Equatable { let state: String; let group: String }

  struct Scenario: Sendable, CustomTestStringConvertible {
    let name: String
    let offline: Bool
    /// Each shell exactly as a machine sends it.
    let shells: [Data]
    let expect: [String: Expectation]
    var testDescription: String { name }
  }

  struct File: Sendable {
    let environmentId: String
    let projectId: String
    let coordinatorThreadId: String
    let now: Date
    let scenarios: [Scenario]
  }

  static func sharedURL(_ name: String) -> URL {
    URL(fileURLWithPath: #filePath)
      .deletingLastPathComponent() // SWCFeaturesTests
      .deletingLastPathComponent() // Tests
      .deletingLastPathComponent() // SWCKit
      .deletingLastPathComponent() // ios
      .deletingLastPathComponent() // apps
      .deletingLastPathComponent() // repository
      .appendingPathComponent("packages/shared/src/\(name)")
  }

  static let file: File = {
    // swiftlint:disable force_try force_cast
    let root = try! JSONSerialization.jsonObject(with: Data(contentsOf: sharedURL("threadStatus.cases.json"))) as! [String: Any]
    let scenarios = (root["scenarios"] as! [[String: Any]]).map { raw in
      Scenario(
        name: raw["name"] as! String,
        offline: raw["offline"] as? Bool ?? false,
        shells: (raw["shells"] as! [Any]).map { try! JSONSerialization.data(withJSONObject: $0) },
        expect: try! JSONDecoder().decode([String: Expectation].self, from: JSONSerialization.data(withJSONObject: raw["expect"]!))
      )
    }
    return File(
      environmentId: root["environmentId"] as! String,
      projectId: root["projectId"] as! String,
      coordinatorThreadId: root["coordinatorThreadId"] as! String,
      now: WireCoding.parseDate(root["now"] as! String)!,
      scenarios: scenarios
    )
    // swiftlint:enable force_try force_cast
  }()

  /// The project's rows as the phone builds them from one machine's shells.
  static func rows(_ scenario: Scenario) throws -> [ThreadSummary] {
    let file = Self.file
    let shells = try scenario.shells.map { try WireCoding.decoder.decode(ThreadShell.self, from: $0) }
    let project = ProjectShell(
      id: file.projectId,
      title: "Status",
      workspaceRoot: "/srv/status",
      workspaceSettings: ProjectWorkspaceSettings(coordinatorThreadId: file.coordinatorThreadId),
      createdAt: "2026-11-30T09:00:00.000Z",
      updatedAt: "2026-11-30T09:00:00.000Z"
    )
    let machine = ShellSummaries.Machine(
      environmentId: file.environmentId,
      label: "Mac",
      online: !scenario.offline,
      settling: false,
      snapshot: ShellSnapshot(threads: shells, projects: [project])
    )
    let output = ShellSummaries.build([machine], now: file.now)
    return output.threadsByProject[ProjectRef(environmentId: file.environmentId, projectId: file.projectId)] ?? []
  }

  @Test(arguments: ThreadStatusCasesTests.file.scenarios)
  func statesEachThreadAsTheDesktopDoes(_ scenario: Scenario) throws {
    let rows = try Self.rows(scenario)
    #expect(Set(rows.map(\.ref.threadId)) == Set(scenario.expect.keys), "\(scenario.name): listed threads")
    for row in rows {
      guard let expected = scenario.expect[row.ref.threadId] else { continue }
      #expect(row.canonicalState != nil, "\(scenario.name): \(row.ref.threadId) has no engine state")
      #expect(row.state.rawValue == expected.state, "\(scenario.name): \(row.ref.threadId) is \(row.state.rawValue), desktop says \(expected.state)")
      #expect(row.group.rawValue == expected.group, "\(scenario.name): \(row.ref.threadId) is in \(row.group.rawValue), desktop says \(expected.group)")
      // Exactly the threads the desktop says need you count as needing you.
      #expect(row.needsAttention == (expected.state == "needs_you"), "\(scenario.name): \(row.ref.threadId) needs-you count")
    }
  }

  @Test func reachesEveryState() {
    let states = Set(Self.file.scenarios.flatMap { $0.expect.values.map(\.state) })
    #expect(states == Set(CanonicalThreadState.allCases.map(\.rawValue)))
  }

  // MARK: - The shared group file

  struct GroupsFile: Decodable {
    struct Group: Decodable { let group: String; let heading: String; let states: [String] }
    let groups: [Group]
    let foldedByDefault: [String]
    let failedFoldAfterDays: Int
  }

  @Test func groupOrderHeadingsAndStatesMatchTheSharedFile() throws {
    let shared = try JSONDecoder().decode(GroupsFile.self, from: Data(contentsOf: Self.sharedURL("threadStatusGroups.json")))
    #expect(CanonicalThreadGroup.ordered.map(\.group.rawValue) == shared.groups.map(\.group), "group order")
    #expect(CanonicalThreadGroup.ordered.map(\.heading) == shared.groups.map(\.heading), "headings")
    #expect(CanonicalThreadGroup.ordered.map { $0.states.map(\.rawValue) } == shared.groups.map(\.states), "states of each group")
    #expect(Set(CanonicalThreadGroup.foldedByDefault.map(\.rawValue)) == Set(shared.foldedByDefault), "folded by default")
    #expect(CanonicalThreadGroup.failedFoldAfterDays == shared.failedFoldAfterDays, "failed fold age")
    // Every state sits in exactly one group, and every group is listed once.
    #expect(Set(CanonicalThreadGroup.ordered.flatMap(\.states)) == Set(CanonicalThreadState.allCases))
    #expect(CanonicalThreadGroup.ordered.flatMap(\.states).count == CanonicalThreadState.allCases.count)
    #expect(Set(CanonicalThreadGroup.ordered.map(\.group)) == Set(CanonicalThreadGroup.allCases))
    for entry in shared.groups {
      for state in entry.states {
        #expect(CanonicalThreadState(rawValue: state)?.group.rawValue == entry.group, "\(state) belongs in \(entry.group)")
      }
    }
  }
}
