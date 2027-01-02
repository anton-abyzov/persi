import Foundation
import Testing
import SWCTransport
import SWCWire
@testable import SWCSync

@MainActor
@Suite("Startup Frame-0 hydration, stale-while-revalidate, and cache cleanup")
struct StartupHydrationTests {
  let env = FakeMachine.environmentId

  private func makeTempDir() throws -> URL {
    let dir = FileManager.default.temporaryDirectory
      .appendingPathComponent("swc-hydrate-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    return dir
  }

  @Test func frame0HydratesFleetAndLastThreadSynchronouslyWhilePreservingConnectingGrace() async throws {
    let dir = try makeTempDir()
    defer { try? FileManager.default.removeItem(at: dir) }

    let registry = MachineRegistry(fileURL: dir.appendingPathComponent("machines.json"))
    let route = try #require(MachineRoute(httpBase: "http://192.168.1.20:8319"))
    try await registry.upsert(MachineRecord(environmentId: env, label: "M4", routes: [route]))
    let creds = InMemoryCredentialStore([
      CredentialKey(environmentId: env, issuer: "http://192.168.1.20:8319"): MachineCredential(
        token: "tok",
        expiresAt: Date().addingTimeInterval(30 * 86_400),
        permissions: ["orchestration:read", "orchestration:operate"]
      ),
    ])

    let fleetDir = dir.appendingPathComponent("Fleet")
    let fleetCache = FleetCache(directory: fleetDir)
    let launchStore = LaunchSnapshotStore(fleetDirectory: fleetDir)
    let shell = try TestData.shell()
    await fleetCache.saveSnapshot(shell, for: env)
    await fleetCache.setHome([env])

    let proj = try #require(TestData.threadState().projection)
    let target = ChatTarget.thread(ThreadRef(environmentId: env, threadId: proj.thread.id))
    let cachedThread = CachedThreadSnapshot(
      environmentId: env,
      threadId: proj.thread.id,
      cachedAt: Date(),
      title: proj.thread.title,
      subtitle: "Project · M4",
      machineLabel: "M4",
      projection: proj
    )
    let launch = LaunchSnapshot(
      savedAt: Date(),
      home: [env],
      labels: [env: "M4"],
      lastSeen: [env: Date().addingTimeInterval(-30)],
      shells: [env: shell],
      lastTarget: target,
      lastThread: cachedThread
    )
    #expect(await launchStore.save(launch))

    let clock = ManualClock()
    let gate = AttemptGate(.hang)
    let machine = FakeMachine()
    let inner = machine.http()
    let http = FakeHTTP { request in
      while gate.current == .hang { try await Task.sleep(for: .milliseconds(5)) }
      let (data, response) = try await inner.send(request)
      return (response.statusCode, String(decoding: data, as: UTF8.self))
    }

    let engine = LiveEngine(
      registry: registry,
      credentials: creds,
      http: MachineHTTP(transport: http),
      connector: FakeConnector(machine),
      options: LiveEngine.Options(
        publishInterval: .milliseconds(5),
        socketWait: .seconds(3),
        retryDelay: .milliseconds(10),
        connection: MachineConnection.Configuration(
          probeStagger: .milliseconds(5),
          stableConnection: .zero,
          sleepBeforeRetry: { _ in try await Task.sleep(for: .seconds(60)) }
        ),
        monitorsNetwork: false,
        resubscribeDelay: .milliseconds(5),
        resubscribeMaximum: .milliseconds(20),
        connectingGrace: .seconds(3),
        now: { clock.now }
      ),
      fleetCache: fleetCache
    )

    // Synchronous Frame-0 assertions (ZERO awaits!)
    let model = AppModel(engine: engine)
    defer { engine.setActive(false) }

    #expect(model.machines.count == 1)
    #expect(model.machine(env)?.isSettling == true)
    #expect(model.machine(env)?.status == .connecting)
    #expect(model.isLoading == true)
    #expect(!model.projects.isEmpty)
    #expect(!model.recentThreads.isEmpty)

    let session = model.session(for: target)
    #expect(session.isLoaded == true)
    #expect(session.isStale == true)
    #expect(session.machineSettling == true)
    #expect(!session.showsMachineOffline)
    #expect(!session.rows.isEmpty)
    let initialRevision = session.rowsRevision
    #expect(initialRevision > 0)

    // Opening the session keeps cached rows visible and marks stale until live sync arrives.
    engine.open(session)
    #expect(session.isLoaded == true)
    #expect(session.isStale == true)
    #expect(!session.rows.isEmpty)

    // If grace expires while still unreachable, session transitions to offline while keeping cached rows.
    clock.advance(.seconds(3))
    engine.publishNow()
    #expect(session.showsMachineOffline == true)
    #expect(session.isStale == true)
    #expect(!session.rows.isEmpty)

    // Now let the network answer: live sync reconciles seamlessly with zero duplicates and clears isStale.
    gate.set(.answer)
    #expect(await until { session.machineOnline && !session.isStale && session.isLoaded })
    #expect(!session.rows.isEmpty)
    let rowIds = session.rows.map(\.id)
    #expect(Set(rowIds).count == rowIds.count)
  }

  @Test func launchSnapshotIgnoresMachinesRemovedFromRegistry() async throws {
    let dir = try makeTempDir()
    defer { try? FileManager.default.removeItem(at: dir) }

    let registry = MachineRegistry(fileURL: dir.appendingPathComponent("machines.json"))
    // Note: registry is empty (machine was removed), but launch.json still has stale data.
    let fleetDir = dir.appendingPathComponent("Fleet")
    let fleetCache = FleetCache(directory: fleetDir)
    let launchStore = LaunchSnapshotStore(fleetDirectory: fleetDir)
    let launch = LaunchSnapshot(
      savedAt: Date(),
      home: [env],
      labels: [env: "Ghost Mac"],
      shells: [env: try TestData.shell()]
    )
    #expect(await launchStore.save(launch))

    let engine = LiveEngine(
      registry: registry,
      credentials: InMemoryCredentialStore([:]),
      http: MachineHTTP(transport: FakeHTTP { _ in (500, "") }),
      connector: FakeConnector(FakeMachine()),
      options: LiveEngine.Options(monitorsNetwork: false),
      fleetCache: fleetCache
    )
    let model = AppModel(engine: engine)
    defer { engine.setActive(false) }

    // machines.json is the sole source of truth -> nothing pre-hydrated!
    #expect(model.machines.isEmpty)
    #expect(model.projects.isEmpty)
  }

  @Test func removeMachineWipesThreadCacheAndLaunchSnapshotWhileKeepingDismissed() async throws {
    let dir = try makeTempDir()
    defer { try? FileManager.default.removeItem(at: dir) }

    let registry = MachineRegistry(fileURL: dir.appendingPathComponent("machines.json"))
    let route = try #require(MachineRoute(httpBase: "http://192.168.1.20:8319"))
    try await registry.upsert(MachineRecord(environmentId: env, label: "M4", routes: [route]))
    let creds = InMemoryCredentialStore([
      CredentialKey(environmentId: env, issuer: "http://192.168.1.20:8319"): MachineCredential(
        token: "tok",
        expiresAt: Date().addingTimeInterval(30 * 86_400),
        permissions: ["orchestration:read", "orchestration:operate"]
      ),
    ])

    let fleetDir = dir.appendingPathComponent("Fleet")
    let fleetCache = FleetCache(directory: fleetDir)
    let threadCache = ThreadSnapshotCache(fleetDirectory: fleetDir)
    let launchStore = LaunchSnapshotStore(fleetDirectory: fleetDir)
    let proj = try #require(TestData.threadState().projection)
    let cachedThread = CachedThreadSnapshot(
      environmentId: env,
      threadId: proj.thread.id,
      cachedAt: Date(),
      title: proj.thread.title,
      subtitle: "P · M4",
      machineLabel: "M4",
      projection: proj
    )
    #expect(await threadCache.save(cachedThread))
    #expect(await launchStore.save(LaunchSnapshot(
      savedAt: Date(),
      home: [env],
      shells: [env: try TestData.shell()],
      lastTarget: .thread(ThreadRef(environmentId: env, threadId: proj.thread.id)),
      lastThread: cachedThread
    )))

    let machine = FakeMachine()
    let engine = LiveEngine(
      registry: registry,
      credentials: creds,
      http: MachineHTTP(transport: machine.http()),
      connector: FakeConnector(machine),
      options: LiveEngine.Options(monitorsNetwork: false),
      fleetCache: fleetCache,
      threadCache: threadCache,
      launchStore: launchStore
    )
    let model = AppModel(engine: engine)
    defer { engine.setActive(false) }

    #expect(model.machines.count == 1)
    engine.removeMachine(id: env)

    var cleaned = false
    let deadline = ContinuousClock.now + .seconds(3)
    while ContinuousClock.now < deadline {
      let threadGone = await threadCache.load(environmentId: env, threadId: proj.thread.id) == nil
      let launchGone = LaunchSnapshotStore.readSync(from: fleetDir) == nil
      let dismissed = await fleetCache.dismissed().contains(env)
      if threadGone && launchGone && dismissed {
        cleaned = true
        break
      }
      try? await Task.sleep(for: .milliseconds(10))
    }
    #expect(cleaned)
  }

  @Test func cachedCoordinatorHydratesFrame0WithoutFiringCoordinatorStartWhileOffline() async throws {
    let dir = try makeTempDir()
    defer { try? FileManager.default.removeItem(at: dir) }

    let registry = MachineRegistry(fileURL: dir.appendingPathComponent("machines.json"))
    let route = try #require(MachineRoute(httpBase: "http://192.168.1.20:8319"))
    try await registry.upsert(MachineRecord(environmentId: env, label: "M4", routes: [route]))
    let creds = InMemoryCredentialStore([
      CredentialKey(environmentId: env, issuer: "http://192.168.1.20:8319"): MachineCredential(
        token: "tok",
        expiresAt: Date().addingTimeInterval(30 * 86_400),
        permissions: ["orchestration:read", "orchestration:operate"]
      ),
    ])

    let fleetDir = dir.appendingPathComponent("Fleet")
    let fleetCache = FleetCache(directory: fleetDir)
    let launchStore = LaunchSnapshotStore(fleetDirectory: fleetDir)
    var projectWithCoord = try TestData.project(id: "proj_coord", title: "Alpha", root: "/Users/dev/alpha")
    projectWithCoord.workspaceSettings = ProjectWorkspaceSettings(coordinatorThreadId: "thr_1")
    var projectWithoutCoord = try TestData.project(id: "proj_unstarted", title: "Beta", root: "/Users/dev/beta")
    projectWithoutCoord.workspaceSettings = nil
    let shell = ShellSnapshot(snapshotSequence: 5, threads: [], projects: [projectWithCoord, projectWithoutCoord])
    let proj = try #require(TestData.threadState().projection)
    let coordTarget = ChatTarget.project(ProjectRef(environmentId: env, projectId: "proj_coord"))
    let cachedCoord = CachedThreadSnapshot(
      environmentId: env,
      threadId: proj.thread.id,
      cachedAt: Date(),
      title: "Alpha",
      subtitle: "Coordinator · M4",
      machineLabel: "M4",
      projection: proj
    )
    #expect(await launchStore.save(LaunchSnapshot(
      savedAt: Date(),
      home: [env],
      labels: [env: "M4"],
      shells: [env: shell],
      lastTarget: coordTarget,
      lastThread: cachedCoord
    )))

    let sawCoordinatorStart = LockedFlag()
    let machine = FakeMachine()
    let engine = LiveEngine(
      registry: registry,
      credentials: creds,
      http: MachineHTTP(transport: FakeHTTP { request in
        if let body = request.httpBody,
           String(decoding: body, as: UTF8.self).contains("coordinator.start") {
          sawCoordinatorStart.set()
        }
        try await Task.sleep(for: .seconds(30))
        return (503, "")
      }),
      connector: FakeConnector(machine),
      options: LiveEngine.Options(monitorsNetwork: false),
      fleetCache: fleetCache,
      launchStore: launchStore
    )
    let model = AppModel(engine: engine)
    defer { engine.setActive(false) }

    // Frame 0: cached coordinator with known coordinatorThreadId is hydrated immediately
    let coordSession = model.session(for: coordTarget)
    #expect(coordSession.isLoaded == true)
    #expect(coordSession.isStale == true)
    #expect(!coordSession.rows.isEmpty)
    engine.open(coordSession)
    #expect(coordSession.isLoaded == true)
    #expect(!coordSession.rows.isEmpty)

    // Unstarted project from cached shell MUST NOT fire coordinator.start while shell is only cached
    let unstartedSession = model.session(for: .project(ProjectRef(environmentId: env, projectId: "proj_unstarted")))
    engine.open(unstartedSession)
    try? await Task.sleep(for: .milliseconds(30))
    #expect(unstartedSession.loadError == nil)
    #expect(!sawCoordinatorStart.isSet)
  }

  @Test func removingMachineThenClosingAndBackgroundingNeverWritesBackToDisk() async throws {
    let dir = try makeTempDir()
    defer { try? FileManager.default.removeItem(at: dir) }

    let registry = MachineRegistry(fileURL: dir.appendingPathComponent("machines.json"))
    let route = try #require(MachineRoute(httpBase: "http://192.168.1.20:8319"))
    try await registry.upsert(MachineRecord(environmentId: env, label: "M4", routes: [route]))
    let creds = InMemoryCredentialStore([
      CredentialKey(environmentId: env, issuer: "http://192.168.1.20:8319"): MachineCredential(
        token: "tok",
        expiresAt: Date().addingTimeInterval(30 * 86_400),
        permissions: ["orchestration:read", "orchestration:operate"]
      ),
    ])

    let fleetDir = dir.appendingPathComponent("Fleet")
    let fleetCache = FleetCache(directory: fleetDir)
    let threadCache = ThreadSnapshotCache(fleetDirectory: fleetDir)
    let launchStore = LaunchSnapshotStore(fleetDirectory: fleetDir)

    let machine = FakeMachine()
    let proj = try #require(TestData.threadState().projection)

    let engine = LiveEngine(
      registry: registry,
      credentials: creds,
      http: MachineHTTP(transport: machine.http()),
      connector: FakeConnector(machine),
      options: LiveEngine.Options(monitorsNetwork: false),
      fleetCache: fleetCache,
      threadCache: threadCache,
      launchStore: launchStore
    )
    let model = AppModel(engine: engine)
    defer { engine.setActive(false) }

    let target = ChatTarget.thread(ThreadRef(environmentId: env, threadId: proj.thread.id))
    let session = model.session(for: target)
    engine.open(session)

    // Wait for live synchronization and initial cache write.
    let syncDeadline = ContinuousClock.now + .seconds(3)
    while ContinuousClock.now < syncDeadline {
      let count = await threadCache.count()
      if session.isLoaded && !session.isStale && count == 1 { break }
      try? await Task.sleep(for: .milliseconds(10))
    }
    #expect(!session.isStale)
    #expect(await threadCache.count() == 1)

    // Remove machine while the synchronized session is still open, then close and background.
    engine.removeMachine(id: env)
    engine.close(session)
    engine.setActive(false)

    // Wait long enough for any queued Tasks to settle; nothing may be written back.
    try? await Task.sleep(for: .milliseconds(150))
    #expect(model.machines.isEmpty)
    #expect(await threadCache.count() == 0)
    #expect(await threadCache.load(environmentId: env, threadId: proj.thread.id) == nil)
    #expect(LaunchSnapshotStore.readSync(from: fleetDir) == nil)
  }

  @Test func foregroundingBeforeBootstrapStillAppliesReadOnlyPermissions() async throws {
    let dir = try makeTempDir()
    defer { try? FileManager.default.removeItem(at: dir) }

    let registry = MachineRegistry(fileURL: dir.appendingPathComponent("machines.json"))
    let route = try #require(MachineRoute(httpBase: "http://192.168.1.20:8319"))
    try await registry.upsert(MachineRecord(environmentId: env, label: "M4", routes: [route]))
    let creds = InMemoryCredentialStore([
      CredentialKey(environmentId: env, issuer: "http://192.168.1.20:8319"): MachineCredential(
        token: "tok",
        expiresAt: Date().addingTimeInterval(30 * 86_400),
        permissions: ["orchestration:read"]
      ),
    ])

    let fleetDir = dir.appendingPathComponent("Fleet")
    let fleetCache = FleetCache(directory: fleetDir)
    let launchStore = LaunchSnapshotStore(fleetDirectory: fleetDir)
    #expect(await launchStore.save(LaunchSnapshot(
      savedAt: Date(),
      home: [env],
      labels: [env: "M4"],
      shells: [env: try TestData.shell()]
    )))

    let machine = FakeMachine()
    let proj = try #require(TestData.threadState().projection)

    let engine = LiveEngine(
      registry: registry,
      credentials: creds,
      http: MachineHTTP(transport: machine.http()),
      connector: FakeConnector(machine),
      options: LiveEngine.Options(monitorsNetwork: false),
      fleetCache: fleetCache,
      launchStore: launchStore
    )
    let model = AppModel(engine: engine)
    defer { engine.setActive(false) }

    // Simulate scenePhase `.active` winning the race before `bootstrap()` finishes.
    engine.setActive(true)
    let session = model.session(for: .thread(ThreadRef(environmentId: env, threadId: proj.thread.id)))
    engine.open(session)

    let deadline = ContinuousClock.now + .seconds(3)
    while ContinuousClock.now < deadline {
      if session.machineOnline && session.sendBlockedReason == LiveEngine.readOnlyReason { break }
      try? await Task.sleep(for: .milliseconds(10))
    }
    #expect(session.machineOnline)
    #expect(session.sendBlockedReason == LiveEngine.readOnlyReason)
  }

  @Test func removingMachineDuringBootstrapDoesNotReappear() async throws {
    let dir = try makeTempDir()
    defer { try? FileManager.default.removeItem(at: dir) }

    let registry = MachineRegistry(fileURL: dir.appendingPathComponent("machines.json"))
    let route = try #require(MachineRoute(httpBase: "http://192.168.1.20:8319"))
    try await registry.upsert(MachineRecord(environmentId: env, label: "M4", routes: [route]))
    let creds = InMemoryCredentialStore([
      CredentialKey(environmentId: env, issuer: "http://192.168.1.20:8319"): MachineCredential(
        token: "tok",
        expiresAt: Date().addingTimeInterval(30 * 86_400),
        permissions: ["orchestration:read", "orchestration:operate"]
      ),
    ])

    let fleetDir = dir.appendingPathComponent("Fleet")
    let fleetCache = FleetCache(directory: fleetDir)
    let launchStore = LaunchSnapshotStore(fleetDirectory: fleetDir)
    #expect(await launchStore.save(LaunchSnapshot(
      savedAt: Date(),
      home: [env],
      labels: [env: "M4"],
      shells: [env: try TestData.shell()]
    )))

    let machine = FakeMachine()
    let engine = LiveEngine(
      registry: registry,
      credentials: creds,
      http: MachineHTTP(transport: machine.http()),
      connector: FakeConnector(machine),
      options: LiveEngine.Options(monitorsNetwork: false),
      fleetCache: fleetCache,
      launchStore: launchStore
    )
    let model = AppModel(engine: engine)
    defer { engine.setActive(false) }

    #expect(model.machines.count == 1)
    engine.removeMachine(id: env)
    #expect(model.machines.isEmpty)

    // Allow bootstrap (Keychain + preload) to complete; removed machine must stay gone.
    try? await Task.sleep(for: .milliseconds(250))
    #expect(model.machines.isEmpty)
  }

  @Test func deletedThreadNeverRewritesOnLateRunCompletionAndReportsDeleted() async throws {
    let dir = try makeTempDir()
    defer { try? FileManager.default.removeItem(at: dir) }

    let registry = MachineRegistry(fileURL: dir.appendingPathComponent("machines.json"))
    let route = try #require(MachineRoute(httpBase: "http://192.168.1.20:8319"))
    try await registry.upsert(MachineRecord(environmentId: env, label: "M4", routes: [route]))
    let creds = InMemoryCredentialStore([
      CredentialKey(environmentId: env, issuer: "http://192.168.1.20:8319"): MachineCredential(
        token: "tok",
        expiresAt: Date().addingTimeInterval(30 * 86_400),
        permissions: ["orchestration:read", "orchestration:operate"]
      ),
    ])

    let fleetDir = dir.appendingPathComponent("Fleet")
    let fleetCache = FleetCache(directory: fleetDir)
    let threadCache = ThreadSnapshotCache(fleetDirectory: fleetDir)
    let launchStore = LaunchSnapshotStore(fleetDirectory: fleetDir)

    let machine = FakeMachine()
    let proj = try #require(TestData.threadState().projection)

    let engine = LiveEngine(
      registry: registry,
      credentials: creds,
      http: MachineHTTP(transport: machine.http()),
      connector: FakeConnector(machine),
      options: LiveEngine.Options(monitorsNetwork: false),
      fleetCache: fleetCache,
      threadCache: threadCache,
      launchStore: launchStore
    )
    let model = AppModel(engine: engine)
    defer { engine.setActive(false) }

    let ref = ThreadRef(environmentId: env, threadId: proj.thread.id)
    let target = ChatTarget.thread(ref)
    let session = model.session(for: target)
    engine.open(session)

    let syncDeadline = ContinuousClock.now + .seconds(3)
    while ContinuousClock.now < syncDeadline {
      let count = await threadCache.count()
      if session.isLoaded && !session.isStale && count == 1 { break }
      try? await Task.sleep(for: .milliseconds(10))
    }
    #expect(await threadCache.count() == 1)

    // Delete the open thread, then simulate a late synchronized update (e.g. run completion)
    // arriving on the still-open controller.
    try await engine.perform(.delete, on: ref)
    #expect(session.sendBlockedReason == LiveEngine.deletedReason)

    let controller = try #require(engine.controllers[target])
    controller.wasRunning = true
    controller.persistedInitialSync = false
    engine.threadUpdated(controller, ThreadSync.Update(
      projection: proj,
      history: controller.history,
      revision: controller.revision + 1,
      isSynchronized: true
    ))

    try? await Task.sleep(for: .milliseconds(150))
    #expect(await threadCache.count() == 0)
    #expect(await threadCache.load(environmentId: env, threadId: proj.thread.id) == nil)
    #expect(LaunchSnapshotStore.readSync(from: fleetDir)?.lastThread == nil)
  }

  @Test func pausingMachineDuringBootstrapPreservesDisabledState() async throws {
    let dir = try makeTempDir()
    defer { try? FileManager.default.removeItem(at: dir) }

    let registry = MachineRegistry(fileURL: dir.appendingPathComponent("machines.json"))
    let route = try #require(MachineRoute(httpBase: "http://192.168.1.20:8319"))
    try await registry.upsert(MachineRecord(environmentId: env, label: "M4", routes: [route]))
    let creds = InMemoryCredentialStore([
      CredentialKey(environmentId: env, issuer: "http://192.168.1.20:8319"): MachineCredential(
        token: "tok",
        expiresAt: Date().addingTimeInterval(30 * 86_400),
        permissions: ["orchestration:read", "orchestration:operate"]
      ),
    ])

    let fleetDir = dir.appendingPathComponent("Fleet")
    let fleetCache = FleetCache(directory: fleetDir)
    let launchStore = LaunchSnapshotStore(fleetDirectory: fleetDir)
    #expect(await launchStore.save(LaunchSnapshot(
      savedAt: Date(),
      home: [env],
      labels: [env: "M4"],
      shells: [env: try TestData.shell()]
    )))

    let machine = FakeMachine()
    let engine = LiveEngine(
      registry: registry,
      credentials: creds,
      http: MachineHTTP(transport: machine.http()),
      connector: FakeConnector(machine),
      options: LiveEngine.Options(monitorsNetwork: false),
      fleetCache: fleetCache,
      launchStore: launchStore
    )
    let model = AppModel(engine: engine)
    defer { engine.setActive(false) }

    // Pause immediately from the pre-hydrated UI while bootstrap is still in flight.
    #expect(model.machines.first?.isDisconnected == false)
    try await engine.setConnectionEnabled(false, machineId: env)
    #expect(model.machines.first?.isDisconnected == true)

    // Allow bootstrap to finish and verify the pause was not overwritten.
    try? await Task.sleep(for: .milliseconds(250))
    #expect(model.machines.first?.isDisconnected == true)
    #expect(engine.machines[env]?.record.enabled == false)
  }

  @Test func removingMachineMarksOpenSessionWithRowsStale() async throws {
    let dir = try makeTempDir()
    defer { try? FileManager.default.removeItem(at: dir) }

    let registry = MachineRegistry(fileURL: dir.appendingPathComponent("machines.json"))
    let route = try #require(MachineRoute(httpBase: "http://192.168.1.20:8319"))
    try await registry.upsert(MachineRecord(environmentId: env, label: "M4", routes: [route]))
    let creds = InMemoryCredentialStore([
      CredentialKey(environmentId: env, issuer: "http://192.168.1.20:8319"): MachineCredential(
        token: "tok",
        expiresAt: Date().addingTimeInterval(30 * 86_400),
        permissions: ["orchestration:read", "orchestration:operate"]
      ),
    ])

    let machine = FakeMachine()
    let proj = try #require(TestData.threadState().projection)
    let engine = LiveEngine(
      registry: registry,
      credentials: creds,
      http: MachineHTTP(transport: machine.http()),
      connector: FakeConnector(machine),
      options: LiveEngine.Options(monitorsNetwork: false)
    )
    let model = AppModel(engine: engine)
    defer { engine.setActive(false) }

    let session = model.session(for: .thread(ThreadRef(environmentId: env, threadId: proj.thread.id)))
    engine.open(session)
    let deadline = ContinuousClock.now + .seconds(3)
    while ContinuousClock.now < deadline {
      if session.isLoaded && !session.isStale && !session.rows.isEmpty { break }
      try? await Task.sleep(for: .milliseconds(10))
    }
    #expect(!session.rows.isEmpty)
    #expect(!session.isStale)

    engine.removeMachine(id: env)
    #expect(session.isStale)
    #expect(!session.machineOnline)
  }

  @Test func subscriptionHeldFlagPropagatesToSessionWhenOnlineSubscribeIsHeld() async throws {
    let dir = try makeTempDir()
    defer { try? FileManager.default.removeItem(at: dir) }

    let registry = MachineRegistry(fileURL: dir.appendingPathComponent("machines.json"))
    let route = try #require(MachineRoute(httpBase: "http://192.168.1.20:8319"))
    try await registry.upsert(MachineRecord(environmentId: env, label: "M4", routes: [route]))
    let creds = InMemoryCredentialStore([
      CredentialKey(environmentId: env, issuer: "http://192.168.1.20:8319"): MachineCredential(
        token: "tok",
        expiresAt: Date().addingTimeInterval(30 * 86_400),
        permissions: ["orchestration:read", "orchestration:operate"]
      ),
    ])

    let fleetDir = dir.appendingPathComponent("Fleet")
    let launchStore = LaunchSnapshotStore(fleetDirectory: fleetDir)
    let proj = try #require(TestData.threadState().projection)
    let cached = CachedThreadSnapshot(
      environmentId: env,
      threadId: proj.thread.id,
      cachedAt: Date(),
      title: proj.thread.title,
      subtitle: "Project · M4",
      machineLabel: "M4",
      projection: proj
    )
    #expect(await launchStore.save(LaunchSnapshot(
      savedAt: Date(),
      home: [env],
      labels: [env: "M4"],
      shells: [env: try TestData.shell()],
      lastTarget: .thread(ThreadRef(environmentId: env, threadId: proj.thread.id)),
      lastThread: cached
    )))

    let machine = FakeMachine()
    let engine = LiveEngine(
      registry: registry,
      credentials: creds,
      http: MachineHTTP(transport: machine.http()),
      connector: FakeConnector(machine),
      options: LiveEngine.Options(monitorsNetwork: false),
      launchStore: launchStore
    )
    let model = AppModel(engine: engine)
    defer { engine.setActive(false) }

    let target = ChatTarget.thread(ThreadRef(environmentId: env, threadId: proj.thread.id))
    let session = model.session(for: target)
    engine.open(session)
    let controller = try #require(engine.controllers[target])
    controller.isSynchronized = false
    controller.heldUntilNewSocket = true
    engine.refreshMeta(controller)

    #expect(session.isStale)
    #expect(session.subscriptionHeld)
  }

  @Test func fleetCacheDismissInvalidatesSnapshotVersion() async throws {
    let dir = try makeTempDir()
    defer { try? FileManager.default.removeItem(at: dir) }

    let fleetCache = FleetCache(directory: dir.appendingPathComponent("Fleet"))
    let shell = try TestData.shell()
    await fleetCache.saveSnapshot(shell, for: env)
    #expect(await fleetCache.cached(env).snapshot != nil)

    await fleetCache.dismiss(env)
    #expect(await fleetCache.cached(env).snapshot == nil)
    let preloaded = await fleetCache.preload(environmentIds: [env])
    #expect(preloaded[env]?.snapshot == nil)
  }
}

private final class LockedFlag: @unchecked Sendable {
  private let lock = NSLock()
  private var value = false
  func set() { lock.withLock { value = true } }
  var isSet: Bool { lock.withLock { value } }
}
