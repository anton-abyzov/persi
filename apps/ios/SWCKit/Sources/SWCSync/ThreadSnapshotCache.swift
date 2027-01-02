import CryptoKit
import Foundation
import os
import SWCWire

/// Display-only cached conversation projection persisted on disk for instant
/// cold-start and offline rendering. Always reconciled via a fresh live
/// `subscribeThread(afterSequence: nil)` once connected.
public struct CachedThreadSnapshot: Codable, Hashable, Sendable {
  public static let currentSchemaVersion = 1

  public var schemaVersion: Int
  public var environmentId: String
  public var threadId: String
  public var cachedAt: Date
  public var title: String
  public var subtitle: String
  public var projectTitle: String?
  public var machineLabel: String
  public var projection: ThreadProjection

  public init(
    schemaVersion: Int = Self.currentSchemaVersion,
    environmentId: String,
    threadId: String,
    cachedAt: Date,
    title: String,
    subtitle: String,
    projectTitle: String? = nil,
    machineLabel: String,
    projection: ThreadProjection
  ) {
    self.schemaVersion = schemaVersion
    self.environmentId = environmentId
    self.threadId = threadId
    self.cachedAt = cachedAt
    self.title = title
    self.subtitle = subtitle
    self.projectTitle = projectTitle
    self.machineLabel = machineLabel
    self.projection = projection
  }
}

