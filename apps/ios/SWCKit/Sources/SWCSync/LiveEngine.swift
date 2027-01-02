import Foundation
import Network
import Observation
import os
import SWCTransport
import SWCWire

/// The engine for real machines: one supervised socket per paired machine,
/// a shell subscription on each, and a thread subscription per open chat.
@MainActor
public final class LiveEngine: AppEngine {
  public struct Options: Sendable {
    /// Shown on the computer as the paired device's name. Read at each
    /// pairing, so a new name applies without a relaunch.
    public var clientLabel: @Sendable @MainActor () -> String
    /// Model updates are coalesced to at most one per interval.
    public var publishInterval: Duration
    /// `isLoading` turns off after this even if a machine never answers.
    public var loadingTimeout: Duration
    /// How long a command waits for a machine to come online.
    public var socketWait: Duration
    /// The same for a message or its photos: one good reconnect can take
    /// longer than `socketWait`. Time in the background does not count. Words
    /// from the watch or said aloud keep `socketWait`: their answer is due
    /// before the app's short time in the background ends.
    public var sendWait: Duration
    /// The longest one send may wait in all, over its photos and retries.
    public var sendWaitLimit: Duration
    /// The longest one send may stay open by the clock, time in the background
    /// included, so a message never goes out long after it was written.
    public var sendAgeLimit: Duration
    /// How often a waiting command cuts the machine's backoff short.
    public var nudgeInterval: Duration
    /// Retries of a command after a transient failure, with the same ids.
    public var retryLimit: Int
    public var retryDelay: Duration
    public var connection: MachineConnection.Configuration
    /// Watches the network path and skips reconnect backoff when it changes.
    public var monitorsNetwork: Bool
    /// First wait before a failed shell or thread stream subscribes again on
    /// the same socket; it doubles per failure up to `resubscribeMaximum`.
    public var resubscribeDelay: Duration
    public var resubscribeMaximum: Duration
    /// How often one connected machine is asked for the rest of its fleet.
    public var fleetLinkInterval: Duration
    /// How often a live thread list is saved for when its machine is unreachable.
    public var shellSaveInterval: Duration
    /// How long an open chat may trail the thread list before it subscribes again.
    public var staleThreadGrace: Duration
    /// Minimum time between two catch-ups of every live stream on foreground.
    public var resyncInterval: Duration
    /// How long a machine that has not connected yet reads "Connecting" after
    /// the app opens or comes back to the front, before it says offline. It
    /// covers the first attempt; a failed attempt shows at once.
    public var connectingGrace: Duration
    /// The longest a machine's first attempt may hold a linked Persi's seat
    /// (see `MachineEntry.isAwaiting`). An attempt ends sooner, as a
    /// connection or a failure: its descriptor, credential, ticket and socket
    /// steps each stop at 15 seconds. This is above their sum, so it only
    /// bounds an attempt that never reports either.
    public var verdictLimit: Duration
    /// The engine's clock, for the connecting grace and a send's wait.
    public var now: @Sendable () -> ContinuousClock.Instant

    public init(
      clientLabel: @escaping @Sendable @MainActor () -> String = { DeviceKind.current.noun },
      publishInterval: Duration = .milliseconds(50),
      loadingTimeout: Duration = .seconds(15),
      socketWait: Duration = .seconds(10),
      sendWait: Duration = .seconds(45),
      sendWaitLimit: Duration = .seconds(180),
      sendAgeLimit: Duration = .seconds(600),
      nudgeInterval: Duration = .seconds(10),
      retryLimit: Int = 3,
      retryDelay: Duration = .milliseconds(500),
      connection: MachineConnection.Configuration = MachineConnection.Configuration(),
      monitorsNetwork: Bool = true,
      resubscribeDelay: Duration = .milliseconds(250),
      resubscribeMaximum: Duration = .seconds(30),
      fleetLinkInterval: Duration = .seconds(600),
      shellSaveInterval: Duration = .seconds(120),
      staleThreadGrace: Duration = .seconds(3),
      resyncInterval: Duration = .seconds(10),
      connectingGrace: Duration = .seconds(3),
      verdictLimit: Duration = .seconds(90),
      now: @escaping @Sendable () -> ContinuousClock.Instant = { ContinuousClock.now }
    ) {
      self.clientLabel = clientLabel
      self.publishInterval = publishInterval
      self.loadingTimeout = loadingTimeout
      self.socketWait = socketWait
      self.sendWait = sendWait
      self.sendWaitLimit = sendWaitLimit
      self.sendAgeLimit = sendAgeLimit
      self.nudgeInterval = nudgeInterval
      self.retryLimit = retryLimit
      self.retryDelay = retryDelay
      self.connection = connection
      self.monitorsNetwork = monitorsNetwork
      self.resubscribeDelay = resubscribeDelay
      self.resubscribeMaximum = resubscribeMaximum
      self.fleetLinkInterval = fleetLinkInterval
      self.shellSaveInterval = shellSaveInterval
      self.staleThreadGrace = staleThreadGrace
      self.resyncInterval = resyncInterval
      self.connectingGrace = connectingGrace
      self.verdictLimit = verdictLimit
      self.now = now
    }
  }

  static let log = Logger(subsystem: "com.specwithcode.ios", category: "engine")
  static let startupSignposter = OSSignposter(subsystem: "com.specwithcode.ios", category: "startup")

  let registry: MachineRegistry
  let credentials: any CredentialStore
  let http: MachineHTTP
  let connector: any WebSocketConnector
  let options: Options

