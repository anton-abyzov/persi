import Foundation
import os
import SWCWire

/// Compact Frame-0 startup bundle (`Fleet/launch.json`, <= 64 KiB) read
/// synchronously during `LiveEngine.start(model:)` so the first rendered frame
/// displays cached fleet metadata and the last opened conversation immediately.
///
/// `machines.json` remains the sole source of truth for registered machines;
/// entries in `LaunchSnapshot` are always filtered against `machines.json`.
public struct LaunchSnapshot: Codable, Hashable, Sendable {
  public static let currentSchemaVersion = 1
  public static let maxBytes = 64 * 1024
  public static let maxAge: TimeInterval = 14 * 86_400

  public var schemaVersion: Int
  public var savedAt: Date
  public var home: Set<String>
  public var dismissed: Set<String>
  public var labels: [String: String]
  public var lastSeen: [String: Date]
  public var aideEnabled: [String: Bool]
  public var nicknames: [String: [String: MachineNicknameEntry]]
  /// Trimmed per-machine shells (all projects + recent threads + restored thread).
  public var shells: [String: ShellSnapshot]
  public var lastTarget: ChatTarget?
  public var lastThread: CachedThreadSnapshot?

  public init(
    schemaVersion: Int = Self.currentSchemaVersion,
    savedAt: Date,
    home: Set<String> = [],
    dismissed: Set<String> = [],
    labels: [String: String] = [:],
    lastSeen: [String: Date] = [:],
    aideEnabled: [String: Bool] = [:],
    nicknames: [String: [String: MachineNicknameEntry]] = [:],
    shells: [String: ShellSnapshot] = [:],
    lastTarget: ChatTarget? = nil,
    lastThread: CachedThreadSnapshot? = nil
  ) {
    self.schemaVersion = schemaVersion
    self.savedAt = savedAt
    self.home = home
    self.dismissed = dismissed
    self.labels = labels
    self.lastSeen = lastSeen
    self.aideEnabled = aideEnabled
    self.nicknames = nicknames
    self.shells = shells
    self.lastTarget = lastTarget
    self.lastThread = lastThread
  }

  /// Trims `snapshot` to fit comfortably under `maxBytes` (64 KiB) so main-thread
  /// Frame-0 decode stays within a few milliseconds on iPhone.
  public static func trimToBudget(
    _ snapshot: LaunchSnapshot,
    maxBytes: Int = Self.maxBytes
  ) -> Data? {
    var candidate = snapshot
    // Trim shells first: keep all projects, top 20 recent threads, and always keep
    // the last opened thread's shell if present.
    let keptThreadId: String? = {
      if case let .thread(ref) = snapshot.lastTarget { return ref.threadId }
      return snapshot.lastThread?.threadId
    }()
    candidate.shells = trimShells(snapshot.shells, maxThreadsPerMachine: 20, keepingThreadId: keptThreadId)
    if let last = candidate.lastThread,
       let (_, bounded) = ThreadSnapshotCache.encodeBounded(last, maxVisibleItems: 20, maxPayloadBytes: 2048, maxFileBytes: 32 * 1024) {
      candidate.lastThread = bounded
    } else if candidate.lastThread != nil {
      candidate.lastThread = nil
    }

    if let data = try? WireCoding.encoder.encode(candidate), data.count <= maxBytes {
      return data
    }

    // Tighter pass: 8 threads per machine + 8 recent turn items.
    candidate.shells = trimShells(snapshot.shells, maxThreadsPerMachine: 8, keepingThreadId: keptThreadId)
    if let last = snapshot.lastThread,
       let (_, bounded) = ThreadSnapshotCache.encodeBounded(last, maxVisibleItems: 8, maxPayloadBytes: 1024, maxFileBytes: 20 * 1024) {
      candidate.lastThread = bounded
    } else {
      candidate.lastThread = nil
    }
    if let data = try? WireCoding.encoder.encode(candidate), data.count <= maxBytes {
      return data
    }

    // Final fallback: keep fleet metadata + trimmed shells only (still eliminates LoadingView flash).
    candidate.lastThread = nil
    candidate.shells = trimShells(snapshot.shells, maxThreadsPerMachine: 5, keepingThreadId: keptThreadId)
    if let data = try? WireCoding.encoder.encode(candidate), data.count <= maxBytes {
      return data
    }
    return nil
  }

