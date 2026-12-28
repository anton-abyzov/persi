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
    // A send ends at once and is not told to sign in.
    await #expect(throws: SyncError.machineOffline(label: machine.displayName)) {
      try await h.engine.send("Hello", to: .thread(ThreadRef(environmentId: env, threadId: "thr_1")))
    }

    // Now the account confirms the session is over.
    h.engine.connect?.rejectionRetryInterval = 0
    h.account.serverSessionAlive = false
    await h.engine.connectRefresh()
    #expect(await until { h.model.machine(env)?.needsSignIn == true })
    #expect(h.model.machine(env)?.signInUnconfirmed == false)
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