  weak var model: AppModel?
  /// The machine each linked Persi opens on from this phone.
  var aideSeats: AideSeatStore
  var machines: [String: MachineEntry] = [:]
  /// Pairing order, for the machines list.
  var machineOrder: [String] = []
  var controllers: [ChatTarget: SessionController] = [:]
  /// Utterances already handed to a machine once. Said again, one shows no second
  /// "sending" row: the machine may hold the first, and its chat will show it.
  var attemptedUtterances: Set<String> = []
  /// Sends that may have reached the machine without an answer, by chat. The
  /// same message sent again goes under the same ids and runs once. A chat
  /// without any has no key. See `LiveEngine+Unconfirmed`.
  var unconfirmedSends: [ChatTarget: [UnconfirmedSend]] = [:]
  /// Repeats waiting for the same message already on its way, by its command id.
  var unconfirmedWaits: [String: [UUID: CheckedContinuation<Void, any Error>]] = [:]
  /// Thread state of recently closed conversations, so reopening one resumes
  /// with `afterSequence` instead of downloading the snapshot again.
  var retainedThreads: [ChatTarget: RetainedThread] = [:]
  /// Least recently closed first.
  var retainedOrder: [ChatTarget] = []
  static let retainedThreadLimit = 8
  var active = true
  /// Goes up each time the app comes back to the front. A wait that slept
  /// through the background sees it here, not in `active`.
  var activations = 0
  var lastResync: ContinuousClock.Instant?
  var started = false
  var loadingDeadlinePassed = false
  /// Persi Connect, when the build is configured for it.
  let connect: ConnectRuntime?
  /// Thread lists and last-seen times kept for unreachable machines.
  let fleetCache: FleetCache?
  /// Bounded on-device LRU cache of recent thread projections (display-only).
  let threadCache: ThreadSnapshotCache?
  /// Compact <= 64 KiB Frame-0 startup bundle (`Fleet/launch.json`).
  let launchStore: LaunchSnapshotStore?
  /// Pre-hydrated thread snapshots loaded synchronously from `LaunchSnapshot`
  /// on Frame 0 so the first `open(session)` adopts them without a disk hop.
  var prehydratedThreads: [ChatTarget: CachedThreadSnapshot] = [:]
  /// Most recently opened chat target, saved into `LaunchSnapshot`.
  var lastOpenedTarget: ChatTarget?
  /// Debounced task that persists `LaunchSnapshot`.
  var launchSaveTask: Task<Void, Never>?
  /// Machines removed in this process so an in-flight `bootstrap()` never re-adds them.
  var removedMachineIds: Set<String> = []
  /// Threads explicitly deleted in this process (`ThreadSnapshotCache.cacheKey`) so
  /// closing an already-open session cannot write them back to disk.
  var deletedThreadKeys: Set<String> = []
  let handoffJournal: HandoffJournal
  /// Names of machines known from a fleet roster, by environment id.
  var fleetNames: [String: String] = [:]
  /// Machines whose projects are listed; see `FleetCache.home()`.
  var fleetHome: Set<String> = []
  var fleetLinkedAt: [String: ContinuousClock.Instant] = [:]
  /// Each machine's rows from the last publish, so a change on one machine
  /// does not summarize every other machine's threads again.
  let summaryCache = ShellSummaries.Cache()
  /// The user's machine nicknames, merged from every machine's settings.
  var fleetNicknames: [String: String] {
    fleetNicknameEntries.mapValues(\.name)
  }
  var fleetNicknameEntries: [String: MachineNicknameEntry] {
    MachineNickname.mergeEntries(machineOrder.compactMap { machines[$0] }.compactMap { $0.settings?.machineNicknames ?? $0.cachedNicknames })
  }
  var fleetLinking = false
  var connectionChanges: Set<String> = []
  /// Voice-only connections for a locked phone, by machine (1690 AC-02).
  var voiceConnections: [String: MachineConnection] = [:]
  private var publishTask: Task<Void, Never>?
  /// Publishes again when the earliest connecting grace runs out.
  private var graceTask: Task<Void, Never>?
  /// Publishes again when a row's state may next change with time alone.
  private var statusTimeTask: Task<Void, Never>?
  private var pathMonitor: NWPathMonitor?
  private var lastPath: NWPath?

  public init(
    registry: MachineRegistry,
    credentials: any CredentialStore = KeychainCredentialStore(),
    http: MachineHTTP = MachineHTTP(),
    connector: any WebSocketConnector = URLSessionWebSocketConnector(),
    options: Options = Options(),
    connect: ConnectRuntime? = nil,
    fleetCache: FleetCache? = nil,
    threadCache: ThreadSnapshotCache? = nil,
    launchStore: LaunchSnapshotStore? = nil,
    handoffDefaults: UserDefaults? = nil,
    aideSeatDefaults: UserDefaults? = nil
  ) {
    self.registry = registry
    self.credentials = credentials
    self.http = http
    self.connector = connector
    self.options = options
    self.connect = connect
    self.fleetCache = fleetCache
    self.threadCache = threadCache ?? fleetCache.map { ThreadSnapshotCache(fleetDirectory: $0.directory) }
    self.launchStore = launchStore ?? fleetCache.map { LaunchSnapshotStore(fleetDirectory: $0.directory) }
    self.handoffJournal = HandoffJournal(defaults: handoffDefaults)
    self.aideSeats = AideSeatStore(defaults: aideSeatDefaults)
  }

  /// The engine the app uses: the registry in Application Support and tokens in the Keychain.
  public convenience init(clientLabel: String) {
    self.init(clientLabel: { clientLabel })
  }

  /// Like `init(clientLabel:)`, asking for the device name at each pairing.
  /// With `account`, the person can sign in to Persi Connect.
  public convenience init(clientLabel: @escaping @Sendable @MainActor () -> String, account: (any ConnectAccount)? = nil) {
    let url = (try? MachineRegistry.defaultFileURL()) ?? FileManager.default.temporaryDirectory.appendingPathComponent("machines.json")
    let credentials = KeychainCredentialStore()
    let connect = account.map { ConnectRuntime(account: $0, credentials: credentials, clientLabel: clientLabel(), device: .current(label: clientLabel())) }
    let cache = FleetCache(directory: url.deletingLastPathComponent().appendingPathComponent("Fleet", isDirectory: true))
    self.init(registry: MachineRegistry(fileURL: url), credentials: credentials, options: Options(clientLabel: clientLabel), connect: connect, fleetCache: cache, handoffDefaults: .standard, aideSeatDefaults: .standard)
  }

  // MARK: - Lifecycle

