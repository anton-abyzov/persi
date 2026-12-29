import Foundation
import Testing
import SWCTransport
@testable import SWCSync

/// "Sign in again" follows the account: it shows only when the app holds no
/// signed-in user, and a sign-in brings the machines back by itself.
@MainActor
@Suite struct SignInRecoveryTests {
  let env = "env-1"
  let support = PhoneRemovalEngineTests()
  let user = ConnectUser(id: "user_1", displayName: "Sam", email: "sam@example.com")

  /// This device reached Office Mac through Connect, then the app was started
  /// again with no session yet. `load()` runs until the test ends it.
  func relaunch(wasSignedIn: Bool = true) async throws -> PhoneRemovalEngineTests.Harness {
    let first = try await support.harness()
    try await support.waitForInitialRefresh(first)
    first.engine.setActive(false)
    let account = FakeAccount(signedIn: false)
    account.isRestoring = true
    first.defaults.set(wasSignedIn, forKey: ConnectRuntime.signedInKey)
    return try await support.harness(defaults: first.defaults, directory: first.directory, account: account)
  }

  func state(_ h: PhoneRemovalEngineTests.Harness) -> MachineConnection.Status? { h.engine.machines[env]?.status }

  // MARK: - A missing token

  @Test func aFailedTokenLookupIsRetriedAndNeverAsksForASignIn() async throws {
    let h = try await support.harness()
    defer { h.engine.setActive(false) }
    try await support.waitForInitialRefresh(h)
    await h.engine.connect?.authorizer.forget([env])
    await h.engine.connect?.relay.reset()
    h.account.tokenError = URLError(.timedOut)
    let asked = h.account.tokenRequests
    h.engine.reconnect(machineId: env)
    #expect(await until { h.account.tokenRequests > asked && state(h)?.retryAt != nil })
    #expect(state(h)?.state != .needsRepair)
    h.engine.publishNow()
    #expect(h.model.machine(env)?.needsSignIn == false)
    #expect(h.model.machine(env)?.signInUnconfirmed == false)
    h.account.tokenError = nil
    #expect(await until { h.model.machine(env)?.status == .connected })
    #expect(h.account.confirmCount == 0)
    #expect(h.account.signOutCount == 0)
  }

  @Test func aSessionRestoredLateReconnectsWithoutASignIn() async throws {
    let h = try await relaunch()
    defer { h.engine.setActive(false) }
    #expect(await until { h.account.tokenRequests > 0 && state(h)?.lastError != nil })
    #expect(state(h)?.state != .needsRepair)
    #expect(h.model.machine(env)?.needsSignIn == false)
    // Coming to the front meanwhile does not call the session over either.
    h.engine.setActive(true)
    #expect(h.defaults.bool(forKey: ConnectRuntime.signedInKey))
    h.account.currentUser = user
    h.account.isRestoring = false
    #expect(await until { h.model.machine(env)?.status == .connected })
    #expect(h.model.connect?.user == user)
    #expect(h.relay.requests(path: "/v1/client/removal-status").isEmpty)
  }

  /// The provider gave up waiting before it had an answer. That is not signed
  /// out, and the session it finds later is picked up without another nudge.
  @Test func aLoadThatGaveUpKeepsWaitingForTheSession() async throws {
    let h = try await relaunch()
    defer { h.engine.setActive(false) }
    let connect = try #require(h.engine.connect)
    connect.restorePollInterval = .milliseconds(2)
    connect.restorePollLimit = 100_000
    h.account.isRestored = false
    h.account.isRestoring = false
    #expect(await until { h.account.tokenRequests > 0 && state(h)?.lastError != nil })
    try await Task.sleep(for: .milliseconds(50))
    #expect(!connect.restore.isFinished)
    #expect(state(h)?.state != .needsRepair)
    h.engine.publishNow()
    #expect(h.model.machine(env)?.needsSignIn == false)
    #expect(h.defaults.bool(forKey: ConnectRuntime.signedInKey))
    #expect(h.relay.requests(path: "/v1/client/removal-status").isEmpty)
    h.account.currentUser = user
    h.account.isRestored = true
    #expect(await until { h.model.connect?.user == user && h.model.machine(env)?.status == .connected })
    #expect(connect.restore.isFinished)
  }

  @Test func aSessionThatNeverComesBackAsksForASignInAfterTheLimit() async throws {
    let h = try await relaunch()
    defer { h.engine.setActive(false) }
    h.engine.connect?.restorePollInterval = .milliseconds(2)
    h.account.isRestored = false
    h.account.isRestoring = false
    #expect(await until { h.engine.connect?.restore.isFinished == true })
    #expect(await until { h.model.machine(env)?.needsSignIn == true })
    #expect(h.model.connect?.isSignedIn == false)
  }

