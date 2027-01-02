import Foundation
import SwiftUI
import Testing
import SWCTransport
import SWCWire
@testable import SWCSync
@testable import Weave

/// Reproducible startup, cache decode, and first-paint rendering benchmarks.
/// Run with `SWC_PERF=1 swift test --filter StartupBenchmarkTests` to capture
/// before/after metrics across cold start, pre-connection hydration, and render paths.
@MainActor
@Suite struct StartupBenchmarkTests {
  private static func ms(_ duration: Duration) -> Double {
    let c = duration.components
    return Double(c.seconds) * 1_000.0 + Double(c.attoseconds) / 1e15
  }

  /// Realistic 1,000-thread shell snapshot across 5 projects.
  private static func largeShellSnapshot(machineIndex: Int, threadCount: Int) throws -> ShellSnapshot {
    let projects = try (0..<5).map { p in
      try TestData.project(id: "proj_\(machineIndex)_\(p)", title: "Project \(machineIndex)-\(p)", root: "/Users/dev/proj-\(machineIndex)-\(p)")
    }
    let threads = try (0..<threadCount).map { t in
      try TestData.thread(
        id: "thr_\(machineIndex)_\(t)",
        projectId: "proj_\(machineIndex)_\(t % 5)",
        title: "Investigate mobile startup performance task #\(t)",
        updatedAt: "2026-12-28T10:\(String(format: "%02d", (t / 60) % 60)):\(String(format: "%02d", t % 60)).123Z"
      )
    }
    return ShellSnapshot(snapshotSequence: 42, threads: threads, projects: projects)
  }

  @Test(.enabled(if: ProcessInfo.processInfo.environment["SWC_PERF"] != nil))
  func benchmarkWireShellDecodeAndDateParsing() throws {
    let snapshot = try Self.largeShellSnapshot(machineIndex: 0, threadCount: 1_000)
    let encoded = try WireCoding.encoder.encode(snapshot)
    let clock = ContinuousClock()
    let runs = 5
    // Warm up once
    _ = try WireCoding.decoder.decode(ShellSnapshot.self, from: encoded)
    let decodeElapsed = clock.measure {
      for _ in 0..<runs {
        _ = try? WireCoding.decoder.decode(ShellSnapshot.self, from: encoded)
      }
    }
    let samples = (0..<2_000).map { i in
      "2026-12-28T10:\(String(format: "%02d", (i / 60) % 60)):\(String(format: "%02d", i % 60)).\(String(format: "%03d", i % 1000))Z"
    }
    let dateElapsed = clock.measure {
      for _ in 0..<runs {
        for s in samples { _ = WireCoding.parseDate(s) }
      }
    }
    print(String(format: "PERF_BENCH wire_shell_decode_1000_threads_ms=%.2f bytes=%d", Self.ms(decodeElapsed) / Double(runs), encoded.count))
    print(String(format: "PERF_BENCH wire_date_parse_2000_ms=%.2f", Self.ms(dateElapsed) / Double(runs)))
  }

  @Test(.enabled(if: ProcessInfo.processInfo.environment["SWC_PERF"] != nil))
  func benchmarkMarkdownFirstPaintAndTableLayout() throws {
    let blocks: [String] = (0..<60).map { i in
      switch i % 4 {
      case 0:
        return "Checked `apps/ios/SWCKit/Sources/SWCSync/LiveEngine.swift` line \(i * 12) and verified **cold start** hydration against https://persi.dev/docs/startup-\(i) for issue #\(1000 + i)."
      case 1:
        return "Updated `FleetCache` and `ThreadSnapshotCache` so the last conversation stays visible immediately on launch without waiting on WebSocket handshake."
      case 2:
        return "See [release notes](https://github.com/anton-abyzov/persi/pull/\(2200 + i)) and `/Users/dev/project/report-\(i).md` for full timings and frame budgets."
      default:
        return "Step \(i): parallelize shell decode, reuse shared link detector, and keep scroll anchor pinned when live updates reconcile."
      }
    }
    let tableCells = (0..<200).map { i in
      "[Row \(i) metric](https://example.com/\(i)) with `code_\(i)` and **bold** value"
    }
    let clock = ContinuousClock()
    // Cold inline render across 60 distinct blocks (unique suffix avoids prior run cache hits)
    let nonce = UUID().uuidString.prefix(8)
    let uniqueBlocks = blocks.map { "\($0) [\(nonce)]" }
    let inlineElapsed = clock.measure {
      for b in uniqueBlocks {
        _ = MarkdownInline.render(b, dynamicTypeSize: .large)
      }
    }
    let warmElapsed = clock.measure {
      for b in uniqueBlocks {
        _ = MarkdownInline.render(b, dynamicTypeSize: .large)
      }
    }
    let tableElapsed = clock.measure {
      for _ in 0..<5 {
        for cell in tableCells {
          _ = MarkdownTableView.visibleLength(cell)
        }
      }
    }
    print(String(format: "PERF_BENCH markdown_inline_60_blocks_cold_ms=%.2f", Self.ms(inlineElapsed)))
    print(String(format: "PERF_BENCH markdown_inline_60_blocks_warm_ms=%.2f", Self.ms(warmElapsed)))
    print(String(format: "PERF_BENCH markdown_table_visible_length_200_cells_ms=%.2f", Self.ms(tableElapsed) / 5.0))
  }