  public func start(model: AppModel) {
    guard !started else { return }
    started = true
    self.model = model
    if options.monitorsNetwork { startPathMonitor() }
    if let connect { model.connect = ConnectState(methods: ConnectSignInMethod.offered(by: connect.account.config), user: connect.wasRemoved ? nil : connect.account.currentUser, wasRemoved: connect.wasRemoved) }
    prehydrateFromLaunchSnapshot(into: model)
    // Run registry/cache bootstrap and Connect sign-in restoration concurrently
    // so neither stalls the other on cold start.
    Task { await bootstrap() }
    Task { await startConnect() }
    if let connect {
      Task { [weak self] in
        guard let thumbprint = try? await connect.relay.thumbprint() else { return }
        connect.shortID = DeviceShortID.make(thumbprint: thumbprint)
        self?.schedulePublish()
      }
    }
    let timeout = options.loadingTimeout
    Task { [weak self] in
      try? await Task.sleep(for: timeout)
      guard let self else { return }
      self.loadingDeadlinePassed = true
      self.publishNow()
    }
  }

  /// Synchronous Frame-0 pre-hydration from `machines.json` (sole source of truth)
  /// and `Fleet/launch.json` (<= 64 KiB). Populates `model` before the first frame
  /// renders while keeping `model.isLoading = true` and connecting grace armed.
  private func prehydrateFromLaunchSnapshot(into model: AppModel) {
    guard let launchStore else { return }
    let signpost = Self.startupSignposter.beginInterval("PrehydrateFrame0")
    defer { Self.startupSignposter.endInterval("PrehydrateFrame0", signpost) }

    let records = MachineRegistry.readSync(from: registry.fileURL)
    guard !records.isEmpty else { return }
    guard let launch = LaunchSnapshotStore.readSync(from: launchStore.fleetDirectory) else { return }

    let registeredIds = Set(records.map(\.environmentId))
    fleetNames = launch.labels
    fleetHome = launch.home.intersection(registeredIds)
    if fleetHome.isEmpty, let first = Self.firstPairedByHand(records) {
      fleetHome = [first]
    }

    for record in records {
      let env = record.environmentId
      guard machines[env] == nil else { continue }
      let entry = addMachine(record, credential: nil, startConnection: false)
      entry.cachedSnapshot = launch.shells[env]
      entry.cachedNicknames = launch.nicknames[env]
      entry.cachedAideEnabled = launch.aideEnabled[env]
      entry.lastSeenAt = launch.lastSeen[env]
    }

    publishNow()

    if let target = launch.lastTarget,
       let lastThread = launch.lastThread,
       let entry = machines[target.environmentId] {
      prehydratedThreads[target] = lastThread
      lastOpenedTarget = target
      let session = model.session(for: target)
      applyCachedThread(lastThread, to: session, entry: entry)
    }
  }

  func bootstrap() async {
    let signpost = Self.startupSignposter.beginInterval("Bootstrap")
    defer { Self.startupSignposter.endInterval("Bootstrap", signpost) }

    let records = await registry.all()
    let envIds = records.map(\.environmentId)
    let fleetCache = self.fleetCache
    // Decode full FleetCache shells concurrently off the main actor while
    // Keychain credentials are read and sockets start dialing.
    let preloadTask = Task { () -> [String: FleetCache.Cached]? in
      await fleetCache?.preload(environmentIds: envIds)
    }

    let credentials = self.credentials
    let resolved: [(MachineRecord, MachineCredential?)] = await Task.detached(priority: .userInitiated) {
      records.map { record in
        Self.adoptLegacyCredential(record, in: credentials)
        return (record, credentials.bestCredential(for: record))
      }
    }.value

    // Re-read the registry after the Keychain suspension so machines removed
    // during bootstrap (from pre-hydrated UI or Connect sign-out) never return.
    let currentRecords = await registry.all()
    let currentByEnv = Dictionary(uniqueKeysWithValues: currentRecords.map { ($0.environmentId, $0) })
    let liveIds = Set(currentByEnv.keys).subtracting(removedMachineIds)
    for env in Array(machines.keys) where !liveIds.contains(env) {
      if let stale = machines[env], !stale.connectionStarted {
        machines.removeValue(forKey: env)
        machineOrder.removeAll { $0 == env }
        stale.cancel()
      }
    }

    for (record, credential) in resolved {
      let env = record.environmentId
      guard liveIds.contains(env), let currentRecord = currentByEnv[env] else { continue }
      if let existing = machines[env] {
        // Always apply the latest registry record (preserving pauses or edits made
        // during bootstrap) plus permissions and expiry, even if `setActive(true)`
        // already started dialing before bootstrap finished.
        let alreadyStarted = existing.connectionStarted
        existing.record = currentRecord
        existing.permissions = credential?.permissions
        existing.tokenDaysLeft = credential?.daysLeft()
        existing.answered = existing.answered || !currentRecord.enabled
        for controller in controllers.values where controller.environmentId == env {
          refreshMeta(controller)
        }
        if active {
          existing.connectionStarted = true
          let connection = existing.connection
          Task {
            await connection.update(currentRecord)
            if !alreadyStarted {
              await connection.setActive(true)
            }
          }
        } else if alreadyStarted {
          let connection = existing.connection
          Task { await connection.update(currentRecord) }
        }
      } else {
        addMachine(currentRecord, credential: credential)
      }
    }

    let preloaded = await preloadTask.value
    await loadFleetCache(preloaded: preloaded)
    publishNow()
  }

  /// A token saved before tokens were bound to their route belongs to the
  /// machine's only saved route; with several, its issuer is unknown.
  nonisolated static func adoptLegacyCredential(_ record: MachineRecord, in credentials: any CredentialStore) {
    let saved = record.routes.filter { !$0.learned }
    guard saved.count == 1, let route = saved.first,
          (try? credentials.credential(for: route, of: record.environmentId)) == nil else { return }
    _ = try? credentials.adoptLegacyCredential(for: record.environmentId, issuer: route.issuer)
  }

  func adoptLegacyCredential(_ record: MachineRecord) {
    Self.adoptLegacyCredential(record, in: credentials)
  }

  public func setActive(_ value: Bool) {
    let wasActive = active
    active = value
    if value, !wasActive { activations += 1 }
    if !value { saveFleetCache() }
    if value { refreshConnectIfStale() }
    // Back in front, every connection starts again: each machine not yet
    // connected reads "Connecting" through its first attempt.
    if value, !wasActive {
      for entry in machines.values { startConnectingGrace(entry) }
      scheduleGraceExpiry()
    } else if !value {
      // In the background every socket closes. That says nothing about the
      // machines, so each one keeps "no verdict yet" until it is tried again.
      for entry in machines.values {
        entry.settlingUntil = nil
        entry.awaitsVerdict = true
        entry.verdictArmed = false
        entry.verdictDeadline = nil
      }
      scheduleGraceExpiry()
    }
    for entry in machines.values {
      if value { entry.connectionStarted = true }
      let connection = entry.connection
      // Tasks may run out of order; each applies the latest flag.
      Task { [weak self] in await connection.setActive(self?.active ?? value) }
    }
    // Back in front with sockets that stayed open: they may have stalled
    // unnoticed, so the lists and open chats catch up from where they were.
    if value, wasActive { resyncLive() }
  }