  /// The guard against waiting for ever: with no session once the restore
  /// ended, the person is signed out and is told so.
  @Test func noSessionAfterTheRestoreAsksForASignIn() async throws {
    let h = try await relaunch()
    defer { h.engine.setActive(false) }
    #expect(await until { h.account.tokenRequests > 0 })
    h.account.isRestoring = false
    #expect(await until { h.model.machine(env)?.needsSignIn == true })
    #expect(h.model.connect?.isSignedIn == false)
    #expect(h.model.machine(env)?.recoveryTitle == "Sign in again")
  }

  @Test func aDeviceThatWasSignedOutDoesNotWaitForTheRestore() async throws {
    let h = try await relaunch(wasSignedIn: false)
    defer { h.engine.setActive(false) }
    #expect(await until { h.model.machine(env)?.needsSignIn == true })
    #expect(h.account.isRestoring)
    h.account.isRestoring = false
  }

  // MARK: - Signing in

  /// Signed out, with the machine stopped for lack of a sign-in.
  func stopped() async throws -> PhoneRemovalEngineTests.Harness {
    let h = try await relaunch()
    h.account.isRestoring = false
    try #require(await until { h.model.machine(env)?.needsSignIn == true })
    return h
  }

  @Test func aSignInReconnectsAStoppedMachineOnceWhateverTheRelaySays() async throws {
    let h = try await stopped()
    defer { h.engine.setActive(false) }
    h.rules.isOnline = false
    // The refusal's handling is still queued when the person signs in.
    h.engine.statusChanged(env, MachineConnection.Status(state: .needsRepair, lastError: .connect(.signedOut)))
    try await h.engine.connectSignIn(with: .apple)
    #expect(await until { h.model.machine(env)?.status == .connected })
    #expect(h.model.connect?.isSignedIn == true)
    #expect(h.model.machine(env)?.needsSignIn == false)
    #expect(h.account.confirmCount == 0, "the old refusal is not read as a new one")
    #expect(h.relay.requests(path: "/v1/environments/env-1/connect").count == 1)
  }

  @Test func aRefreshThatFindsALiveSessionShowsTheUserAndReconnects() async throws {
    let h = try await stopped()
    defer { h.engine.setActive(false) }
    h.rules.isOnline = false
    // The refusal's handling is still queued when the session appears.
    h.engine.statusChanged(env, MachineConnection.Status(state: .needsRepair, lastError: .connect(.signedOut)))
    // The provider finished loading after the app had stopped waiting for it.
    h.account.currentUser = user
    await h.engine.connectRefresh()
    #expect(h.model.connect?.user == user)
    #expect(h.defaults.bool(forKey: ConnectRuntime.signedInKey))
    #expect(await until { h.model.machine(env)?.status == .connected })
    #expect(h.account.confirmCount == 0)
  }

  @Test func aSignInDoesNotWaitForAnOlderRefresh() async throws {
    let h = try await support.harness()
    defer { h.engine.setActive(false) }
    try await support.waitForInitialRefresh(h)
    h.rules.holdsListing = true
    let listed = h.relay.requests(path: "/v1/environments").count
    let old = Task { await h.engine.connectRefresh() }
    #expect(await until { h.relay.requests(path: "/v1/environments").count == listed + 1 })
    let signIn = Task { try await h.engine.connectSignIn(with: .apple) }
    #expect(await until { h.relay.requests(path: "/v1/environments").count == listed + 2 })
    h.rules.holdsListing = false
    try await signIn.value
    await old.value
    #expect(h.model.connect?.isSignedIn == true)
    #expect(h.model.connect?.isBusy == false)
    #expect(h.engine.connect?.refreshTask == nil)
  }

  @Test func aRefreshInFlightDoesNotUndoASignOut() async throws {
    let h = try await support.harness()
    defer { h.engine.setActive(false) }
    try await support.waitForInitialRefresh(h)
    h.rules.holdsListing = true
    let listed = h.relay.requests(path: "/v1/environments").count
    let refresh = Task { await h.engine.connectRefresh() }
    #expect(await until { h.relay.requests(path: "/v1/environments").count == listed + 1 })
    await h.engine.connectSignOut()
    h.rules.holdsListing = false
    await refresh.value
    #expect(h.model.connect?.isSignedIn == false)
    #expect(h.model.connect?.macs.isEmpty == true)
    #expect(h.model.machines.isEmpty)
    #expect(!h.defaults.bool(forKey: ConnectRuntime.signedInKey))
  }

