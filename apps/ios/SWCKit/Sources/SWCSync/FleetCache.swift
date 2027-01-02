import Foundation
import os
import SWCWire

/// Shared file-protection, iCloud backup-exclusion, and locked-read helpers for
/// on-device startup caches under the `Fleet` directory.
enum CacheFilePolicy {
  /// Marks a directory (and optionally a file) as excluded from iCloud/iTunes backup.
  /// Setting this on the parent cache directory ensures atomic file replacements
  /// inside it inherit backup exclusion even across rewrites.
  static func ensureExcludedFromBackup(_ url: URL) {
    var target = url
    var values = URLResourceValues()
    values.isExcludedFromBackup = true
    try? target.setResourceValues(values)
  }

  /// Writes `data` atomically with first-unlock protection on iOS and keeps both
  /// `cacheRoot` and `url` excluded from backup.
  static func writeProtected(_ data: Data, to url: URL, cacheRoot: URL) throws {
    let parent = url.deletingLastPathComponent()
    try FileManager.default.createDirectory(at: parent, withIntermediateDirectories: true)
    ensureExcludedFromBackup(cacheRoot)
    if parent != cacheRoot { ensureExcludedFromBackup(parent) }
    #if os(iOS)
    try data.write(to: url, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
    #else
    try data.write(to: url, options: [.atomic])
    #endif
    ensureExcludedFromBackup(url)
  }

  enum ReadResult {
    case data(Data)
    case missing
    case unavailable
  }

  /// Distinguishes a missing cache file from a transient read/permission error
  /// (such as pre-first-unlock) so callers never overwrite an unread index.
  static func readState(_ url: URL) -> ReadResult {
    do {
      return .data(try Data(contentsOf: url))
    } catch let error as NSError {
      if error.domain == NSCocoaErrorDomain && error.code == NSFileReadNoSuchFileError {
        return .missing
      }
      if error.domain == NSPOSIXErrorDomain && error.code == Int(ENOENT) {
        return .missing
      }
      return .unavailable
    }
  }

  /// Reads a cache file, treating pre-first-unlock permission errors and missing
  /// files as clean cache misses rather than corruption.
  static func readIfAvailable(_ url: URL) -> Data? {
    if case let .data(data) = readState(url) { return data }
    return nil
  }
}

/// What the phone keeps about its machines between launches, beside the
/// machine registry: the machines the user removed (so fleet linking never
/// adds them back), when each machine was last connected, and its last
/// thread list, so an unreachable machine's threads stay listed as unknown
/// instead of disappearing.
public actor FleetCache {
  public struct Cached: Sendable, Hashable {
    public var snapshot: ShellSnapshot?
    public var lastSeenAt: Date?
    /// The machine's `aideEnabled` the last time its settings arrived.
    public var aideEnabled: Bool?
    /// The machine names and colors its settings held then.
    public var nicknames: [String: MachineNicknameEntry]?
  }

  struct State: Codable, Hashable {
    var dismissed: Set<String> = []
    var lastSeen: [String: Date] = [:]
    /// Labels the main machine's roster reported, for machines never connected.
    var labels: [String: String] = [:]
    /// Machines whose projects the phone lists, as the desktop app lists its own
    /// machine's: ones paired by hand and ones that served a fleet roster.
    /// Optional so a file saved before it existed still decodes.
    var home: Set<String>?
    /// Each machine's last known `aideEnabled`, so a cold start shows Persi as
    /// it was before the machines answer. Optional for older files.
    var aide: [String: Bool]?
    /// Each machine's last known names and colors of the whole fleet, so a cold
    /// start shows an offline machine as it was. Optional for older files.
    var nicknames: [String: [String: MachineNicknameEntry]]?
  }

  static let log = Logger(subsystem: "com.specwithcode.ios", category: "fleet")

  public let directory: URL
  private var state: State?
  /// In-memory cache of decoded shell snapshots to avoid decoding the same
  /// `shells/<env>.json` file twice during cold start.
  private var decodedSnapshots: [String: ShellSnapshot] = [:]
  private var loadedSnapshotIds: Set<String> = []
  /// Monotonic per-machine and global mutation versions to prevent an in-flight
  /// `preload` from overwriting a newer save or restoring a removed snapshot.
  private var snapshotVersions: [String: UInt64] = [:]
  private var clearVersion: UInt64 = 0

  public init(directory: URL) {
    self.directory = directory
  }

  private var stateURL: URL { directory.appendingPathComponent("fleet.json") }

  private func shellURL(_ environmentId: String) -> URL {
    Self.shellURL(for: environmentId, in: directory)
  }

  static func shellURL(for environmentId: String, in directory: URL) -> URL {
    let safe = environmentId.addingPercentEncoding(withAllowedCharacters: .alphanumerics) ?? environmentId
    return directory.appendingPathComponent("shells", isDirectory: true).appendingPathComponent("\(safe).json")
  }

  private func load() -> State {
    if let state { return state }
    let loaded = CacheFilePolicy.readIfAvailable(stateURL).flatMap { try? WireCoding.decoder.decode(State.self, from: $0) } ?? State()
    state = loaded
    return loaded
  }

  private func change(_ body: (inout State) -> Void) {
    var next = load()
    body(&next)
    guard next != state else { return }
    state = next
    do {
      try write(WireCoding.encoder.encode(next), to: stateURL)
    } catch {
      Self.log.error("Could not save fleet.json: \(String(describing: error), privacy: .public)")
    }
  }

  // MARK: Dismissed machines

  public func dismissed() -> Set<String> { load().dismissed }

  public func dismiss(_ environmentId: String) {
    snapshotVersions[environmentId, default: 0] &+= 1
    change { $0.dismissed.insert(environmentId) }
    try? FileManager.default.removeItem(at: shellURL(environmentId))
    decodedSnapshots[environmentId] = nil
    loadedSnapshotIds.remove(environmentId)
    change {
      $0.lastSeen[environmentId] = nil
      $0.labels[environmentId] = nil
      $0.home?.remove(environmentId)
      $0.aide?[environmentId] = nil
      $0.nicknames?[environmentId] = nil
    }
  }

  /// Pairing a machine by hand undoes its removal.
  public func undismiss(_ environmentId: String) {
    change { $0.dismissed.remove(environmentId) }
  }

  // MARK: Last seen and thread lists

  /// Reads only metadata from `fleet.json` without touching `shells/<env>.json`.
  public func nicknames(for environmentId: String) -> [String: MachineNicknameEntry]? {
    load().nicknames?[environmentId]
  }

  public func cached(_ environmentId: String) -> Cached {
    let snapshot: ShellSnapshot?
    if loadedSnapshotIds.contains(environmentId) {
      snapshot = decodedSnapshots[environmentId]
    } else {
      snapshot = CacheFilePolicy.readIfAvailable(shellURL(environmentId)).flatMap {
        try? WireCoding.decoder.decode(ShellSnapshot.self, from: $0)
      }
      loadedSnapshotIds.insert(environmentId)
      decodedSnapshots[environmentId] = snapshot
    }
    let state = load()
    return Cached(snapshot: snapshot, lastSeenAt: state.lastSeen[environmentId], aideEnabled: state.aide?[environmentId], nicknames: state.nicknames?[environmentId])
  }

  /// Preloads multiple machines' cached shells concurrently off the main actor.
  public func preload(environmentIds: [String]) async -> [String: Cached] {
    let missing = environmentIds.filter { !loadedSnapshotIds.contains($0) }
    let startClearVersion = clearVersion
    let startVersions = Dictionary(uniqueKeysWithValues: missing.map { ($0, snapshotVersions[$0, default: 0]) })
    let dir = directory
    if !missing.isEmpty {
      let decoded = await withTaskGroup(of: (String, ShellSnapshot?).self) { group in
        for env in missing {
          group.addTask {
            let url = Self.shellURL(for: env, in: dir)
            let snap = CacheFilePolicy.readIfAvailable(url).flatMap {
              try? WireCoding.decoder.decode(ShellSnapshot.self, from: $0)
            }
            return (env, snap)
          }
        }
        var results: [String: ShellSnapshot?] = [:]
        for await (env, snap) in group {
          results[env] = snap
        }
        return results
      }
      if clearVersion == startClearVersion {
        for (env, snap) in decoded {
          guard !loadedSnapshotIds.contains(env),
                snapshotVersions[env, default: 0] == startVersions[env] else { continue }
          loadedSnapshotIds.insert(env)
          decodedSnapshots[env] = snap
        }
      }
    }
    let state = load()
    var out: [String: Cached] = [:]
    out.reserveCapacity(environmentIds.count)
    for env in environmentIds {
      out[env] = Cached(
        snapshot: decodedSnapshots[env],
        lastSeenAt: state.lastSeen[env],
        aideEnabled: state.aide?[env],
        nicknames: state.nicknames?[env]
      )
    }
    return out
  }

  public func lastSeen() -> [String: Date] { load().lastSeen }

  public func setLastSeen(_ date: Date, for environmentId: String) {
    change { $0.lastSeen[environmentId] = date }
  }

  public func saveSnapshot(_ snapshot: ShellSnapshot, for environmentId: String) {
    snapshotVersions[environmentId, default: 0] &+= 1
    decodedSnapshots[environmentId] = snapshot
    loadedSnapshotIds.insert(environmentId)
    do {
      try write(WireCoding.encoder.encode(snapshot), to: shellURL(environmentId))
    } catch {
      Self.log.error("Could not cache the thread list of \(environmentId, privacy: .public): \(String(describing: error), privacy: .public)")
    }
  }

  /// Removes cached shell data for one machine without modifying user state (`dismissed`, `home`).
  public func removeCachedSnapshot(for environmentId: String) {
    snapshotVersions[environmentId, default: 0] &+= 1
    decodedSnapshots[environmentId] = nil
    loadedSnapshotIds.remove(environmentId)
    try? FileManager.default.removeItem(at: shellURL(environmentId))
  }

  /// Clears cached shell snapshots across machines (e.g. on sign-out or account removal)
  /// while preserving user state (`dismissed` and `home`) in `fleet.json`.
  public func clearCachedSnapshots(for environmentIds: Set<String>? = nil) {
    if let environmentIds {
      for env in environmentIds {
        removeCachedSnapshot(for: env)
      }
    } else {
      clearVersion &+= 1
      decodedSnapshots.removeAll()
      loadedSnapshotIds.removeAll()
      let shellsDir = directory.appendingPathComponent("shells", isDirectory: true)
      if let files = try? FileManager.default.contentsOfDirectory(at: shellsDir, includingPropertiesForKeys: nil) {
        for file in files { try? FileManager.default.removeItem(at: file) }
      }
    }
  }

  public func setAideEnabled(_ enabled: Bool, for environmentId: String) {
    change { $0.aide = ($0.aide ?? [:]).merging([environmentId: enabled]) { _, new in new } }
  }

  public func setNicknames(_ nicknames: [String: MachineNicknameEntry], for environmentId: String) {
    change { $0.nicknames = ($0.nicknames ?? [:]).merging([environmentId: nicknames]) { _, new in new } }
  }

  public func labels() -> [String: String] { load().labels }

  public func setLabels(_ labels: [String: String]) {
    change { $0.labels.merge(labels) { _, new in new } }
  }

  // MARK: Home machines

  public func home() -> Set<String> { load().home ?? [] }

  /// Nil until the phone first chose its home machines.
  public func savedHome() -> Set<String>? { load().home }

  public func setHome(_ home: Set<String>) {
    change { $0.home = home }
  }

  public func addHome(_ environmentId: String) {
    change { $0.home = ($0.home ?? []).union([environmentId]) }
  }

  private func write(_ data: Data, to url: URL) throws {
    try CacheFilePolicy.writeProtected(data, to: url, cacheRoot: directory)
  }
}