  /// Subscribes the shells and open chats again on their live sockets,
  /// resuming from the last sequence, at most once per `resyncInterval`.
  func resyncLive() {
    let now = ContinuousClock.now
    if let last = lastResync, now - last < options.resyncInterval { return }
    lastResync = now
    for entry in machines.values {
      guard let socket = entry.socket else { continue }
      entry.shellTask?.cancel()
      entry.shellTask = Task { [weak self] in
        guard let self, !(await socket.isClosed) else { return }
        await self.subscribeShell(entry, socket)
      }
    }
    for controller in controllers.values { resync(controller) }
  }

  public func reconnect(machineId: String) {
    guard let connection = machines[machineId]?.connection else { return }
    Task { await connection.reconnect() }
  }

  public func wake(machineId: String) {
    guard let connection = machines[machineId]?.connection else { return }
    Task { await connection.networkChanged() }
  }

  // MARK: - Machines

  @discardableResult
  func addMachine(_ record: MachineRecord, credential: MachineCredential?, startConnection: Bool = true) -> MachineEntry {
    let connection = MachineConnection(record: record, credentials: credentials, http: http, connector: connector, configuration: options.connection, authorizer: connect?.authorizer)
    let entry = MachineEntry(record: record, connection: connection)
    entry.permissions = credential?.permissions
    entry.tokenDaysLeft = credential?.daysLeft()
    entry.answered = !record.enabled
    let env = record.environmentId
    machines[env] = entry
    if !machineOrder.contains(env) { machineOrder.append(env) }

    entry.tasks.append(Task { [weak self] in
      for await status in await connection.statusUpdates() {
        self?.statusChanged(env, status)
      }
    })
    entry.tasks.append(Task { [weak self] in
      for await socket in await connection.connectedSockets() {
        self?.socketConnected(env, socket)
      }
    })
    if active {
      startConnectingGrace(entry)
      scheduleGraceExpiry()
      if startConnection {
        entry.connectionStarted = true
        Task { await connection.setActive(true) }
      }
    }
    return entry
  }

  // MARK: - Connecting grace

  /// Starts the window in which `entry`, until it connects, reads "Connecting".
  /// A status that still says connected may be from before the app went to
  /// the background, so the window starts anyway; connecting ends it.
  func startConnectingGrace(_ entry: MachineEntry) {
    entry.settlingUntil = entry.record.enabled ? options.now() + options.connectingGrace : nil
    // The attempt may outlast the grace: its verdict is still out.
    entry.awaitsVerdict = entry.record.enabled
    entry.verdictArmed = false
    entry.verdictDeadline = entry.record.enabled ? options.now() + options.verdictLimit : nil
  }

  /// Publishes when the earliest running grace ends, so a machine that never
  /// answered turns offline on screen without waiting for another event.
  func scheduleGraceExpiry() {
    graceTask?.cancel()
    graceTask = nil
    let now = options.now()
    let graces = machines.values.filter { $0.isSettling(at: now) }.compactMap(\.settlingUntil)
    let verdicts = machines.values.filter { $0.isAwaiting(at: now) }.compactMap(\.verdictDeadline)
    guard let deadline = (graces + verdicts).min() else { return }
    let delay = deadline - now
    graceTask = Task { [weak self] in
      try? await Task.sleep(for: delay)
      guard !Task.isCancelled, let self else { return }
      self.graceTask = nil
      self.publishNow()
      self.scheduleGraceExpiry()
    }
  }

  func statusChanged(_ env: String, _ status: MachineConnection.Status) {
    guard let entry = machines[env] else { return }
    let dropped = entry.status.state == .connected && status.state != .connected
    if dropped { markSeen(entry) }
    entry.status = status
    entry.noteApproval(status)
    entry.noteSignIn(status)
    if case let .connect(error)? = status.lastError, error.isDeviceRemoved {
      Task { await connectHandleRemoval(error) }
    } else if status.state == .needsRepair, status.lastError == .connect(.signedOut) {
      // Only an attempt that ended this way is a refusal. A computer reached through Connect found the session gone: the
      // account card must say so too, not keep showing Clerk's cached user.
      // With nobody signed in there was no session to refuse, and a sign-in
      // that lands before this is handled is newer than the refusal.
      if let connect, connect.account.currentUser != nil || model?.connect?.user != nil {
        let generation = connect.signInGeneration
        Task {
          guard generation == connect.signInGeneration else { return }
          await connectSessionRejected()
        }
      }
    }
    if let days = status.tokenDaysLeft { entry.tokenDaysLeft = days }
    // A computer got through again: the relay accepts the session Clerk kept.
    if status.state == .connected, let connect, connect.lastUnconfirmed != nil {
      connect.lastUnconfirmed = nil
      updateConnect { if $0.lastError == ConnectState.relayRefusedMessage { $0.lastError = nil } }
    }
    if status.state == .connected {
      for session in model?.cachedSessions(on: env) ?? [] { session.clearOfflineError() }
    }
    // Connected, or the attempt really failed: the grace is over for good.
    if status.state == .connected || MachineEntry.isFailure(status) {
      entry.settlingUntil = nil
      // A failure is a verdict only on an attempt seen to start since the
      // app came to the front. A socket closed for the background, or a
      // failure from before it that arrives late, says nothing.
      if status.state == .connected || (active && entry.verdictArmed) { entry.awaitsVerdict = false }
    } else if dropped, active {
      // A dropped connection that is reconnecting reads "Connecting" through
      // the grace, as at launch, so a short Wi-Fi blip never says offline.
      startConnectingGrace(entry)
      scheduleGraceExpiry()
    }
    // A new attempt, not a wait between two: its outcome is the verdict. The
    // deadlines are read again, since an earlier status may have hidden them.
    if active, !entry.verdictArmed, status.retryAt == nil, status.state == .connecting || status.state == .reconnecting {
      entry.verdictArmed = true
      scheduleGraceExpiry()
    }
    switch status.state {
    case .connected:
      break
    case .needsRepair, .unsupported:
      entry.answered = true
      entry.isSynchronized = false
    case .offline, .connecting, .reconnecting:
      entry.isSynchronized = false
      if status.lastError != nil { entry.answered = true }
    }
    // Status and socket events have separate consumers. A buffered probe
    // must not overwrite the newer name received through server.getConfig.
    if entry.config == nil, let label = status.descriptor?.label { rename(entry, label) }
    for controller in controllers.values where controller.environmentId == env {
      refreshMeta(controller)
    }
    schedulePublish()
  }

