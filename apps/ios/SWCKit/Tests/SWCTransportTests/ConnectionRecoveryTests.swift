import Foundation
import Synchronization
import Testing
@testable import SWCTransport

/// A date the test moves by hand.
private final class ManualDate: Sendable {
  private let date = Mutex(MachineConnectionTests.now)
  var now: Date { date.withLock { $0 } }
  func advance(_ seconds: TimeInterval) { date.withLock { $0 += seconds } }
}

/// Answers each credential request with the next outcome; the last one stays.
private final class ScriptedAuthorizer: ConnectAuthorizing {
  private let outcomes: Mutex<[ConnectError?]>
  private let count = Mutex(0)
  private let key = SoftwareDpopKey()
  init(_ outcomes: [ConnectError?]) { self.outcomes = Mutex(outcomes) }
  var calls: Int { count.withLock { $0 } }

  func credential(for environmentId: String, at route: MachineRoute, refresh: Bool) async throws -> (MachineCredential, any DpopKey) {
    count.withLock { $0 += 1 }
    if let error = outcomes.withLock({ $0.count > 1 ? $0.removeFirst() : $0.first ?? nil }) { throw error }
    return (MachineCredential(token: "connect-token", expiresAt: Date().addingTimeInterval(3600), permissions: ["orchestration:read"]), key)
  }
}

/// Holds the machine's first requests until the test lets them fail.
private final class Gate: Sendable {
  private let state = Mutex((held: true, failing: true))
  func fail() { state.withLock { $0.held = false } }
  func answer() { state.withLock { $0 = (false, false) } }
  func hold() { state.withLock { $0 = (true, true) } }
  func pass() async throws {
    while state.withLock({ $0.held }) { try await Task.sleep(for: .milliseconds(2)) }
    if state.withLock({ $0.failing }) { throw URLError(.cannotConnectToHost) }
  }
}

@Suite struct ConnectionRecoveryTests {
  private let support = MachineConnectionTests()
  /// A backoff that ends only when the connection is restarted.
  private static let endlessBackoff: @Sendable (Duration) async throws -> Void = { _ in try await Task.sleep(for: .seconds(3600)) }