  private static func trimShells(
    _ shells: [String: ShellSnapshot],
    maxThreadsPerMachine: Int,
    keepingThreadId: String?
  ) -> [String: ShellSnapshot] {
    var out: [String: ShellSnapshot] = [:]
    out.reserveCapacity(shells.count)
    for (env, shell) in shells {
      let sorted = shell.threads.sorted { a, b in
        if a.isPinned != b.isPinned { return a.isPinned }
        return a.updatedAt > b.updatedAt
      }
      var kept = Array(sorted.prefix(maxThreadsPerMachine))
      if let keepingThreadId,
         !kept.contains(where: { $0.id == keepingThreadId }),
         let match = shell.threads.first(where: { $0.id == keepingThreadId }) {
        kept.append(match)
      }
      out[env] = ShellSnapshot(
        schemaVersion: shell.schemaVersion,
        snapshotSequence: shell.snapshotSequence,
        threads: kept,
        archivedThreads: [],
        projects: shell.projects
      )
    }
    return out
  }
}

/// Manages `Fleet/launch.json` with a synchronous read path for Frame 0 and a
/// generation-guarded actor writer so wipes never race with pending writes.
public actor LaunchSnapshotStore {
  static let log = Logger(subsystem: "com.specwithcode.ios", category: "launch-cache")

  private struct GenerationState: Sendable {
    var generation: UInt64 = 0
    var wipedGeneration: UInt64 = 0
  }

  public let fleetDirectory: URL
  private let now: @Sendable () -> Date
  private let generationState = OSAllocatedUnfairLock(initialState: GenerationState())

  public init(
    fleetDirectory: URL,
    now: @escaping @Sendable () -> Date = { Date() }
  ) {
    self.fleetDirectory = fleetDirectory
    self.now = now
  }

  public nonisolated static func fileURL(in fleetDirectory: URL) -> URL {
    fleetDirectory.appendingPathComponent("launch.json")
  }

  /// Synchronous Frame-0 reader. Treats missing or pre-first-unlock files as a
  /// clean cache miss without deleting them.
  public nonisolated static func readSync(
    from fleetDirectory: URL,
    now: Date = Date()
  ) -> LaunchSnapshot? {
    let url = fileURL(in: fleetDirectory)
    guard let data = CacheFilePolicy.readIfAvailable(url) else { return nil }
    guard let snapshot = try? WireCoding.decoder.decode(LaunchSnapshot.self, from: data),
          snapshot.schemaVersion == LaunchSnapshot.currentSchemaVersion,
          now.timeIntervalSince(snapshot.savedAt) <= LaunchSnapshot.maxAge else {
      return nil
    }
    return snapshot
  }

  public nonisolated func currentGeneration() -> UInt64 {
    generationState.withLock { $0.generation }
  }

  /// Synchronously advances the wipe barrier so any in-flight save captured
  /// before a removal or sign-out is dropped even before `clear()` executes.
  @discardableResult
  public nonisolated func markCleared() -> UInt64 {
    generationState.withLock { state in
      state.generation &+= 1
      state.wipedGeneration = state.generation
      return state.generation
    }
  }

  @discardableResult
  public func save(_ snapshot: LaunchSnapshot, expectedGeneration: UInt64? = nil) -> Bool {
    if let expected = expectedGeneration {
      let wiped = generationState.withLock { $0.wipedGeneration }
      if expected < wiped { return false }
    }
    guard let data = LaunchSnapshot.trimToBudget(snapshot) else { return false }
    do {
      try CacheFilePolicy.writeProtected(data, to: Self.fileURL(in: fleetDirectory), cacheRoot: fleetDirectory)
      return true
    } catch {
      Self.log.error("Could not write launch.json: \(String(describing: error), privacy: .public)")
      return false
    }
  }

  /// Removes `launch.json` and advances the wipe barrier so any in-flight save is dropped.
  /// Pass `alreadyMarkedGeneration` when the caller synchronously called `markCleared()`.
  public func clear(alreadyMarkedGeneration: UInt64? = nil) {
    if alreadyMarkedGeneration == nil {
      _ = markCleared()
    }
    try? FileManager.default.removeItem(at: Self.fileURL(in: fleetDirectory))
  }
}