  func socketConnected(_ env: String, _ socket: RpcSocket) {
    guard let entry = machines[env], entry.record.enabled else {
      Task { await socket.close() }
      return
    }
    Self.startupSignposter.emitEvent("SocketConnected", "\(env, privacy: .public)")
    entry.socket = socket
    entry.settingsAreLive = false
    entry.configTask?.cancel()
    entry.shellTask?.cancel()
    entry.settingsTask?.cancel()
    entry.deviceTask?.cancel()
    entry.configTask = Task { [weak self] in await self?.loadConfig(entry, socket) }
    entry.shellTask = Task { [weak self] in await self?.subscribeShell(entry, socket) }
    entry.settingsTask = Task { [weak self] in await self?.watchSettings(entry, socket) }
    entry.deviceTask = Task { [weak self] in await self?.watchDevices(entry, socket) }
    pumpSessions(on: env)
  }

  func loadConfig(_ entry: MachineEntry, _ socket: RpcSocket) async {
    let generation = entry.catalogGeneration
    do {
      let value = try await socket.call(tag: RpcMethod.serverGetConfig.rawValue)
      var config = try await Self.decode(ServerConfig.self, from: value)
      guard machines[entry.environmentId] === entry, entry.socket === socket else { return }
      if entry.catalogGeneration != generation, let current = entry.config {
        config.providers = current.providers
        config.teamRules = entry.teamRules
      }
      entry.config = config
      teamRulesChanged(entry, config.teamRules)
      if let settings = config.settings, entry.socket === socket { adopt(settings, for: entry) }
      rename(entry, config.environment.label)
      learnRoutes(entry, socket, config.directEndpoints.map(\.httpBaseUrl))
      schedulePublish()
      Task { [weak self] in await self?.linkFleet(via: entry) }
    } catch is CancellationError {
    } catch {
      Self.log.error("server.getConfig failed on \(entry.environmentId, privacy: .public): \(String(describing: error), privacy: .public)")
      verifySessionIfUnauthorized(entry, error)
    }
  }

  /// Keeps the shell subscribed on this socket. A failed or ended stream on a
  /// socket that is still open subscribes again with backoff, resuming from the
  /// last snapshot, as client-runtime does; authorization failures are final.
  func subscribeShell(_ entry: MachineEntry, _ socket: RpcSocket) async {
    let sync = entry.shell
    var failures = 0
    while !Task.isCancelled {
      await sync.beginSubscription()
      let input = SubscribeShellInput(afterSequence: await sync.resumeSequence, requestCompletionMarker: true)
      let payload = (try? JSONValue.from(input)) ?? .object([:])
      let stream = await socket.stream(tag: RpcMethod.subscribeShell.rawValue, payload: payload)
      do {
        for try await chunk in stream {
          failures = 0
          let update = await sync.apply(chunk.values)
          chunk.ack()
          // A cancelled task (a foreground catch-up) must not write over the new subscription.
          if Task.isCancelled { return }
          if let update { shellUpdated(entry, update) }
        }
      } catch is CancellationError {
        return
      } catch let error as ServerError {
        Self.log.error("Shell subscription failed on \(entry.environmentId, privacy: .public): \(error.message, privacy: .public)")
        entry.answered = true
        verifySessionIfUnauthorized(entry, error)
        if case .authorization = error.kind {
          markShellStale(entry, socket)
          return
        }
      } catch {
        // The socket closed; the next socket subscribes again.
        markShellStale(entry, socket)
        return
      }
      // The stream failed or ended while the socket may still be open.
      guard !Task.isCancelled, machines[entry.environmentId] === entry, entry.socket === socket, !(await socket.isClosed) else {
        markShellStale(entry, socket)
        return
      }
      markShellStale(entry, socket)
      let delay = resubscribeDelay(afterFailures: failures)
      failures += 1
      try? await Task.sleep(for: delay)
    }
  }

  /// The shell list stopped being live on this socket.
  func markShellStale(_ entry: MachineEntry, _ socket: RpcSocket) {
    // A cancelled task or a replaced socket must not mark the new subscription stale.
    guard !Task.isCancelled, machines[entry.environmentId] === entry, entry.socket === socket else { return }
    entry.isSynchronized = false
    schedulePublish()
  }

  /// Backoff before subscribing again on the same socket: doubles from
  /// `resubscribeDelay` up to `resubscribeMaximum`.
  func resubscribeDelay(afterFailures failures: Int) -> Duration {
    min(options.resubscribeDelay * (1 << min(max(failures, 0), 16)), options.resubscribeMaximum)
  }

  func shellUpdated(_ entry: MachineEntry, _ update: ShellSync.Update) {
    guard machines[entry.environmentId] === entry else { return }
    let first = entry.snapshot == nil && update.snapshot != nil
    entry.snapshot = update.snapshot
    entry.reconcileConfirmedSettings()
    if update.snapshot != nil { entry.cachedSnapshot = nil }
    entry.isSynchronized = update.isSynchronized
    if update.caughtUp { entry.caughtUpAt = Date() }
    if update.isSynchronized {
      saveShellIfDue(entry)
      if let snapshot = update.snapshot, let threadCache {
        var keptIds = Set(snapshot.threads.map(\.id))
        for archived in snapshot.archivedThreads { keptIds.insert(archived.id) }
        for project in snapshot.projects {
          if !project.coordinatorThreadId.isEmpty { keptIds.insert(project.coordinatorThreadId) }
          if let named = project.workspaceSettings?.coordinatorThreadId, !named.isEmpty { keptIds.insert(named) }
        }
        let env = entry.environmentId
        Task { await threadCache.prune(environmentId: env, keepingThreadIds: keptIds) }
      }
      if first || update.caughtUp {
        Self.startupSignposter.emitEvent("ShellSynced", "\(entry.environmentId, privacy: .public)")
        persistLaunchSnapshot()
      }
    }
    if update.snapshot != nil || update.isSynchronized { entry.answered = true }
    if first { pumpSessions(on: entry.environmentId) }
    schedulePublish()
  }