  @Test(.enabled(if: ProcessInfo.processInfo.environment["SWC_PERF"] != nil))
  func benchmarkColdStartWithFleetCacheAndSimulatedWan() async throws {
    let dir = FileManager.default.temporaryDirectory.appendingPathComponent("swc-bench-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: dir) }

    let registry = MachineRegistry(fileURL: dir.appendingPathComponent("machines.json"))
    let fleetDir = dir.appendingPathComponent("Fleet")
    let cache = FleetCache(directory: fleetDir)
    let threadCache = ThreadSnapshotCache(fleetDirectory: fleetDir)
    let launchStore = LaunchSnapshotStore(fleetDirectory: fleetDir)
    let env0 = FakeMachine.environmentId
    var creds: [CredentialKey: MachineCredential] = [:]
    var launchShells: [String: ShellSnapshot] = [:]
    var labels: [String: String] = [:]
    var lastSeen: [String: Date] = [:]

    // 6 machines, 150 threads each = 900 cached threads
    for m in 0..<6 {
      let env = m == 0 ? env0 : "env-bench-\(m)"
      let url = "http://192.168.1.\(20 + m):8319"
      let route = try #require(MachineRoute(httpBase: url))
      try await registry.upsert(MachineRecord(environmentId: env, label: "Mac-\(m)", routes: [route]))
      creds[CredentialKey(environmentId: env, issuer: url)] = MachineCredential(
        token: "tok-\(m)",
        expiresAt: Date().addingTimeInterval(30 * 86_400),
        permissions: ["orchestration:read", "orchestration:operate"]
      )
      let shell = try Self.largeShellSnapshot(machineIndex: m, threadCount: 150)
      await cache.saveSnapshot(shell, for: env)
      await cache.setLastSeen(Date().addingTimeInterval(-60), for: env)
      launchShells[env] = shell
      labels[env] = "Mac-\(m)"
      lastSeen[env] = Date().addingTimeInterval(-60)
    }

    // Seed the prior session's last-opened thread + LaunchSnapshot (normal warm relaunch state)
    let target = ChatTarget.thread(ThreadRef(environmentId: env0, threadId: "thr_1"))
    let proj = try #require(TestData.threadState().projection)
    let cachedThread = CachedThreadSnapshot(
      environmentId: env0,
      threadId: proj.thread.id,
      cachedAt: Date(),
      title: proj.thread.title,
      subtitle: "Project 0-0 · Mac-0",
      machineLabel: "Mac-0",
      projection: proj
    )
    _ = await threadCache.save(cachedThread)
    _ = await launchStore.save(LaunchSnapshot(
      savedAt: Date(),
      home: Set(labels.keys),
      labels: labels,
      lastSeen: lastSeen,
      shells: launchShells,
      lastTarget: target,
      lastThread: cachedThread
    ))

    let machine = FakeMachine()
    let inner = machine.http()
    // Simulated WAN/Connect latency: 1200ms before first HTTP answer
    let simulatedLatency: Duration = .milliseconds(1_200)
    let http = FakeHTTP { request in
      try await Task.sleep(for: simulatedLatency)
      let (data, response) = try await inner.send(request)
      return (response.statusCode, String(decoding: data, as: UTF8.self))
    }
    let connector = FakeConnector(machine)

    let clock = ContinuousClock()
    let t0 = clock.now
    let engine = LiveEngine(
      registry: registry,
      credentials: InMemoryCredentialStore(creds),
      http: MachineHTTP(transport: http),
      connector: connector,
      options: LiveEngine.Options(
        publishInterval: .milliseconds(50),
        socketWait: .seconds(5),
        retryDelay: .milliseconds(10),
        connection: MachineConnection.Configuration(
          probeStagger: .milliseconds(5),
          stableConnection: .zero,
          sleepBeforeRetry: { _ in try await Task.sleep(for: .seconds(60)) }
        ),
        monitorsNetwork: false,
        resubscribeDelay: .milliseconds(5),
        resubscribeMaximum: .milliseconds(20)
      ),
      fleetCache: cache,
      threadCache: threadCache,
      launchStore: launchStore
    )
    let model = AppModel(engine: engine)
    defer { engine.setActive(false) }

    let frame0Ms = Self.ms(clock.now - t0)
    let frame0Machines = model.machines.count
    let frame0Threads = model.recentThreads.count
    let session = model.session(for: target)
    let frame0SessionLoaded = session.isLoaded
    let frame0SessionRows = session.rows.count

    engine.open(session)

    var fleetVisibleMs: Double?
    var lastStateVisibleMs: Double?
    var liveConnectedMs: Double?
    let deadline = clock.now + .seconds(10)
    while clock.now < deadline {
      let nowMs = Self.ms(clock.now - t0)
      if fleetVisibleMs == nil, !model.machines.isEmpty, !model.recentThreads.isEmpty {
        fleetVisibleMs = nowMs
      }
      if lastStateVisibleMs == nil, session.isLoaded, !session.rows.isEmpty {
        lastStateVisibleMs = nowMs
      }
      if liveConnectedMs == nil, session.machineOnline, session.isLoaded, !session.isStale {
        liveConnectedMs = nowMs
        break
      }
      try await Task.sleep(for: .milliseconds(5))
    }

    print(String(
      format: "PERF_BENCH cold_start_frame0_ms=%.2f frame0_machines=%d frame0_threads=%d frame0_loaded=%@ frame0_rows=%d",
      frame0Ms, frame0Machines, frame0Threads, frame0SessionLoaded ? "true" : "false", frame0SessionRows
    ))
    print(String(
      format: "PERF_BENCH cold_start_fleet_visible_ms=%.2f last_state_visible_ms=%.2f live_connected_ms=%.2f",
      fleetVisibleMs ?? -1, lastStateVisibleMs ?? -1, liveConnectedMs ?? -1
    ))
    #expect(fleetVisibleMs != nil)
    #expect(lastStateVisibleMs != nil)
  }

  /// Upgrade cold start: only legacy per-machine FleetCache snapshots exist (no launch.json yet).
  /// Measures the speedup from concurrent FleetCache preload + fast RFC3339 date decoding alone.
  @Test(.enabled(if: ProcessInfo.processInfo.environment["SWC_PERF"] != nil))
  func benchmarkColdStartLegacyFleetCacheOnly() async throws {
    let dir = FileManager.default.temporaryDirectory.appendingPathComponent("swc-bench-legacy-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: dir) }

    let registry = MachineRegistry(fileURL: dir.appendingPathComponent("machines.json"))
    let fleetDir = dir.appendingPathComponent("Fleet")
    let cache = FleetCache(directory: fleetDir)
    let env0 = FakeMachine.environmentId
    var creds: [CredentialKey: MachineCredential] = [:]

    for m in 0..<6 {
      let env = m == 0 ? env0 : "env-bench-\(m)"
      let url = "http://192.168.1.\(20 + m):8319"
      let route = try #require(MachineRoute(httpBase: url))
      try await registry.upsert(MachineRecord(environmentId: env, label: "Mac-\(m)", routes: [route]))
      creds[CredentialKey(environmentId: env, issuer: url)] = MachineCredential(
        token: "tok-\(m)",
        expiresAt: Date().addingTimeInterval(30 * 86_400),
        permissions: ["orchestration:read", "orchestration:operate"]
      )
      let shell = try Self.largeShellSnapshot(machineIndex: m, threadCount: 150)
      await cache.saveSnapshot(shell, for: env)
      await cache.setLastSeen(Date().addingTimeInterval(-60), for: env)
    }

    let machine = FakeMachine()
    let clock = ContinuousClock()
    let t0 = clock.now
    let engine = LiveEngine(
      registry: registry,
      credentials: InMemoryCredentialStore(creds),
      http: MachineHTTP(transport: FakeHTTP { _ in
        try await Task.sleep(for: .seconds(5))
        return (503, "")
      }),
      connector: FakeConnector(machine),
      options: LiveEngine.Options(publishInterval: .milliseconds(5), monitorsNetwork: false),
      fleetCache: cache
    )
    let model = AppModel(engine: engine)
    defer { engine.setActive(false) }

    var fleetVisibleMs: Double?
    let deadline = clock.now + .seconds(5)
    while clock.now < deadline {
      if !model.machines.isEmpty, !model.recentThreads.isEmpty {
        fleetVisibleMs = Self.ms(clock.now - t0)
        break
      }
      try await Task.sleep(for: .milliseconds(2))
    }
    print(String(format: "PERF_BENCH legacy_fleet_cache_visible_ms=%.2f threads=%d", fleetVisibleMs ?? -1, model.recentThreads.count))
    #expect(fleetVisibleMs != nil)
  }
}
