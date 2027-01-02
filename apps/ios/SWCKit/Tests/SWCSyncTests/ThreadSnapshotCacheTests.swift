import Foundation
import Testing
@testable import SWCSync
@testable import SWCWire

@Suite("ThreadSnapshotCache, LaunchSnapshot, and FleetCache bounds & privacy")
struct ThreadSnapshotCacheTests {
  private func makeTempDir() throws -> URL {
    let dir = FileManager.default.temporaryDirectory
      .appendingPathComponent("swc-cache-tests-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    return dir
  }

  private func makeProjection(
    threadId: String,
    projectId: String = "proj-1",
    itemCount: Int = 6,
    largeCommandOutputBytes: Int = 0,
    includeOldPendingApproval: Bool = false
  ) throws -> ThreadProjection {
    let now = Date(timeIntervalSince1970: 1_798_861_800)
    var base = try #require(TestData.threadState().projection)
    base.thread.id = threadId
    base.thread.projectId = projectId
    base.thread.title = "Thread \(threadId)"
    base.thread.updatedAt = now
    base.updatedAt = now

    var messages: [ConversationMessage] = []
    var turnItems: [TurnItem] = []
    var visible: [ProjectedTurnItem] = []
    var requests: [RuntimeRequest] = []

    if includeOldPendingApproval {
      let reqId = "req-pending-old"
      let req = try TestData.decode(
        RuntimeRequest.self,
        """
        {
          "id": "\(reqId)",
          "threadId": "\(threadId)",
          "runId": "run-0",
          "kind": "command",
          "status": "pending",
          "responseCapability": { "type": "live", "providerSessionId": "sess-1" },
          "createdAt": "2027-01-01T10:00:00.000Z"
        }
        """
      )
      requests.append(req)
      let approvalItem = TurnItem(
        id: "ti-approval-0",
        threadId: threadId,
        runId: "run-0",
        ordinal: 0,
        status: .waiting,
        updatedAt: now,
        content: .approvalRequest(TurnItem.ApprovalRequest(
          requestId: reqId,
          requestKind: .command,
          prompt: "Clean scratch"
        ))
      )
      turnItems.append(approvalItem)
      visible.append(ProjectedTurnItem(position: 0, sourceThreadId: threadId, sourceItemId: approvalItem.id, item: approvalItem))
    }

    let templateMessage = base.messages.first
    for i in 1...itemCount {
      let msgId = "msg-\(i)"
      let ts = now.addingTimeInterval(Double(i))
      let isUser = i % 2 == 1
      let text = isUser ? "User prompt \(i)" : "Assistant reply \(i) with markdown."
      if var msg = templateMessage {
        msg.id = msgId
        msg.role = isUser ? .user : .assistant
        msg.text = text
        msg.createdAt = ts
        msg.updatedAt = ts
        messages.append(msg)
      }
      let item = TurnItem(
        id: "ti-\(i)",
        threadId: threadId,
        runId: base.runs.first?.id ?? "run-1",
        ordinal: i,
        status: .completed,
        updatedAt: ts,
        content: isUser
          ? .userMessage(TurnItem.UserMessage(messageId: msgId, text: text))
          : .assistantMessage(TurnItem.AssistantMessage(messageId: msgId, text: text))
      )
      turnItems.append(item)
      visible.append(ProjectedTurnItem(position: visible.count, sourceThreadId: threadId, sourceItemId: item.id, item: item))
    }

    if largeCommandOutputBytes > 0 {
      let huge = String(repeating: "A", count: largeCommandOutputBytes)
      let cmdItem = TurnItem(
        id: "ti-cmd-huge",
        threadId: threadId,
        runId: base.runs.first?.id ?? "run-1",
        ordinal: itemCount + 1,
        status: .completed,
        updatedAt: now,
        content: .commandExecution(TurnItem.CommandExecution(input: "cat big.log", output: huge, exitCode: 0))
      )
      turnItems.append(cmdItem)
      visible.append(ProjectedTurnItem(position: visible.count, sourceThreadId: threadId, sourceItemId: cmdItem.id, item: cmdItem))
    }

    base.runtimeRequests = requests
    base.messages = messages
    base.plans = []
    base.turnItems = turnItems
    base.visibleTurnItems = visible
    return base
  }

  @Test func sanitizesOversizedOutputsAndPreservesOldPendingRequests() throws {
    let proj = try makeProjection(
      threadId: "t-1",
      itemCount: 110,
      largeCommandOutputBytes: 40_000,
      includeOldPendingApproval: true
    )
    let snap = CachedThreadSnapshot(
      environmentId: "env-1",
      threadId: "t-1",
      cachedAt: Date(),
      title: "Thread t-1",
      subtitle: "Live Demo · M4",
      machineLabel: "M4",
      projection: proj
    )
    let bounded = ThreadSnapshotCache.encodeBounded(snap, maxVisibleItems: 80, maxPayloadBytes: 8192, maxFileBytes: 256 * 1024)
    #expect(bounded != nil)
    if let (data, clean) = bounded {
      #expect(data.count <= 256 * 1024)
      // 80 recent items + 1 preserved older pending approval = 81
      #expect(clean.projection.visibleTurnItems.count == 81)
      #expect(clean.projection.visibleTurnItems.contains { $0.item.id == "ti-approval-0" })
      #expect(clean.projection.runtimeRequests.contains { $0.id == "req-pending-old" })
      let cmd = clean.projection.visibleTurnItems.first { $0.item.id == "ti-cmd-huge" }
      if case let .commandExecution(c)? = cmd?.item.content {
        #expect(c.output == nil)
        #expect(c.outputOmitted == true)
      } else {
        Issue.record("Expected sanitized commandExecution item")
      }
    }
  }

  @Test func enforcesLRUMaxThreadsAndTotalBytes() async throws {
    let dir = try makeTempDir()
    defer { try? FileManager.default.removeItem(at: dir) }

    final class ClockBox: @unchecked Sendable {
      var now = Date(timeIntervalSince1970: 1_800_000_000)
    }
    let clock = ClockBox()
    let cache = ThreadSnapshotCache(
      fleetDirectory: dir,
      limits: .init(maxThreads: 3, maxVisibleItems: 20, maxPayloadBytes: 4096, maxFileBytes: 64 * 1024, maxTotalBytes: 4 * 1024 * 1024),
      now: { clock.now }
    )

    for i in 1...4 {
      clock.now = clock.now.addingTimeInterval(10)
      let snap = CachedThreadSnapshot(
        environmentId: "env-1",
        threadId: "t-\(i)",
        cachedAt: clock.now,
        title: "T\(i)",
        subtitle: "S",
        machineLabel: "M4",
        projection: try makeProjection(threadId: "t-\(i)", itemCount: 4)
      )
      #expect(await cache.save(snap))
      if i == 3 {
        // Touch t-1 so t-2 becomes the LRU victim when t-4 is inserted.
        clock.now = clock.now.addingTimeInterval(5)
        #expect(await cache.load(environmentId: "env-1", threadId: "t-1") != nil)
      }
    }

    #expect(await cache.count() == 3)
    #expect(await cache.load(environmentId: "env-1", threadId: "t-1") != nil)
    #expect(await cache.load(environmentId: "env-1", threadId: "t-2") == nil)
    #expect(await cache.load(environmentId: "env-1", threadId: "t-3") != nil)
    #expect(await cache.load(environmentId: "env-1", threadId: "t-4") != nil)
  }

  @Test func enforcesTTLExpirationAndLiveShellPruning() async throws {
    let dir = try makeTempDir()
    defer { try? FileManager.default.removeItem(at: dir) }

    final class ClockBox: @unchecked Sendable {
      var now = Date(timeIntervalSince1970: 1_800_000_000)
    }
    let clock = ClockBox()
    let cache = ThreadSnapshotCache(fleetDirectory: dir, now: { clock.now })

    for id in ["t-keep", "t-deleted"] {
      let snap = CachedThreadSnapshot(
        environmentId: "env-1",
        threadId: id,
        cachedAt: clock.now,
        title: id,
        subtitle: "S",
        machineLabel: "M4",
        projection: try makeProjection(threadId: id, itemCount: 2)
      )
      #expect(await cache.save(snap))
    }

    // Live shell arrives without t-deleted -> pruned immediately.
    await cache.prune(environmentId: "env-1", keepingThreadIds: ["t-keep"])
    #expect(await cache.load(environmentId: "env-1", threadId: "t-deleted") == nil)
    #expect(await cache.load(environmentId: "env-1", threadId: "t-keep") != nil)

    // Advance past 14-day TTL -> t-keep expires.
    clock.now = clock.now.addingTimeInterval(15 * 86_400)
    #expect(await cache.load(environmentId: "env-1", threadId: "t-keep") == nil)
  }

  @Test func generationGuardBlocksStaleSaveAfterWipe() async throws {
    let dir = try makeTempDir()
    defer { try? FileManager.default.removeItem(at: dir) }

    let cache = ThreadSnapshotCache(fleetDirectory: dir)
    let genBeforeWipe = cache.currentGeneration()
    await cache.clearAll()

    let staleSnap = CachedThreadSnapshot(
      environmentId: "env-1",
      threadId: "t-1",
      cachedAt: Date(),
      title: "Stale",
      subtitle: "S",
      machineLabel: "M4",
      projection: try makeProjection(threadId: "t-1", itemCount: 2)
    )
    // A write started before clearAll() must be rejected.
    #expect(await cache.save(staleSnap, expectedGeneration: genBeforeWipe) == false)
    #expect(await cache.count() == 0)

    // A fresh write after clearAll() succeeds.
    let freshGen = cache.currentGeneration()
    #expect(await cache.save(staleSnap, expectedGeneration: freshGen) == true)
    #expect(await cache.count() == 1)
  }

  @Test func backupExclusionSurvivesSecondAtomicWriteAndClearPreservesUserState() async throws {
    let dir = try makeTempDir()
    defer { try? FileManager.default.removeItem(at: dir) }

    let fleet = FleetCache(directory: dir)
    await fleet.dismiss("env-removed")
    await fleet.setHome(["env-1"])
    let shell = ShellSnapshot(snapshotSequence: 5, threads: [], projects: [])
    await fleet.saveSnapshot(shell, for: "env-1")
    // Second atomic write to ensure backup exclusion stays set on dir and rewritten file.
    await fleet.saveSnapshot(ShellSnapshot(snapshotSequence: 6, threads: [], projects: []), for: "env-1")

    let dirValues = try dir.resourceValues(forKeys: [.isExcludedFromBackupKey])
    #expect(dirValues.isExcludedFromBackup == true)
    let shellFile = FleetCache.shellURL(for: "env-1", in: dir)
    let fileValues = try shellFile.resourceValues(forKeys: [.isExcludedFromBackupKey])
    #expect(fileValues.isExcludedFromBackup == true)

    // Clearing cached snapshots must wipe shells without erasing dismissed/home state!
    await fleet.clearCachedSnapshots()
    #expect(await fleet.dismissed() == ["env-removed"])
    #expect(await fleet.home() == ["env-1"])
    #expect(await fleet.cached("env-1").snapshot == nil)
  }

  @Test func launchSnapshotStaysUnder64KiBAndReadsSynchronously() async throws {
    let dir = try makeTempDir()
    defer { try? FileManager.default.removeItem(at: dir) }

    let store = LaunchSnapshotStore(fleetDirectory: dir)
    let proj = try makeProjection(threadId: "t-1", itemCount: 50, largeCommandOutputBytes: 30_000)
    let cachedThread = CachedThreadSnapshot(
      environmentId: "env-1",
      threadId: "t-1",
      cachedAt: Date(),
      title: "Fix login",
      subtitle: "Live Demo · M4",
      machineLabel: "M4",
      projection: proj
    )
    let launch = LaunchSnapshot(
      savedAt: Date(),
      home: ["env-1"],
      lastTarget: .thread(ThreadRef(environmentId: "env-1", threadId: "t-1")),
      lastThread: cachedThread
    )
    let saved = await store.save(launch)
    #expect(saved == true)

    let url = LaunchSnapshotStore.fileURL(in: dir)
    let attrs = try FileManager.default.attributesOfItem(atPath: url.path)
    let bytes = (attrs[.size] as? Int) ?? 0
    #expect(bytes > 0 && bytes <= LaunchSnapshot.maxBytes)

    let loaded = LaunchSnapshotStore.readSync(from: dir)
    #expect(loaded != nil)
    #expect(loaded?.lastThread?.threadId == "t-1")
    #expect((loaded?.lastThread?.projection.visibleTurnItems.count ?? 0) > 0)

    // Generation guard on LaunchSnapshotStore
    let genBefore = store.currentGeneration()
    await store.clear()
    #expect(LaunchSnapshotStore.readSync(from: dir) == nil)
    #expect(await store.save(launch, expectedGeneration: genBefore) == false)
  }

  @Test func launchSnapshotRetainsSingleVeryLongReplyForFrame0() async throws {
    let dir = try makeTempDir()
    defer { try? FileManager.default.removeItem(at: dir) }

    let now = Date(timeIntervalSince1970: 1_800_000_000)
    let longText = String(repeating: "A", count: 20_000)
    var proj = try makeProjection(threadId: "t-long", itemCount: 1)
    if !proj.messages.isEmpty { proj.messages[0].text = longText }
    if !proj.turnItems.isEmpty {
      proj.turnItems[0].content = .assistantMessage(TurnItem.AssistantMessage(messageId: proj.messages.first?.id ?? "msg-1", text: longText))
    }
    if !proj.visibleTurnItems.isEmpty {
      proj.visibleTurnItems[0].item.content = .assistantMessage(TurnItem.AssistantMessage(messageId: proj.messages.first?.id ?? "msg-1", text: longText))
    }
    let cachedThread = CachedThreadSnapshot(
      environmentId: "env-1",
      threadId: "t-long",
      cachedAt: now,
      title: "Long reply",
      subtitle: "Project · M4",
      machineLabel: "M4",
      projection: proj
    )
    let store = LaunchSnapshotStore(fleetDirectory: dir, now: { now })
    let launch = LaunchSnapshot(
      savedAt: now,
      home: ["env-1"],
      lastTarget: .thread(ThreadRef(environmentId: "env-1", threadId: "t-long")),
      lastThread: cachedThread
    )
    #expect(await store.save(launch) == true)

    let loaded = LaunchSnapshotStore.readSync(from: dir, now: now)
    #expect(loaded != nil)
    #expect(loaded?.lastThread != nil)
    #expect(loaded?.lastThread?.projection.visibleTurnItems.count == 1)
  }

  @Test func unreadableIndexDoesNotOrphanExistingThreads() async throws {
    let dir = try makeTempDir()
    defer { try? FileManager.default.removeItem(at: dir) }

    let cache1 = ThreadSnapshotCache(fleetDirectory: dir)
    let snapA = CachedThreadSnapshot(
      environmentId: "env-1",
      threadId: "t-a",
      cachedAt: Date(),
      title: "A",
      subtitle: "S",
      machineLabel: "M4",
      projection: try makeProjection(threadId: "t-a", itemCount: 2)
    )
    #expect(await cache1.save(snapA) == true)

    // Simulate pre-first-unlock unreadable index.json on a fresh process.
    let indexURL = dir.appendingPathComponent("threads/index.json")
    try FileManager.default.setAttributes([.posixPermissions: 0o000], ofItemAtPath: indexURL.path)
    defer { try? FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: indexURL.path) }

    let cache2 = ThreadSnapshotCache(fleetDirectory: dir)
    #expect(await cache2.load(environmentId: "env-1", threadId: "t-a") == nil)
    let snapB = CachedThreadSnapshot(
      environmentId: "env-1",
      threadId: "t-b",
      cachedAt: Date(),
      title: "B",
      subtitle: "S",
      machineLabel: "M4",
      projection: try makeProjection(threadId: "t-b", itemCount: 2)
    )
    // Must refuse to overwrite unread index.json.
    #expect(await cache2.save(snapB) == false)

    // Restore readability: thread A must still be indexed and cleanly removable.
    try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: indexURL.path)
    #expect(await cache2.load(environmentId: "env-1", threadId: "t-a") != nil)
    await cache2.removeAll(for: "env-1")
    let remaining = try FileManager.default.contentsOfDirectory(
      at: dir.appendingPathComponent("threads"),
      includingPropertiesForKeys: nil
    ).filter { $0.lastPathComponent != "index.json" }
    #expect(remaining.isEmpty)
  }
}