  func rename(_ entry: MachineEntry, _ label: String) {
    let label = label.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !label.isEmpty, label != entry.record.label else { return }
    entry.record.label = label
    let registry = self.registry
    let env = entry.environmentId
    Task { _ = try? await registry.update(env) { $0.label = label } }
  }

  /// Saves the addresses the server reports, so another route can take over
  /// later. They use the token of the route this socket was opened on.
  func learnRoutes(_ entry: MachineEntry, _ socket: RpcSocket, _ reported: [String]) {
    let registry = self.registry
    let env = entry.environmentId
    Task { [weak self] in
      // A Connect token is bound to the device key and only goes to the tunnel.
      guard let route = await entry.connection.route(of: socket), route.issuer != ConnectAuthorizer.issuer,
            let updated = try? await registry.mergeLearnedRoutes(reported, issuer: route.issuer, for: env) else { return }
      guard let self, self.machines[env] === entry, updated.routes != entry.record.routes else { return }
      entry.record.routes = updated.routes
      await entry.connection.update(entry.record)
    }
  }

  func verifySessionIfUnauthorized(_ entry: MachineEntry, _ error: Error) {
    guard let server = (error as? ServerError) ?? (error as? SyncError)?.serverError,
          case .authorization = server.kind else { return }
    let connection = entry.connection
    Task { await connection.verifySession() }
  }

  // MARK: - Publishing

  func schedulePublish() {
    guard publishTask == nil else { return }
    let interval = options.publishInterval
    publishTask = Task { [weak self] in
      try? await Task.sleep(for: interval)
      // publishNow() cancels this task and publishes itself; a cancelled task
      // must neither publish again nor clear a newer task's handle.
      guard !Task.isCancelled, let self else { return }
      self.publishTask = nil
      self.publish()
    }
  }

  /// Publishes when the earliest snooze ends, receipt expires or turn can
  /// stall, so a quiet fleet's rows follow the clock as the desktop's do.
  func scheduleStatusTimeChange(now: Date) {
    statusTimeTask?.cancel()
    statusTimeTask = nil
    guard let wake = summaryCache.nextWake(after: now) else { return }
    let delay = Duration.seconds(wake.timeIntervalSince(now))
    statusTimeTask = Task { [weak self] in
      try? await Task.sleep(for: delay)
      guard !Task.isCancelled, let self else { return }
      self.statusTimeTask = nil
      self.publishNow()
    }
  }

  func publishNow() {
    publishTask?.cancel()
    publishTask = nil
    publish()
  }

  func publish() {
    guard let model else { return }
    let entries = machineOrder.compactMap { machines[$0] }
    let nicknameEntries = fleetNicknameEntries
    let nicknames = nicknameEntries.mapValues(\.name)
    let colors = MachineNickname.colors(of: machineOrder + fleetNames.keys, entries: nicknameEntries)
    let now = options.now()
    assign(model, \.machines, entries.map { entry in
      var machine = summary(entry, nicknames: nicknames, now: now)
      machine.color = colors[entry.environmentId]
      return machine
    })
    assign(model, \.machineColors, colors)
    // The name machines list for this phone: Connect's, frozen when it started.
    assign(model, \.thisPhoneName, connect?.clientLabel ?? options.clientLabel())
    assign(model, \.thisPhoneShortID, connect?.shortID)
    // Persi is a switch in the desktop's settings; any machine saying so shows it.
    let aideEnabled = AideSetting.visible(entries.map { aideMachine($0, nicknames: nicknames) }, previous: model.aideEnabled)
    assign(model, \.aideEnabled, aideEnabled)
    assign(model, \.replyStyles, entries.reduce(into: [:]) { styles, entry in
      if let value = replyStyles(entry) { styles[entry.environmentId] = value }
    })

    // One clock reading for the rows and the wake-up, so a change falling between two readings is not lost.
    let statusNow = Date()
    let output = ShellSummaries.build(entries.map { entry in
      // A live list replaces the saved one wholesale, so a reconnect never doubles rows.
      ShellSummaries.Machine(environmentId: entry.environmentId, label: entry.label, online: entry.isOnline, canOperate: entry.canOperate, settling: entry.isSettling(at: now), awaiting: entry.isAwaiting(at: now), snapshot: entry.snapshot ?? entry.cachedSnapshot, projectOrder: entry.settings?.sidebarProjectOrder, scratchWorkspaceRoot: entry.config?.scratchWorkspaceRoot, lastSeenAt: entry.lastSeenAt, providers: entry.config?.providers ?? [])
    }, names: fleetNames, nicknames: nicknames, colors: colors, home: fleetHome, includeAide: aideEnabled, aideChoice: aideSeats.choice, cache: summaryCache, now: statusNow)
    // Automatic keeps the seat it talks to: remember it once its machine is online.
    var choice = aideSeats.choice
    choice.last.merge(output.aideTalk) { _, talk in talk }
    aideSeats.save(choice)
    assign(model, \.aideSeatPicks, choice.picks)
    assign(model, \.aide, output.aide)
    assign(model, \.aideSeats, output.aideSeats)
    assign(model, \.projects, output.projects)
    assign(model, \.threadsByProject, output.threadsByProject)
    assign(model, \.recentThreads, output.recentThreads)
    scheduleStatusTimeChange(now: statusNow)
    assign(model, \.devices, entries.reduce(into: [:]) { devices, entry in
      // An offline machine's last state is stale, so it offers no devices.
      if entry.record.enabled, entry.isOnline, let value = entry.devices { devices[entry.environmentId] = value }
    })

    let loading = !loadingDeadlinePassed && entries.contains { $0.record.enabled && !$0.answered }
    assign(model, \.isLoading, loading)
    assign(model, \.allShellsLoaded, entries.allSatisfy { !$0.record.enabled || $0.snapshot != nil })
    assign(model, \.unloadedShells, Set(entries.filter { $0.snapshot == nil }.map(\.environmentId)))

    for controller in controllers.values {
      if controller.threadId == nil {
        pump(controller)
        // Without a socket `pump` does nothing, so the machine state is set here.
        refreshMeta(controller)
      } else {
        retryMissingCoordinator(controller)
        followCoordinator(controller)
        refreshMeta(controller)
        checkBehind(controller)
      }
      visitIfUnread(controller)
    }
  }