  private func connectMachine(_ authorizer: ScriptedAuthorizer, delays: Recorder<Duration> = Recorder(), endless: Bool = false) throws -> (MachineConnection, FakeHTTP) {
    var record = support.record([])
    record.connectRoute = try #require(ConnectAuthorizer.route(for: ConnectEndpoint(
      httpBaseUrl: "https://env-1.tunnels.example.com", wsBaseUrl: "wss://env-1.tunnels.example.com")))
    let http = support.http(.init())
    var configuration = support.configuration(delays: delays)
    if endless { configuration.sleepBeforeRetry = Self.endlessBackoff }
    let connection = MachineConnection(record: record, credentials: InMemoryCredentialStore(),
      http: MachineHTTP(transport: http, now: { MachineConnectionTests.now }), connector: FakeConnector(),
      configuration: configuration, authorizer: authorizer)
    return (connection, http)
  }

  // MARK: - Signed out

  @Test func aNewAttemptDoesNotRepeatAnOldSignedOut() async throws {
    let (connection, _) = try connectMachine(ScriptedAuthorizer([.signedOut, nil]))
    let updates = await connection.statusUpdates()
    await connection.setActive(true)
    #expect(await support.wait(for: .needsRepair, on: connection))
    await connection.signInRestored()
    var refusals: [MachineConnection.State] = []
    for await status in updates {
      if status.lastError == .connect(.signedOut) { refusals.append(status.state) }
      if status.state == .connected { break }
    }
    #expect(refusals == [.needsRepair], "one refusal is reported once")
    await connection.setActive(false)
  }

  @Test func aRestoredSignInDialsAStoppedMachineOnceAndNoOther() async throws {
    let authorizer = ScriptedAuthorizer([.signedOut, nil])
    let (connection, _) = try connectMachine(authorizer)
    await connection.setActive(true)
    #expect(await support.wait(for: .needsRepair, on: connection))
    await connection.signInRestored()
    await connection.signInRestored()
    await connection.machineIsOnline()
    #expect(await support.wait(for: .connected, on: connection))
    let socket = await connection.socket
    await connection.signInRestored()
    #expect(await connection.socket === socket)
    #expect(authorizer.calls == 2)
    await connection.setActive(false)
  }

  @Test func aNetworkChangeRestartsASignedOutMachineButNoRefusal() async throws {
    let removed = ConnectError.relay(status: 401, code: "auth_invalid", reason: "device_removed")
    let signedOut = ScriptedAuthorizer([.signedOut, nil])
    let (first, _) = try connectMachine(signedOut)
    await first.setActive(true)
    #expect(await support.wait(for: .needsRepair, on: first))
    await first.networkChanged()
    #expect(await support.wait(for: .connected, on: first))
    await first.setActive(false)

    let refused = ScriptedAuthorizer([removed, nil])
    let (second, _) = try connectMachine(refused)
    await second.setActive(true)
    #expect(await support.wait(for: .needsRepair, on: second))
    await second.networkChanged()
    await second.signInRestored()
    #expect(await second.status.state == .needsRepair)
    #expect(await second.status.lastError == .connect(removed))
    #expect(refused.calls == 1)

    // A pairing with no usable token left.
    let pairing = MachineConnection(record: support.record(), credentials: InMemoryCredentialStore(), http: MachineHTTP(transport: support.http(.init())), connector: FakeConnector(), configuration: support.configuration())
    await pairing.setActive(true)
    #expect(await support.wait(for: .needsRepair, on: pairing))
    await pairing.networkChanged()
    #expect(await pairing.status.state == .needsRepair)
    #expect(await pairing.status.lastError == .needsRepair)
  }

  // MARK: - Relay answers

  @Test func aComputerStillBeingSetUpIsRetried() async throws {
    let notReady = ConnectError.relay(status: 403, code: "environment_connect_not_authorized", reason: "managed_endpoint_allocation_not_ready")
    let unlinked = ConnectError.relay(status: 403, code: "environment_connect_not_authorized", reason: "environment_link_not_found")
    #expect(!notReady.isPermanent)
    #expect(notReady.isTemporary)
    #expect(unlinked.isPermanent)
    #expect(ConnectError.relay(status: 403, code: "environment_connect_not_authorized", reason: nil).isPermanent)
    let authorizer = ScriptedAuthorizer([notReady, notReady, nil])
    let delays = Recorder<Duration>()
    let (connection, _) = try connectMachine(authorizer, delays: delays)
    await connection.setActive(true)
    #expect(await support.wait(for: .connected, on: connection))
    #expect(delays.values == [.milliseconds(500), .seconds(1)])
    await connection.setActive(false)
  }

  @Test func theUnreachableTextAsksForNoSharedNetwork() {
    let text = TransportError.unreachable("x").localizedDescription
    #expect(text.contains("could not be reached"))
    #expect(text.contains("Persi keeps trying"))
    #expect(!text.contains("network"))
    #expect(!text.contains("tailnet"))
  }

  // MARK: - Network changes

  private func gated(_ gate: Gate, delays: Recorder<Duration>, date: ManualDate = ManualDate(), endless: Bool = false) -> (MachineConnection, FakeHTTP) {
    let inner = support.http(.init())
    let http = FakeHTTP { request in
      try await gate.pass()
      let (data, response) = try await inner.send(request)
      return (response.statusCode, String(decoding: data, as: UTF8.self))
    }
    let configuration = MachineConnection.Configuration(probeStagger: .milliseconds(5), stableConnection: .zero, sleepBeforeRetry: { delay in
      delays.append(delay)
      if endless { try await Self.endlessBackoff(delay) } else { await Task.yield() }
    }, random: { 0.5 }, now: { date.now })
    return (MachineConnection(record: support.record(), credentials: support.credentials(), http: MachineHTTP(transport: http), connector: FakeConnector(), configuration: configuration), http)
  }

  @Test func aNetworkChangeDuringAnAttemptStartsTheNextOneAtOnce() async throws {
    let gate = Gate()
    let delays = Recorder<Duration>()
    let date = ManualDate()
    let (connection, http) = gated(gate, delays: delays, date: date, endless: true)
    await connection.setActive(true)
    #expect(await eventually { http.requests.count == 1 })
    await connection.networkChanged()
    #expect(http.requests.count == 1, "the attempt in flight goes on")
    gate.fail()
    // It fails; the next starts with no wait, and only its failure backs off.
    #expect(await eventually { delays.values == [.milliseconds(500)] })
    #expect(http.requests.count == 2)

    // The path changes again right away: the wait starts over, without a second free attempt.
    gate.hold()
    await connection.networkChanged()
    #expect(await eventually { http.requests.count == 3 })
    await connection.networkChanged()
    gate.fail()
    #expect(await eventually { delays.values == [.milliseconds(500), .milliseconds(500)] })
    #expect(http.requests.count == 3)

    // Later changes get theirs.
    date.advance(6)
    gate.hold()
    await connection.networkChanged()
    #expect(await eventually { http.requests.count == 4 })
    await connection.networkChanged()
    gate.fail()
    #expect(await eventually { delays.values.count == 3 })
    #expect(http.requests.count == 5)
    await connection.setActive(false)
  }

  @Test func theRelaySayingOnlineKeepsAnAttemptUnderWay() async throws {
    let gate = Gate()
    let (connection, http) = gated(gate, delays: Recorder())
    await connection.setActive(true)
    #expect(await eventually { http.requests.count == 1 })
    await connection.machineIsOnline()
    try await Task.sleep(for: .milliseconds(20))
    #expect(http.requests.count == 1)
    gate.answer()
    #expect(await support.wait(for: .connected, on: connection))
    #expect(http.requests(path: "/.well-known/studio/environment").count == 1)
    await connection.setActive(false)
  }

  @Test func theRelaySayingOnlineRestartsAStoppedMachine() async throws {
    let authorizer = ScriptedAuthorizer([.relay(status: 403, code: "environment_connect_not_authorized", reason: "environment_link_not_found"), nil])
    let (connection, _) = try connectMachine(authorizer)
    await connection.setActive(true)
    #expect(await support.wait(for: .needsRepair, on: connection))
    await connection.machineIsOnline()
    #expect(await support.wait(for: .connected, on: connection))
    await connection.setActive(false)
  }

  @Test func aNetworkChangeChecksALiveSocketAndKeepsAHealthyOne() async throws {
    let healthy = ScriptedConnection(responder: ScriptedConnection.pongs)
    var configuration = support.configuration()
    // The first tick comes too late to be mistaken for the probe.
    configuration.socket = .init(pingInterval: .seconds(60))
    let connector = FakeConnector([.connect(healthy)])
    let connection = MachineConnection(record: support.record(), credentials: support.credentials(), http: MachineHTTP(transport: support.http(.init())), connector: connector, configuration: configuration)
    await connection.setActive(true)
    #expect(await support.wait(for: .connected, on: connection))
    #expect(healthy.sentFrames(tag: "Ping").isEmpty)
    await connection.networkChanged()
    #expect(await eventually { healthy.sentFrames(tag: "Ping").count == 1 })
    #expect(!healthy.isClosed)
    #expect(connector.connections.count == 1)
    await connection.setActive(false)
  }

  /// Connected for the first time after three failures, on a network whose next change is noticed.
  @Test func aSocketLostToANetworkChangeIsReplacedAtOnce() async throws {
    let first = ScriptedConnection(responder: ScriptedConnection.pongs)
    let second = ScriptedConnection(responder: ScriptedConnection.pongs)
    let delays = Recorder<Duration>()
    var configuration = support.configuration(delays: delays)
    configuration.stableConnection = .seconds(60)
    let connector = FakeConnector([.fail(.timedOut), .fail(.timedOut), .fail(.timedOut), .connect(first), .connect(second)])
    let connection = MachineConnection(record: support.record(), credentials: support.credentials(), http: MachineHTTP(transport: support.http(.init())), connector: connector, configuration: configuration)
    await connection.setActive(true)
    #expect(await support.wait(for: .connected, on: connection))
    let earlier: [Duration] = [.milliseconds(500), .seconds(1), .seconds(2)]
    #expect(delays.values == earlier)
    await connection.networkChanged()
    first.close()
    #expect(await eventually { connector.connections.count == 2 })
    #expect(await support.wait(for: .connected, on: connection))
    #expect(delays.values == earlier, "no wait, and nothing left of the earlier failures")

    // Again in the same moment: no second free attempt, and the backoff starts over.
    await connection.networkChanged()
    second.close()
    #expect(await eventually { connector.connections.count == 3 })
    #expect(delays.values == earlier + [.milliseconds(500)])
    await connection.setActive(false)
  }

  @Test func aNetworkChangeAsAnAttemptSucceedsChecksTheNewSocket() async throws {
    let gate = Gate()
    let inner = support.http(.init())
    let http = FakeHTTP { request in
      try await gate.pass()
      let (data, response) = try await inner.send(request)
      return (response.statusCode, String(decoding: data, as: UTF8.self))
    }
    let first = ScriptedConnection(responder: ScriptedConnection.pongs)
    let delays = Recorder<Duration>()
    var configuration = support.configuration(delays: delays)
    configuration.stableConnection = .seconds(60)
    // The first tick comes too late to be mistaken for the probe.
    configuration.socket = .init(pingInterval: .seconds(60))
    let connector = FakeConnector([.connect(first)])
    let connection = MachineConnection(record: support.record(), credentials: support.credentials(), http: MachineHTTP(transport: http), connector: connector, configuration: configuration)
    await connection.setActive(true)
    #expect(await eventually { http.requests.count == 1 })
    await connection.networkChanged()
    gate.answer()
    #expect(await support.wait(for: .connected, on: connection))
    #expect(await eventually { first.sentFrames(tag: "Ping").count == 1 })
    #expect(!first.isClosed)
    // Its loss still counts as the change's doing.
    first.close()
    #expect(await eventually { connector.connections.count == 2 })
    #expect(delays.values.isEmpty)
    await connection.setActive(false)
  }

  @Test func aNetworkChangeReplacesASilentSocket() async throws {
    let silent = ScriptedConnection()
    var configuration = support.configuration()
    // One quick tick length, so the pong wait is short; the probe comes from the change.
    configuration.socket = .init(pingInterval: .milliseconds(80), maxMissedPongs: 1)
    let connector = FakeConnector([.connect(silent)])
    let connection = MachineConnection(record: support.record(), credentials: support.credentials(), http: MachineHTTP(transport: support.http(.init())), connector: connector, configuration: configuration)
    await connection.setActive(true)
    #expect(await support.wait(for: .connected, on: connection))
    await connection.networkChanged()
    #expect(await eventually { silent.isClosed && connector.connections.count == 2 })
    #expect(await support.wait(for: .connected, on: connection))
    await connection.setActive(false)
  }
}