  @Test func aRefreshStartedDuringASignOutBringsNothingBack() async throws {
    let h = try await support.harness()
    defer { h.engine.setActive(false) }
    try await support.waitForInitialRefresh(h)
    let connect = try #require(h.engine.connect)
    let generation = connect.signInGeneration
    h.account.holdsSignOut = true
    h.rules.holdsListing = true
    let listed = h.relay.requests(path: "/v1/environments").count
    let signOut = Task { await h.engine.connectSignOut() }
    #expect(await until { connect.signingOut })
    let refresh = Task { await h.engine.connectRefresh() }
    #expect(await until { h.relay.requests(path: "/v1/environments").count == listed + 1 })
    h.account.holdsSignOut = false
    await signOut.value
    h.rules.holdsListing = false
    await refresh.value
    #expect(h.model.connect?.isSignedIn == false)
    #expect(h.model.connect?.macs.isEmpty == true)
    #expect(h.engine.machines.isEmpty)
    #expect(await h.registry.all().isEmpty)

    // An adoption that was already running stops too.
    let office = ConnectEnvironment(environmentId: env, label: "Office Mac", endpoint: ConnectEndpoint(httpBaseUrl: PhoneRemovalEngineTests.tunnel, wsBaseUrl: "wss://env-1.tunnels.example.com"))
    await h.engine.adoptConnectEnvironments([office], generation: generation)
    #expect(h.engine.machines.isEmpty)
    #expect(await h.registry.all().isEmpty)
  }

  // MARK: - Still signed out

  @Test func anUnreachableComputerStillAsksForTheMissingSignIn() async throws {
    let h = try await stopped()
    defer { h.engine.setActive(false) }
    h.rules.machineIsDown = true
    h.engine.wake(machineId: env)
    #expect(await until { if case .unreachable? = state(h)?.lastError { true } else { false } })
    h.engine.publishNow()
    #expect(h.model.machine(env)?.needsSignIn == true)
    #expect(h.model.machine(env)?.recoveryTitle == "Sign in again")
    // Signed in, the computer is only out of reach.
    try await h.engine.connectSignIn(with: .apple)
    h.engine.publishNow()
    #expect(h.model.machine(env)?.needsSignIn == false)
    #expect(h.engine.machines[env]?.lacksSignIn == false)
  }

  @Test func anotherRefusalReplacesTheMissingSignIn() async throws {
    let h = try await stopped()
    defer { h.engine.setActive(false) }
    let entry = try #require(h.engine.machines[env])
    let signedOut = MachineConnection.Status(state: .needsRepair, lastError: .connect(.signedOut))
    let removed = ConnectError.relay(status: 401, code: "auth_invalid", reason: "device_removed")
    for (status, asks) in [
      (MachineConnection.Status(state: .offline, lastError: .unreachable("x")), true),
      (.init(state: .reconnecting, lastError: .timedOut), true),
      (.init(state: .offline), true),
      (.init(state: .connected), false),
      (.init(state: .needsRepair, lastError: .needsRepair), false),
      (.init(state: .needsRepair, lastError: .connect(removed)), false),
      (.init(state: .unsupported), false),
      (.init(state: .offline, lastError: .teamRules(message: "x")), false),
      (.init(state: .offline, lastError: .awaitingApproval(code: "ABC234", message: "x")), false),
    ] {
      entry.noteSignIn(signedOut)
      #expect(entry.lacksSignIn)
      entry.noteSignIn(status)
      #expect(entry.lacksSignIn == asks, "\(status.state) \(String(describing: status.lastError))")
    }
  }

  // MARK: - A refusal while signed in

  @Test func aRefusalWhileSignedInOffersReconnectUntilTheAccountSaysItEnded() async throws {
    let h = try await support.harness()
    defer { h.engine.setActive(false) }
    try await support.waitForInitialRefresh(h)
    h.rules.refusal = .sessionRejected
    await h.engine.connect?.authorizer.forget([env])
    await h.engine.connect?.relay.reset()
    h.engine.reconnect(machineId: env)
    // The refused machine is tried again once at once, then on a schedule.
    #expect(await until { h.engine.connect?.rejectionRetryTask != nil && h.model.machine(env)?.signInUnconfirmed == true })
    let machine = try #require(h.model.machine(env))
    #expect(!machine.needsSignIn)
    #expect(machine.status == .offline)
    #expect(machine.canRetryConnection)
    #expect(machine.recoveryTitle == "Persi couldn't check your sign-in")
    #expect(machine.recoveryMessage(on: .phone).hasPrefix("You are still signed in on this phone"))
    #expect(machine.recoveryMessage.contains("sign in again"))
    // Another command ends at once and is not told to sign in.
    await #expect(throws: SyncError.machineOffline(label: machine.displayName)) {
      try await h.engine.perform(.pin, on: ThreadRef(environmentId: env, threadId: "thr_1"))
    }