  /// The name the machine goes by in rows, titles and notices.
  func displayName(_ entry: MachineEntry, nicknames: [String: String]? = nil) -> String {
    MachineNickname.resolve(environmentId: entry.environmentId, label: entry.label, nicknames: nicknames ?? fleetNicknames)
  }

  /// Names machines by environment id for routed messages: a paired machine's
  /// display name, else a fleet name, else the id itself.
  func machineLabelResolver() -> (String) -> String {
    let nicknames = fleetNicknames
    let names = machines.mapValues { displayName($0, nicknames: nicknames) }
    let fleet = fleetNames
    return { id in
      names[id] ?? MachineNickname.resolve(environmentId: id, label: fleet[id] ?? "", nicknames: nicknames)
    }
  }

  func aideMachine(_ entry: MachineEntry, nicknames: [String: String]? = nil) -> AideSetting.Machine {
    AideSetting.Machine(environmentId: entry.environmentId, displayName: displayName(entry, nicknames: nicknames), enabled: entry.record.enabled, aideEnabled: entry.settings?.aideEnabled, cachedAideEnabled: entry.cachedAideEnabled, canOperate: entry.canOperate, listed: entry.isOnline || entry.cachedSnapshot != nil)
  }

  func summary(_ entry: MachineEntry, nicknames: [String: String]? = nil, now: ContinuousClock.Instant? = nil) -> MachineSummary {
    let settling = entry.isSettling(at: now ?? options.now())
    var status: MachineStatus = entry.record.enabled ? (MachineStatus(rawValue: entry.status.state.rawValue) ?? .offline) : .offline
    let refusedSignIn = entry.stoppedOnSignIn
    let holdsUser = model?.connect?.user != nil
    // Signed in, so there is nothing to sign in to: the machine is out of
    // reach for now, and the engine keeps trying.
    if refusedSignIn, holdsUser, entry.record.enabled { status = .offline }
    // Waiting for the owner to type the code: each retry, a return to the app
    // or a Reconnect would otherwise flash "Connecting" over the code.
    if entry.approvalCode != nil, status != .connected { status = .offline }
    // No attempt has answered yet: offline here only means "no socket yet",
    // and a dropped connection reads "Connecting" as at launch.
    if settling, status == .offline || status == .reconnecting { status = .connecting }
    var result = MachineSummary(
      id: entry.environmentId,
      label: entry.label,
      displayName: displayName(entry, nicknames: nicknames),
      status: status,
      platform: entry.config?.environment.platform.displayName ?? entry.status.descriptor?.platformLabel,
      serverVersion: entry.config?.environment.serverVersion ?? entry.status.descriptor?.serverVersion,
      address: (entry.status.route ?? entry.record.rankedRoutes.first)?.address,
      tokenDaysLeft: entry.record.routes.isEmpty || entry.status.route?.issuer == ConnectAuthorizer.issuer ? nil : entry.tokenDaysLeft,
      isStale: entry.isOnline && entry.snapshot != nil && !entry.isSynchronized,
      viaConnect: entry.record.connectRoute != nil,
      needsSignIn: (refusedSignIn || entry.lacksSignIn) && !holdsUser,
      checkedAt: entry.isOnline ? nil : connect?.checkedAt[entry.environmentId],
      hasDirectPairing: !entry.record.routes.isEmpty
    )
    result.isDisconnected = !entry.record.enabled
    result.signInUnconfirmed = refusedSignIn && holdsUser
    result.isSettling = settling
    result.caughtUpAt = entry.isOnline ? entry.caughtUpAt : nil
    if case .http(status: 429, code: _)? = entry.status.lastError { result.isRefusingSignIns = true }
    if case let .teamRules(message)? = entry.status.lastError { result.teamRulesRefusal = message }
    result.deviceApprovalCode = entry.approvalCode
    // A remembered code with a different last error: the machine did not answer.
    if entry.approvalCode != nil, let error = entry.status.lastError {
      if case .awaitingApproval = error {} else { result.approvalReachable = false }
    }
    result.teamRules = entry.teamRules.map(TeamRulesInfo.init)
    return result
  }

  // MARK: - Network

  private func startPathMonitor() {
    let monitor = NWPathMonitor()
    monitor.pathUpdateHandler = { [weak self] path in
      Task { @MainActor in self?.pathChanged(path) }
    }
    monitor.start(queue: DispatchQueue(label: "com.specwithcode.ios.path"))
    pathMonitor = monitor
  }

  private func pathChanged(_ path: NWPath) {
    defer { lastPath = path }
    // Equality includes the effective route, so a Wi-Fi to cellular switch
    // still interrupts backoff even when both paths are satisfied.
    guard let lastPath, path.status == .satisfied, path != lastPath else { return }
    for entry in machines.values {
      let connection = entry.connection
      Task { await connection.networkChanged() }
    }
  }

  // MARK: - Helpers

  /// Decodes a result away from the main actor.
  @concurrent
  nonisolated static func decode<T: Decodable & Sendable>(_ type: T.Type, from value: JSONValue) async throws -> T {
    try value.decode(T.self)
  }

  static func newId() -> String { UUID().uuidString.lowercased() }
}

/// Sets an observable property only when the value differs, so views that
/// read it are not invalidated for nothing.
@MainActor
func assign<Root: AnyObject, Value: Equatable>(_ root: Root, _ keyPath: ReferenceWritableKeyPath<Root, Value>, _ value: Value) {
  if root[keyPath: keyPath] != value { root[keyPath: keyPath] = value }
}