/// Bounded, privacy-safe LRU disk cache for recent thread projections under
/// `Fleet/threads/`.
///
/// Guarantees:
/// - Display-only snapshots (no `afterSequence` resume from sanitized disk state).
/// - Deterministic bounds: max 24 threads (LRU), max 80 visible turn items per
///   thread (preserving open requests), max 8 KiB per tool/diff payload, max
///   256 KiB per file, max 4 MiB total, 14-day TTL.
/// - First-unlock file protection on iOS + `isExcludedFromBackup = true` on the
///   cache directory and written files.
/// - Monotonic generation guard so an in-flight/debounced save can never
///   resurrect files after a machine removal, thread deletion, or sign-out wipe.
public actor ThreadSnapshotCache {
  public struct Limits: Sendable, Hashable {
    public var maxThreads: Int
    public var maxVisibleItems: Int
    public var maxPayloadBytes: Int
    public var maxFileBytes: Int
    public var maxTotalBytes: Int
    public var ttl: TimeInterval

    public init(
      maxThreads: Int = 24,
      maxVisibleItems: Int = 80,
      maxPayloadBytes: Int = 8 * 1024,
      maxFileBytes: Int = 256 * 1024,
      maxTotalBytes: Int = 4 * 1024 * 1024,
      ttl: TimeInterval = 14 * 86_400
    ) {
      self.maxThreads = maxThreads
      self.maxVisibleItems = maxVisibleItems
      self.maxPayloadBytes = maxPayloadBytes
      self.maxFileBytes = maxFileBytes
      self.maxTotalBytes = maxTotalBytes
      self.ttl = ttl
    }
  }

  struct Index: Codable, Hashable {
    var schemaVersion: Int = 1
    var entries: [String: IndexEntry] = [:]
  }

  struct IndexEntry: Codable, Hashable {
    var key: String
    var environmentId: String
    var threadId: String
    var fileName: String
    var bytes: Int
    var cachedAt: Date
    var lastAccessedAt: Date
  }

  static let log = Logger(subsystem: "com.specwithcode.ios", category: "thread-cache")

  public let directory: URL
  public let limits: Limits
  private let now: @Sendable () -> Date
  private var index: Index?
  private var generation: UInt64 = 0
  private var environmentTombstones: [String: UInt64] = [:]
  private var threadTombstones: [String: UInt64] = [:]

  public init(
    fleetDirectory: URL,
    limits: Limits = Limits(),
    now: @escaping @Sendable () -> Date = { Date() }
  ) {
    self.directory = fleetDirectory.appendingPathComponent("threads", isDirectory: true)
    self.limits = limits
    self.now = now
  }

  private var indexURL: URL { directory.appendingPathComponent("index.json") }

  public nonisolated static func cacheKey(environmentId: String, threadId: String) -> String {
    "\(environmentId)\u{001F}\(threadId)"
  }

  private nonisolated static func fileName(for key: String) -> String {
    let digest = SHA256.hash(data: Data(key.utf8))
    let hex = digest.map { String(format: "%02x", $0) }.joined()
    return "\(hex).json"
  }

  /// Captures the current write generation before preparing an async save.
  public func currentGeneration() -> UInt64 { generation }

  /// Loads a cached snapshot if present and within TTL, updating LRU access time.
  public func load(environmentId: String, threadId: String) -> CachedThreadSnapshot? {
    var idx = loadIndex()
    let key = Self.cacheKey(environmentId: environmentId, threadId: threadId)
    guard var entry = idx.entries[key] else { return nil }
    let current = now()
    if current.timeIntervalSince(entry.cachedAt) > limits.ttl {
      removeEntry(key: key, entry: entry, index: &idx)
      saveIndex(idx)
      return nil
    }
    let url = directory.appendingPathComponent(entry.fileName)
    guard let data = CacheFilePolicy.readIfAvailable(url) else {
      // Missing or unreadable before first unlock: treat as miss without deleting.
      return nil
    }
    guard let snapshot = try? WireCoding.decoder.decode(CachedThreadSnapshot.self, from: data),
          snapshot.schemaVersion == CachedThreadSnapshot.currentSchemaVersion else {
      removeEntry(key: key, entry: entry, index: &idx)
      saveIndex(idx)
      return nil
    }
    if current.timeIntervalSince(snapshot.cachedAt) > limits.ttl {
      removeEntry(key: key, entry: entry, index: &idx)
      saveIndex(idx)
      return nil
    }
    entry.lastAccessedAt = current
    idx.entries[key] = entry
    index = idx
    return snapshot
  }

  /// Sanitizes, bounds, and persists a thread snapshot. If `expectedGeneration`
  /// predates a wipe covering this environment or thread, the write is dropped.
  @discardableResult
  public func save(
    _ snapshot: CachedThreadSnapshot,
    expectedGeneration: UInt64? = nil
  ) -> Bool {
    let key = Self.cacheKey(environmentId: snapshot.environmentId, threadId: snapshot.threadId)
    if let expected = expectedGeneration {
      if let envTomb = environmentTombstones[snapshot.environmentId], expected < envTomb { return false }
      if let threadTomb = threadTombstones[key], expected < threadTomb { return false }
      if let globalTomb = environmentTombstones["*"], expected < globalTomb { return false }
    }
    guard let (encoded, _) = Self.encodeBounded(
      snapshot,
      maxVisibleItems: limits.maxVisibleItems,
      maxPayloadBytes: limits.maxPayloadBytes,
      maxFileBytes: limits.maxFileBytes
    ) else {
      return false
    }

    var idx = loadIndex()
    let name = Self.fileName(for: key)
    let url = directory.appendingPathComponent(name)
    do {
      try CacheFilePolicy.writeProtected(encoded, to: url, cacheRoot: directory.deletingLastPathComponent())
    } catch {
      Self.log.error("Could not save cached thread \(snapshot.threadId, privacy: .public): \(String(describing: error), privacy: .public)")
      return false
    }

    let ts = now()
    idx.entries[key] = IndexEntry(
      key: key,
      environmentId: snapshot.environmentId,
      threadId: snapshot.threadId,
      fileName: name,
      bytes: encoded.count,
      cachedAt: snapshot.cachedAt,
      lastAccessedAt: ts
    )
    evictIfNeeded(&idx, now: ts)
    saveIndex(idx)
    return true
  }

  /// Removes one cached thread and bumps its tombstone generation.
  public func remove(environmentId: String, threadId: String) {
    generation &+= 1
    let key = Self.cacheKey(environmentId: environmentId, threadId: threadId)
    threadTombstones[key] = generation
    var idx = loadIndex()
    if let entry = idx.entries[key] {
      removeEntry(key: key, entry: entry, index: &idx)
      saveIndex(idx)
    }
  }

  /// Removes all cached threads belonging to `environmentId`.
  public func removeAll(for environmentId: String) {
    generation &+= 1
    environmentTombstones[environmentId] = generation
    var idx = loadIndex()
    let keys = idx.entries.values.filter { $0.environmentId == environmentId }.map(\.key)
    guard !keys.isEmpty else { return }
    for key in keys {
      if let entry = idx.entries[key] {
        removeEntry(key: key, entry: entry, index: &idx)
      }
    }
    saveIndex(idx)
  }

  /// Prunes cached threads for `environmentId` that no longer exist in the live shell.
  public func prune(environmentId: String, keepingThreadIds validIds: Set<String>) {
    var idx = loadIndex()
    let stale = idx.entries.values.filter {
      $0.environmentId == environmentId && !validIds.contains($0.threadId)
    }
    guard !stale.isEmpty else { return }
    generation &+= 1
    for entry in stale {
      threadTombstones[entry.key] = generation
      removeEntry(key: entry.key, entry: entry, index: &idx)
    }
    saveIndex(idx)
  }

  /// Wipes every cached thread on disk (e.g. Connect sign-out or account removal).
  public func clearAll() {
    generation &+= 1
    environmentTombstones["*"] = generation
    index = Index()
    if let files = try? FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil) {
      for file in files { try? FileManager.default.removeItem(at: file) }
    }
  }

  /// Current number of indexed cached threads (for tests & diagnostics).
  public func count() -> Int { loadIndex().entries.count }

  /// Total bytes tracked in the index (for tests & diagnostics).
  public func totalBytes() -> Int { loadIndex().entries.values.reduce(0) { $0 + $1.bytes } }

  // MARK: - Sanitization & Bounding

  /// Produces a display-only bounded & sanitized `ThreadProjection` and encodes it
  /// within `maxFileBytes`. Progressively trims oldest non-pending items if needed.
  public nonisolated static func encodeBounded(
    _ snapshot: CachedThreadSnapshot,
    maxVisibleItems: Int = 80,
    maxPayloadBytes: Int = 8 * 1024,
    maxFileBytes: Int = 256 * 1024
  ) -> (Data, CachedThreadSnapshot)? {
    var itemCap = max(1, maxVisibleItems)
    let minCap = min(12, itemCap)
    while true {
      var candidate = snapshot
      candidate.projection = sanitize(
        snapshot.projection,
        maxVisibleItems: itemCap,
        maxPayloadBytes: maxPayloadBytes
      )
      guard let data = try? WireCoding.encoder.encode(candidate) else { return nil }
      if data.count <= maxFileBytes {
        return (data, candidate)
      }
      if itemCap <= minCap {
        // Last attempt: drop to 4 most recent items + pending requests.
        if itemCap > 4 {
          itemCap = 4
          continue
        }
        return nil
      }
      itemCap = max(minCap, itemCap / 2)
    }
  }

  /// Trims `projection` to the most recent `maxVisibleItems` visible turn items
  /// (always preserving pending runtime requests and their items) and truncates
  /// oversized tool/diff/reasoning payloads above `maxPayloadBytes`.
  public nonisolated static func sanitize(
    _ projection: ThreadProjection,
    maxVisibleItems: Int = 80,
    maxPayloadBytes: Int = 8 * 1024
  ) -> ThreadProjection {
    let pendingRequestIds = Set(projection.runtimeRequests.filter(\.isPending).map(\.id))

    let visible = projection.visibleTurnItems
    let retainedVisible: [ProjectedTurnItem]
    if visible.count <= maxVisibleItems {
      retainedVisible = visible
    } else {
      let tailStart = max(0, visible.count - maxVisibleItems)
      var keptIndices = Set(tailStart..<visible.count)
      for (i, row) in visible.enumerated() where !keptIndices.contains(i) {
        if isPendingRequestItem(row.item, pendingRequestIds: pendingRequestIds) {
          keptIndices.insert(i)
        }
      }
      retainedVisible = keptIndices.sorted().map { visible[$0] }
    }

    let sanitizedVisible = retainedVisible.map { row -> ProjectedTurnItem in
      var copy = row
      copy.item = sanitizeTurnItem(row.item, maxPayloadBytes: maxPayloadBytes)
      return copy
    }

    let retainedItemIds = Set(sanitizedVisible.map(\.item.id))
    let retainedRunIds = Set(sanitizedVisible.compactMap(\.item.runId))
    let retainedMessageIds = Set(sanitizedVisible.compactMap { messageId(of: $0.item) })
    let retainedPlanIds = Set(sanitizedVisible.compactMap { planId(of: $0.item) })

    let latestRunId = projection.latestRun?.id
    let retainedRuns = projection.runs.filter { run in
      retainedRunIds.contains(run.id) || run.id == latestRunId
    }
    let retainedMessages = projection.messages.filter { msg in
      retainedMessageIds.contains(msg.id)
    }.map { msg -> ConversationMessage in
      var copy = msg
      copy.text = truncateUTF8(copy.text, maxBytes: max(maxPayloadBytes * 2, 16 * 1024))
      copy.context = nil
      return copy
    }
    let retainedPlans = projection.plans.filter { retainedPlanIds.contains($0.id) }
    let retainedTurnItems = projection.turnItems.filter { retainedItemIds.contains($0.id) }.map {
      sanitizeTurnItem($0, maxPayloadBytes: maxPayloadBytes)
    }
    let retainedRequests = projection.runtimeRequests.filter { req in
      req.isPending || retainedItemIds.contains(req.id)
    }

    var result = projection
    result.runs = retainedRuns
    result.runtimeRequests = retainedRequests
    result.messages = retainedMessages
    result.plans = retainedPlans
    result.turnItems = retainedTurnItems
    result.visibleTurnItems = sanitizedVisible
    return result
  }

  private nonisolated static func isPendingRequestItem(_ item: TurnItem, pendingRequestIds: Set<String>) -> Bool {
    switch item.content {
    case let .approvalRequest(req):
      return pendingRequestIds.contains(req.requestId) || item.isInFlight
    case let .userInputRequest(req):
      return pendingRequestIds.contains(req.requestId) || item.isInFlight
    case let .accessRequest(req):
      return req.isPending
    case let .secretRequest(req):
      return req.isPending
    default:
      return false
    }
  }

  private nonisolated static func messageId(of item: TurnItem) -> String? {
    switch item.content {
    case let .userMessage(m): return m.messageId
    case let .assistantMessage(m): return m.messageId
    default: return nil
    }
  }

  private nonisolated static func planId(of item: TurnItem) -> String? {
    switch item.content {
    case let .proposedPlan(p): return p.planId
    case let .todoList(t): return t.planId
    default: return nil
    }
  }

  private nonisolated static func sanitizeTurnItem(_ item: TurnItem, maxPayloadBytes: Int) -> TurnItem {
    var copy = item
    copy.nativeItemRef = nil
    switch copy.content {
    case var .commandExecution(cmd):
      if let out = cmd.output, out.utf8.count > maxPayloadBytes {
        cmd.output = nil
        cmd.outputOmitted = true
      }
      if cmd.input.utf8.count > maxPayloadBytes {
        cmd.input = truncateUTF8(cmd.input, maxBytes: maxPayloadBytes)
      }
      copy.content = .commandExecution(cmd)

    case var .dynamicTool(tool):
      if let out = tool.output, estimatedSize(out) > maxPayloadBytes {
        tool.output = nil
        tool.outputOmitted = true
      }
      if estimatedSize(tool.input) > maxPayloadBytes {
        tool.input = .null
      }
      copy.content = .dynamicTool(tool)

    case var .fileChange(fc):
      if let d = fc.diffStr, d.utf8.count > maxPayloadBytes { fc.diffStr = nil }
      if let o = fc.oldStr, o.utf8.count > maxPayloadBytes { fc.oldStr = nil }
      if let n = fc.newStr, n.utf8.count > maxPayloadBytes { fc.newStr = nil }
      if var changes = fc.changes {
        for i in changes.indices {
          if let d = changes[i].diffStr, d.utf8.count > maxPayloadBytes {
            changes[i].diffStr = nil
          }
        }
        fc.changes = changes
      }
      copy.content = .fileChange(fc)

    case var .reasoning(r):
      if r.text.utf8.count > maxPayloadBytes {
        r.text = truncateUTF8(r.text, maxBytes: maxPayloadBytes)
      }
      copy.content = .reasoning(r)

    case var .userMessage(u):
      u.context = nil
      if u.text.utf8.count > max(maxPayloadBytes * 2, 16 * 1024) {
        u.text = truncateUTF8(u.text, maxBytes: max(maxPayloadBytes * 2, 16 * 1024))
      }
      copy.content = .userMessage(u)

    case var .assistantMessage(a):
      if a.text.utf8.count > max(maxPayloadBytes * 2, 16 * 1024) {
        a.text = truncateUTF8(a.text, maxBytes: max(maxPayloadBytes * 2, 16 * 1024))
      }
      copy.content = .assistantMessage(a)

    case var .proposedPlan(p):
      if p.markdown.utf8.count > max(maxPayloadBytes * 2, 16 * 1024) {
        p.markdown = truncateUTF8(p.markdown, maxBytes: max(maxPayloadBytes * 2, 16 * 1024))
      }
      copy.content = .proposedPlan(p)

    case let .unknown(type, _):
      copy.content = .unknown(type: type, raw: .null)

    default:
      break
    }
    return copy
  }

  private nonisolated static func truncateUTF8(_ s: String, maxBytes: Int) -> String {
    guard s.utf8.count > maxBytes else { return s }
    var end = s.startIndex
    var count = 0
    for ch in s {
      let bytes = ch.utf8.count
      if count + bytes > maxBytes { break }
      count += bytes
      end = s.index(after: end)
    }
    return String(s[..<end]) + "…"
  }

  private nonisolated static func estimatedSize(_ value: JSONValue) -> Int {
    switch value {
    case .null, .bool: return 5
    case .number: return 12
    case let .string(s): return s.utf8.count + 2
    case let .array(a): return a.reduce(2) { $0 + estimatedSize($1) + 1 }
    case let .object(o): return o.reduce(2) { $0 + $1.key.utf8.count + estimatedSize($1.value) + 4 }
    }
  }

  // MARK: - Index & Eviction

  private func loadIndex() -> Index {
    if let index { return index }
    let loaded = CacheFilePolicy.readIfAvailable(indexURL).flatMap {
      try? WireCoding.decoder.decode(Index.self, from: $0)
    } ?? Index()
    index = loaded
    return loaded
  }

  private func saveIndex(_ idx: Index) {
    index = idx
    do {
      let data = try WireCoding.encoder.encode(idx)
      try CacheFilePolicy.writeProtected(data, to: indexURL, cacheRoot: directory.deletingLastPathComponent())
    } catch {
      Self.log.error("Could not save thread cache index: \(String(describing: error), privacy: .public)")
    }
  }

  private func removeEntry(key: String, entry: IndexEntry, index: inout Index) {
    index.entries[key] = nil
    try? FileManager.default.removeItem(at: directory.appendingPathComponent(entry.fileName))
  }

  private func evictIfNeeded(_ idx: inout Index, now: Date) {
    // 1. Purge expired entries first.
    for (key, entry) in idx.entries where now.timeIntervalSince(entry.cachedAt) > limits.ttl {
      removeEntry(key: key, entry: entry, index: &idx)
    }

    // 2. Enforce thread count and total byte budgets via LRU eviction.
    var total = idx.entries.values.reduce(0) { $0 + $1.bytes }
    if idx.entries.count <= limits.maxThreads && total <= limits.maxTotalBytes { return }

    let ordered = idx.entries.values.sorted { a, b in
      if a.lastAccessedAt != b.lastAccessedAt { return a.lastAccessedAt < b.lastAccessedAt }
      return a.key < b.key
    }
    for entry in ordered {
      if idx.entries.count <= limits.maxThreads && total <= limits.maxTotalBytes { break }
      total -= entry.bytes
      removeEntry(key: entry.key, entry: entry, index: &idx)
    }
  }
}