    // Now the account confirms the session is over.
    h.engine.connect?.rejectionRetryInterval = 0
    h.account.serverSessionAlive = false
    await h.engine.connectRefresh()
    #expect(await until { h.model.machine(env)?.needsSignIn == true })
    #expect(h.model.machine(env)?.signInUnconfirmed == false)
    #expect(h.model.connect?.isSignedIn == false)
  }

  /// Refused though signed in, with a send waiting; the next retry is the test's.
  func refusedSend() async throws -> (PhoneRemovalEngineTests.Harness, SendRecoveryTests.Outcome) {
    let h = try await support.harness()
    try await support.waitForInitialRefresh(h)
    h.rules.refusal = .sessionRejected
    await h.engine.connect?.authorizer.forget([env])
    await h.engine.connect?.relay.reset()
    h.engine.reconnect(machineId: env)
    try #require(await until { h.engine.connect?.rejectionRetryTask != nil && h.engine.machines[env]?.stoppedOnSignIn == true })
    let asked = h.account.tokenRequests
    let outcome = SendRecoveryTests.Outcome()
    let target = ChatTarget.thread(ThreadRef(environmentId: env, threadId: "thr_1"))
    Task {
      do { try await h.engine.send("Hello", to: target) } catch { outcome.error = error }
      outcome.isFinished = true
    }
    _ = await until(timeout: .milliseconds(250)) { outcome.isFinished }
    #expect(!outcome.isFinished)
    #expect(h.account.tokenRequests == asked, "the send leaves the retry to the account's schedule")
    h.engine.connect?.rejectionRetryInterval = 0
    return (h, outcome)
  }

  @Test func aSendWaitsOutARefusalWhileSignedIn() async throws {
    let (h, outcome) = try await refusedSend()
    defer { h.engine.setActive(false) }
    h.rules.refusal = .none
    await h.engine.connectRefresh()
    #expect(await until { outcome.isFinished })
    #expect(outcome.error == nil)
    #expect(await until { h.model.machine(env)?.status == .connected })
  }

  @Test func aWaitingSendEndsWhenTheSessionIsOver() async throws {
    let (h, outcome) = try await refusedSend()
    defer { h.engine.setActive(false) }
    h.account.serverSessionAlive = false
    await h.engine.connectRefresh()
    #expect(await until { outcome.isFinished })
    #expect(outcome.error as? TransportError == .connect(.signedOut))
    #expect(h.model.connect?.isSignedIn == false)
  }

  // MARK: - The locked voice login

  @Test(arguments: [
    (503, #"{"code":"internal_error","reason":"persistence_failed"}"#, true),
    (429, "", true),
    (403, #"{"code":"environment_connect_not_authorized","reason":"managed_endpoint_allocation_not_ready"}"#, true),
    (403, #"{"code":"environment_connect_not_authorized","reason":"environment_link_not_found"}"#, false),
    (401, #"{"code":"auth_invalid","reason":"not_authorized"}"#, false),
    (401, #"{"code":"auth_invalid","reason":"invalid_bearer"}"#, false),
  ]) func onlyARefusalDropsTheVoiceLogin(status: Int, body: String, keeps: Bool) async throws {
    let store = InMemoryVoiceCredentialStore()
    // Inside the renewal window, so preparing asks for a new one.
    try store.save(VoiceCredential(environmentId: env, token: "voice-token", expiresAt: Date().addingTimeInterval(3_600)))
    let connect = ConnectRuntime(
      account: FakeAccount(signedIn: true), credentials: InMemoryCredentialStore(), clientLabel: "iPhone",
      device: ConnectDevice(label: "iPhone", iosMajorVersion: 26, appVersion: "0.1.0", bundleId: "com.specwithcode.ios", apsEnvironment: nil),
      keys: TestKeyStore(), transport: FakeHTTP { _ in (status, body) }, voiceStore: store,
      phoneIdentityStore: FixedPhoneIdentity(value: nil), defaults: try #require(UserDefaults(suiteName: "swcvoice-\(UUID().uuidString)"))
    )
    let registry = MachineRegistry(fileURL: FileManager.default.temporaryDirectory.appendingPathComponent("swcvoice-\(UUID().uuidString).json"))
    let engine = LiveEngine(registry: registry, credentials: InMemoryCredentialStore(), options: LiveEngine.Options(monitorsNetwork: false), connect: connect)
    #expect(await engine.prepareLockedVoice(env) == false)
    #expect(engine.hasLockedVoice(env) == keeps)
  }
}