/// One paired machine as the engine tracks it.
@MainActor
final class MachineEntry {
  let environmentId: String
  var record: MachineRecord
  let connection: MachineConnection
  let shell = ShellSync()
  var status = MachineConnection.Status(state: .offline)
  var config: ServerConfig?
  /// A provider event can arrive before an older getConfig reply.
  var catalogGeneration = 0
  /// Mutation responses received ahead of the shell stream, keyed by project.
  var confirmedSettings: [String: ProjectWorkspaceSettings] = [:]
  var settings: ServerSettings?
  /// `settings` came over the current socket.
  var settingsAreLive = false
  /// Last known Team rules: `config`'s, then whatever the settings stream says.
  var teamRules: TeamRulesSummary?
  var snapshot: ShellSnapshot?
  /// The thread list saved on the phone, shown until the live one arrives.
  var cachedSnapshot: ShellSnapshot?
  /// The machine's `aideEnabled` saved on the phone, used until `settings` arrive.
  var cachedAideEnabled: Bool?
  /// The names and colors saved on the phone, used until `settings` arrive.
  var cachedNicknames: [String: MachineNicknameEntry]?
  /// When the phone last had this machine connected.
  var lastSeenAt: Date?
  var shellSavedAt: ContinuousClock.Instant?
  var isSynchronized = false
  /// When a shell subscription last finished catching up (a foreground resync
  /// included), so the phone knows its thread list is current since then.
  var caughtUpAt: Date?
  /// True once `connection.setActive(true)` has been kicked off for this entry.
  var connectionStarted = false
  /// The machine answered once, or failed; `isLoading` waits for this.
  var answered = false
  /// Until then the machine, not connected yet, reads "Connecting" while its
  /// first attempt runs. Cleared once it connects or an attempt fails.
  var settlingUntil: ContinuousClock.Instant?
  /// The attempt that started when the app opened, came back to the front or
  /// lost this machine has neither connected nor failed. In the background it
  /// stays set, with no deadline, until the next attempt.
  var awaitsVerdict = false
  /// The attempt whose outcome ends the wait has been seen to start.
  var verdictArmed = false
  var verdictDeadline: ContinuousClock.Instant?
  var socket: RpcSocket?
  var permissions: [String]?
  var tokenDaysLeft: Int?
  var tasks: [Task<Void, Never>] = []
  var configTask: Task<Void, Never>?
  var shellTask: Task<Void, Never>?
  var settingsTask: Task<Void, Never>?
  var deviceTask: Task<Void, Never>?
  /// The machine's open devices, from `subscribeDeviceState`.
  var devices: MachineDevices?
  /// The last code this machine asked for while it waits to let this phone in.
  /// A network blip keeps it, so the row and the code stay up (1406, 1408).
  var approvalCode: String?

  /// The machine stopped for lack of a sign-in and has not connected since.
  /// A later attempt that does not even reach it changes nothing about that.
  var lacksSignIn = false

  /// Remembers a missing sign-in until the machine connects or refuses for
  /// another reason. A user signing in clears it too (`updateConnect`).
  func noteSignIn(_ status: MachineConnection.Status) {
    switch (status.state, status.lastError) {
    case (.needsRepair, .connect(.signedOut)?): lacksSignIn = true
    case (.connected, _), (.needsRepair, _), (.unsupported, _), (_, .teamRules?), (_, .awaitingApproval?): lacksSignIn = false
    default: break
    }
  }

  /// Remembers or forgets the approval code from a new status.
  func noteApproval(_ status: MachineConnection.Status) {
    if status.state == .connected || status.state == .needsRepair || status.state == .unsupported {
      approvalCode = nil
      return
    }
    switch status.lastError {
    case let .awaitingApproval(code, _)?:
      approvalCode = code
    case nil, .unreachable?, .timedOut?, .closed?, .upgradeFailed?:
      break
    case let .http(status, _)? where status >= 500:
      break
    case let .connect(error)? where !error.isPermanent:
      // The relay or the tunnel failed on the way, as with a broken tunnel.
      break
    default:
      approvalCode = nil
    }
  }

  init(record: MachineRecord, connection: MachineConnection) {
    self.environmentId = record.environmentId
    self.record = record
    self.connection = connection
  }

  var label: String { record.label }
  var isOnline: Bool { record.enabled && status.state == .connected }
  /// Its connection stopped because the relay, or the account, had no sign-in to accept.
  var stoppedOnSignIn: Bool { status.lastError == .connect(.signedOut) }

  /// Not connected yet and its first attempt has neither failed nor run past
  /// the connecting grace.
  func isSettling(at now: ContinuousClock.Instant) -> Bool {
    guard let settlingUntil, record.enabled, status.state != .connected, approvalCode == nil, !Self.isFailure(status) else { return false }
    return now < settlingUntil
  }

  /// Whether this machine is reachable is not known yet: its attempt is still
  /// out, also past the connecting grace. A linked Persi keeps its seat until
  /// then (1989). A machine turned off or waiting for its code never holds.
  func isAwaiting(at now: ContinuousClock.Instant) -> Bool {
    // The last status is not asked: it may be from before the attempt.
    guard awaitsVerdict, record.enabled, status.state != .connected, approvalCode == nil else { return false }
    return verdictDeadline.map { now < $0 } ?? true
  }

  /// An attempt finished with an error, or the pairing needs the person.
  nonisolated static func isFailure(_ status: MachineConnection.Status) -> Bool {
    status.lastError != nil || status.state == .needsRepair || status.state == .unsupported
  }

  /// False when the pairing is known to lack `orchestration:operate`.
  var canOperate: Bool {
    guard let permissions, !permissions.isEmpty else { return true }
    return permissions.contains("orchestration:operate")
  }

  func project(_ id: String) -> ProjectShell? {
    snapshot?.projects.first { $0.id == id }
  }

  func thread(_ id: String) -> ThreadShell? {
    snapshot?.threads.first { $0.id == id }
  }

  /// Live project if available, falling back to the cached shell snapshot.
  /// Never used for deletion/gone verdicts.
  func effectiveProject(_ id: String) -> ProjectShell? {
    project(id) ?? cachedSnapshot?.projects.first { $0.id == id }
  }

  /// Live thread if available, falling back to the cached shell snapshot.
  /// Never used for deletion/gone verdicts.
  func effectiveThread(_ id: String) -> ThreadShell? {
    thread(id) ?? cachedSnapshot?.threads.first { $0.id == id }
  }

  func cancel() {
    for task in tasks { task.cancel() }
    tasks = []
    configTask?.cancel()
    shellTask?.cancel()
    settingsTask?.cancel()
    deviceTask?.cancel()
  }
}
