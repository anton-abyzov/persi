import Foundation
import Synchronization
import Testing
import SWCTransport
import SWCWatchCore
import SWCWire
@testable import SWCSync

/// A message sent as the connection drops: it waits for the reconnect, says
/// why when it cannot go, and is never reported as sent on its own.
@MainActor
@Suite struct SendRecoveryTests {
  let env = FakeMachine.environmentId

  /// The machine's side of HTTP, changeable mid-test.
  final class Network: Sendable {
    enum Mode: Sendable { case up, down, teamRules, approval, oldVersion }
    private let state = Mutex<(mode: Mode, failingUploads: Set<Int>, refusedUploads: Set<Int>, uploads: Int)>((.up, [], [], 0))
    var mode: Mode {
      get { state.withLock { $0.mode } }
      set { state.withLock { $0.mode = newValue } }
    }
    /// Which upload attempts, counted from 1, lose the connection.
    func failUploads(_ attempts: Set<Int>) { state.withLock { $0.failingUploads = attempts } }
    /// Which upload attempts get a 503 from the tunnel in front of the machine.
    func refuseUploads(_ attempts: Set<Int>) { state.withLock { $0.refusedUploads = attempts } }
    /// Runs while an upload is on its way.
    private let hook = Mutex<(@Sendable () -> Void)?>(nil)
    var duringUpload: (@Sendable () -> Void)? {
      get { hook.withLock { $0 } }
      set { hook.withLock { $0 = newValue } }
    }
    var uploadAttempts: Int { state.withLock { $0.uploads } }
    func nextUpload() -> (number: Int, fails: Bool, refused: Bool) {
      state.withLock {
        $0.uploads += 1
        return ($0.uploads, $0.failingUploads.contains($0.uploads), $0.refusedUploads.contains($0.uploads))
      }
    }
  }

  struct Harness {
    let engine: LiveEngine
    let model: AppModel
    let machine: FakeMachine
    let connector: FakeConnector
    let http: FakeHTTP
    let network: Network
    let clock: ManualClock
    let project: ChatTarget
    let thread: ChatTarget

    /// Attempts to reach the machine so far.
    var dials: Int { http.requests(path: "/.well-known/studio/environment").count }
    var sent: [JSONValue] { machine.payloads("projects.coordinatorSend") }
  }

  /// A connected Office Mac. Between attempts the connection waits for ever, so
  /// only a nudge or a restart dials again, and time passes only by hand.
  func harness(sendWaitLimit: Duration = .seconds(180), retryDelay: Duration = .milliseconds(5)) async throws -> Harness {
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent("swcsend-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    let registry = MachineRegistry(fileURL: directory.appendingPathComponent("machines.json"))
    try await registry.upsert(MachineRecord(environmentId: env, label: "Office Mac", routes: [try #require(MachineRoute(httpBase: "http://192.168.1.20:8319"))]))
    let credentials = InMemoryCredentialStore([CredentialKey(environmentId: env, issuer: "http://192.168.1.20:8319"): MachineCredential(token: "tok", expiresAt: Date().addingTimeInterval(30 * 86_400), permissions: ["orchestration:read", "orchestration:operate"])])
    let machine = FakeMachine(config: FakeMachine.config.replacingOccurrences(of: #""label":"M4""#, with: #""label":"Office Mac""#))
    let network = Network()
    let inner = machine.http()
    let ticket: @Sendable (Int) -> Void = { number in
      machine.answer("attachments.createUploadUrl", with: #"{"attachmentId":"pending-\#(number)","relativeUrl":"/api/attachments/upload/tok-\#(number).sig","expiresAt":1}"#)
    }
    ticket(1)
    let http = FakeHTTP { request in
      if request.url?.path.hasPrefix("/api/attachments/upload/") == true {
        let upload = network.nextUpload()
        ticket(upload.number + 1)
        network.duringUpload?()
        if upload.fails { throw URLError(.networkConnectionLost) }
        if upload.refused { return (503, "") }
      }
      switch network.mode {
      case .up: break
      case .down: throw URLError(.cannotConnectToHost)
      case .teamRules: return (403, #"{"teamRulesMessage":"Team rules turn off phones on this machine."}"#)
      case .approval: return (401, #"{"refusal":"device_not_approved","approvalCode":"ABC234","teamRulesMessage":"Type ABC234 on Office Mac."}"#)
      case .oldVersion: return (200, FakeMachine.descriptor().replacingOccurrences(of: #""orchestrationProtocolVersion":2"#, with: #""orchestrationProtocolVersion":1"#))
      }
      let (data, response) = try await inner.send(request)
      return (response.statusCode, String(decoding: data, as: UTF8.self))
    }
    let connector = FakeConnector(machine)
    let clock = ManualClock()
    let engine = LiveEngine(
      registry: registry, credentials: credentials, http: MachineHTTP(transport: http), connector: connector,
      options: LiveEngine.Options(
        publishInterval: .milliseconds(5),
        socketWait: .milliseconds(50),
        sendWaitLimit: sendWaitLimit,
        retryDelay: retryDelay,
        connection: MachineConnection.Configuration(probeStagger: .milliseconds(5), stableConnection: .zero, sleepBeforeRetry: { _ in try await Task.sleep(for: .seconds(3600)) }),
        monitorsNetwork: false,
        now: { clock.now }
      )
    )
    let model = AppModel(engine: engine)
    try #require(await until { model.machine(env)?.status == .connected && model.projects.count == 1 })
    let project = try #require(model.projects.first)
    return Harness(engine: engine, model: model, machine: machine, connector: connector, http: http, network: network, clock: clock,
                   project: .project(project.ref), thread: .thread(ThreadRef(environmentId: env, threadId: "thr_1")))
  }

  /// The socket closes and the reconnect fails as `mode` says.
  func drop(_ h: Harness, _ mode: Network.Mode) async throws {
    h.network.mode = mode
    h.connector.connections.values.last?.close()
    try #require(await until { h.engine.machines[env]?.status.lastError != nil })
  }

  /// One send and how it ended.
  final class Outcome {
    var error: (any Error)?
    var isFinished = false
  }

  func send(_ h: Harness, _ text: String = "Hello", images: [OutgoingMedia] = [], modelSelection: ModelSelection? = nil, to target: ChatTarget? = nil, losingAnswer: Bool = false) -> Outcome {
    if losingAnswer { h.machine.loseAnswer(to: call(for: target)) }
    let outcome = Outcome()
    let target = target ?? h.project
    Task {
      do { try await h.engine.send(text, images: images, modelSelection: modelSelection, to: target) } catch { outcome.error = error }
      outcome.isFinished = true
    }
    return outcome
  }

  /// A send that found the machine away: it dialed once and waits.
  func waitingSend(_ h: Harness, to target: ChatTarget? = nil) async -> Outcome {
    let dials = h.dials
    let outcome = send(h, to: target)
    #expect(await until { h.dials > dials })
    return outcome
  }

  /// Moves time on and waits until the send, still waiting, dialed again.
  func wait(_ h: Harness, _ duration: Duration) async -> Bool {
    guard await isBetweenAttempts(h) else { return false }
    let dials = h.dials
    h.clock.advance(duration)
    return await until { h.dials > dials }
  }

  /// The machine answers again, `duration` later.
  func comeBack(_ h: Harness, after duration: Duration) async -> Bool {
    // An attempt still in flight must not be the one that gets through.
    guard await isBetweenAttempts(h) else { return false }
    h.network.mode = .up
    return await wait(h, duration)
  }

  /// The last attempt is over, or the next nudge would find it in flight. Asked
  /// of the connection, since the engine hears of it a little later.
  private func isBetweenAttempts(_ h: Harness) async -> Bool {
    guard let connection = h.engine.machines[env]?.connection else { return false }
    return await untilAsync { await connection.status.retryAt != nil }
  }

  let offline = SyncError.machineOffline(label: "Office Mac")

  // MARK: - Waiting

  @Test func aSendOutlastsAReconnectLongerThanTenSeconds() async throws {
    let h = try await harness()
    defer { h.engine.setActive(false) }
    let session = h.model.session(for: h.project)
    h.engine.open(session)
    try await drop(h, .down)
    let outcome = await waitingSend(h)
    #expect(await wait(h, .seconds(12)))
    #expect(await wait(h, .seconds(12)))
    #expect(!outcome.isFinished)
    #expect(h.sent.isEmpty)
    #expect(await comeBack(h, after: .seconds(12)))
    #expect(await until { outcome.isFinished })
    #expect(outcome.error == nil)
    #expect(h.sent.count == 1)
    #expect(session.lastError == nil)
  }

  @Test func aThreadMessageWaitsTheSameWay() async throws {
    let h = try await harness()
    defer { h.engine.setActive(false) }
    try await drop(h, .down)
    let outcome = await waitingSend(h, to: h.thread)
    #expect(await wait(h, .seconds(20)))
    #expect(!outcome.isFinished)
    #expect(await comeBack(h, after: .seconds(20)))
    #expect(await until { outcome.isFinished })
    #expect(outcome.error == nil)
    #expect(h.machine.payloads("orchestration.dispatchCommand").filter { $0["type"]?.stringValue == "message.dispatch" }.count == 1)
  }

  @Test func aSendGivesUpAfterItsWaitAndSendsNothing() async throws {
    let h = try await harness()
    defer { h.engine.setActive(false) }
    try await drop(h, .down)
    let outcome = await waitingSend(h)
    #expect(await wait(h, .seconds(40)))
    #expect(!outcome.isFinished)
    h.clock.advance(.seconds(5))
    #expect(await until { outcome.isFinished })
    #expect(outcome.error as? SyncError == offline)
    #expect(h.sent.isEmpty)
  }

  @Test func otherCommandsKeepTheShortWait() async throws {
    let h = try await harness()
    defer { h.engine.setActive(false) }
    try await drop(h, .down)
    // The engine's clock stands still: only the short wait can end this.
    await #expect(throws: offline) { try await h.engine.perform(.pin, on: ThreadRef(environmentId: env, threadId: "thr_1")) }
  }

  @Test func timeInTheBackgroundDoesNotCount() async throws {
    let h = try await harness()
    defer { h.engine.setActive(false) }
    try await drop(h, .down)
    let outcome = await waitingSend(h)
    #expect(await wait(h, .seconds(40)))
    h.engine.setActive(false)
    h.clock.advance(.seconds(300))
    h.engine.setActive(true)
    // Back in front the wait starts over, so 40 more seconds are fine.
    #expect(await wait(h, .seconds(40)))
    #expect(!outcome.isFinished)
    #expect(await comeBack(h, after: .seconds(12)))
    #expect(await until { outcome.isFinished })
    #expect(outcome.error == nil)
    #expect(h.sent.count == 1)
  }

  @Test func aSendLeftInTheBackgroundTooLongIsNotSentLater() async throws {
    let h = try await harness()
    defer { h.engine.setActive(false) }
    try await drop(h, .down)
    let outcome = await waitingSend(h)
    h.engine.setActive(false)
    // Away for longer than a message may stay open: it ends there, unsent.
    h.clock.advance(.seconds(601))
    #expect(await until { outcome.isFinished })
    #expect(outcome.error as? SyncError == offline)
    h.network.mode = .up
    h.engine.setActive(true)
    #expect(await until { h.model.machine(env)?.status == .connected })
    #expect(h.sent.isEmpty)
  }

  @Test func comingAndGoingCannotKeepASendWaitingForEver() async throws {
    let h = try await harness(sendWaitLimit: .seconds(100))
    defer { h.engine.setActive(false) }
    try await drop(h, .down)
    let outcome = await waitingSend(h)
    // No stretch reaches 45 seconds; together they pass the limit.
    #expect(await wait(h, .seconds(40)))
    #expect(!outcome.isFinished)
    for _ in 0..<12 where !outcome.isFinished {
      h.engine.setActive(false)
      #expect(await until { h.engine.machines[env]?.status.lastError == nil })
      h.engine.setActive(true)
      h.clock.advance(.seconds(20))
      _ = await until(timeout: .milliseconds(250)) { outcome.isFinished }
      h.clock.advance(.seconds(20))
      _ = await until(timeout: .milliseconds(250)) { outcome.isFinished }
    }
    #expect(outcome.isFinished)
    #expect(outcome.error as? SyncError == offline)
    #expect(h.sent.isEmpty)
  }

  // MARK: - Refusals

  @Test func aRefusalEndsASendAtOnceWithItsReason() async throws {
    for (mode, expected) in [(Network.Mode.teamRules, "Team rules turn off phones on this machine."), (.approval, "Type ABC234 on Office Mac.")] {
      let h = try await harness()
      try await drop(h, mode)
      // The clock stands still, so no wait can end.
      let outcome = send(h)
      #expect(await until { outcome.isFinished })
      #expect(outcome.error?.localizedDescription == expected)
      #expect(h.sent.isEmpty)
      h.engine.setActive(false)
    }
  }

  @Test func anOldVersionOrAPausedMachineEndsASendAtOnce() async throws {
    let h = try await harness()
    defer { h.engine.setActive(false) }
    try await drop(h, .oldVersion)
    let old = send(h)
    #expect(await until { old.isFinished })
    #expect(old.error?.localizedDescription.hasPrefix("Update Persi on") == true)

    try await h.engine.setConnectionEnabled(false, machineId: env)
    let paused = send(h)
    #expect(await until { paused.isFinished })
    #expect(paused.error as? SyncError == .machineDisconnected(label: "Office Mac"))
    #expect(h.sent.isEmpty)
  }

  // MARK: - Photos

  @Test func aLostPhotoUploadIsRetriedAndTheMessageGoesOnce() async throws {
    let h = try await harness()
    defer { h.engine.setActive(false) }
    h.network.failUploads([2])
    let photo = try PhotoAttachmentTests().image()
    try await h.engine.send("Look", images: [photo, photo], to: h.project)
    #expect(h.network.uploadAttempts == 3)
    #expect(h.sent.count == 1)
    guard case let .array(attachments)? = h.sent.first?["attachments"] else {
      Issue.record("No attachments")
      return
    }
    // The first photo keeps its id; the second got a new ticket.
    #expect(attachments.map { $0["id"]?.stringValue } == ["pending-1", "pending-3"])
  }

  @Test func aPhotoUploadAnsweredByADownTunnelIsRetried() async throws {
    let h = try await harness()
    defer { h.engine.setActive(false) }
    h.network.refuseUploads([1])
    let photo = try PhotoAttachmentTests().image()
    try await h.engine.send("Look", images: [photo], to: h.project)
    #expect(h.network.uploadAttempts == 2)
    #expect(h.sent.count == 1)
  }

  @Test func aPhotoThatKeepsFailingSendsNothing() async throws {
    let h = try await harness()
    defer { h.engine.setActive(false) }
    h.network.failUploads(Set(1...50))
    let photo = try PhotoAttachmentTests().image()
    await #expect(throws: TransportError.self) { try await h.engine.send("Look", images: [photo], to: h.project) }
    #expect(h.network.uploadAttempts == 4, "the first and three retries")
    #expect(h.sent.isEmpty)
  }

  /// The age of a message counts what its uploads took, not only the waits.
  @Test(arguments: [true, false]) func aMessageGrownOldDuringAnUploadIsNotSent(uploadFails: Bool) async throws {
    let h = try await harness()
    defer { h.engine.setActive(false) }
    if uploadFails { h.network.failUploads([1]) }
    let clock = h.clock
    h.network.duringUpload = { clock.advance(.seconds(601)) }
    let photo = try PhotoAttachmentTests().image()
    await #expect(throws: SendFailure.tookTooLong) { try await h.engine.send("Look", images: [photo], to: h.project) }
    #expect(h.network.uploadAttempts == 1)
    #expect(h.sent.isEmpty)
  }

  @Test func aFailedUploadsErrorGoesOnceTheMachineIsBack() async throws {
    let h = try await harness()
    defer { h.engine.setActive(false) }
    let session = h.model.session(for: h.project)
    h.engine.open(session)
    h.network.failUploads(Set(1...50))
    let photo = try PhotoAttachmentTests().image()
    await #expect(throws: TransportError.self) { try await h.engine.send("Look", images: [photo], to: h.project) }
    #expect(session.lastError == TransportError.unreachable("").localizedDescription)
    h.engine.reconnect(machineId: env)
    #expect(await until { session.lastError == nil })
  }

  // MARK: - A lost answer

  /// The call that carries a message to `target`; a project's chat by default.
  func call(for target: ChatTarget?) -> String {
    if case .thread? = target { "orchestration.dispatchCommand" } else { "projects.coordinatorSend" }
  }

  /// The messages that reached `target`'s machine, oldest first.
  func messages(_ h: Harness, to target: ChatTarget? = nil) -> [JSONValue] {
    guard case .thread? = target else { return h.sent }
    return h.machine.payloads(call(for: target)).filter { $0["type"]?.stringValue == "message.dispatch" }
  }

  /// The message reached the machine, which has not answered yet.
  func unanswered(_ h: Harness, _ text: String = "Hello", images: [OutgoingMedia] = [], to target: ChatTarget? = nil) async throws -> Outcome {
    h.machine.loseAnswer(to: call(for: target))
    let count = messages(h, to: target).count
    let outcome = send(h, text, images: images, to: target)
    try #require(await until { messages(h, to: target).count == count + 1 })
    return outcome
  }

  /// The machine ends the last message it got with `exit`.
  func answerLast(_ h: Harness, _ exit: String, to target: ChatTarget? = nil) throws {
    let id = try #require(h.machine.requests(call(for: target)).last?["id"]?.intValue)
    try #require(h.connector.connections.values.last).push(#"{"_tag":"Exit","requestId":\#(id),"exit":\#(exit)}"#)
  }

  /// When the oldest unconfirmed message of the project's chat lost its answer.
  func lostAt(_ h: Harness) -> ContinuousClock.Instant? { h.engine.unconfirmedSends[h.project]?.first?.at }

  /// The message reached the machine; the connection went before the answer came.
  func loseAnswer(_ h: Harness, _ text: String = "Hello", images: [OutgoingMedia] = [], to target: ChatTarget? = nil) async throws -> Outcome {
    let outcome = try await unanswered(h, text, images: images, to: target)
    try await drop(h, .down)
    return outcome
  }

  /// Moves time on until the send gives up.
  func waitOut(_ h: Harness, _ outcome: Outcome) async {
    for _ in 0..<15 where !outcome.isFinished {
      h.clock.advance(.seconds(10))
      _ = await until(timeout: .milliseconds(250)) { outcome.isFinished }
    }
    #expect(outcome.isFinished)
  }

  @Test func aLostAnswerIsRetriedUnderTheSameIds() async throws {
    let h = try await harness()
    defer { h.engine.setActive(false) }
    let outcome = try await loseAnswer(h)
    h.network.mode = .up
    h.engine.reconnect(machineId: env)
    #expect(await until { outcome.isFinished })
    #expect(outcome.error == nil)
    #expect(h.sent.count == 2)
    #expect(Set(h.sent.map { $0["commandId"]?.stringValue }).count == 1)
  }

  @Test func aSendWithoutAnAnswerSaysItMayHaveArrived() async throws {
    let h = try await harness()
    defer { h.engine.setActive(false) }
    let session = h.model.session(for: h.project)
    h.engine.open(session)
    let outcome = try await loseAnswer(h)
    await waitOut(h, outcome)
    #expect(outcome.error as? SendFailure == .mayHaveBeenSent)
    let shown = SendFailure.mayHaveBeenSent.localizedDescription
    #expect(session.lastError == shown)
    // It is not about the connection, so it stays when that is back.
    h.network.mode = .up
    h.engine.reconnect(machineId: env)
    #expect(await until { h.model.machine(env)?.status == .connected })
    h.engine.publishNow()
    #expect(session.lastError == shown)

    // The same message again is the same command there; the one after is new.
    try await h.engine.send("Hello", to: h.project)
    try await h.engine.send("Hello", to: h.project)
    let ids = h.sent.map { $0["commandId"]?.stringValue }
    #expect(ids.count == 3)
    #expect(ids[0] == ids[1])
    #expect(ids[1] != ids[2])
  }

  @Test func anotherMessageAfterALostAnswerIsNew() async throws {
    let h = try await harness()
    defer { h.engine.setActive(false) }
    let outcome = try await loseAnswer(h)
    await waitOut(h, outcome)
    h.network.mode = .up
    h.engine.reconnect(machineId: env)
    #expect(await until { h.model.machine(env)?.status == .connected })
    try await h.engine.send("Something else", to: h.project)
    #expect(Set(h.sent.map { $0["commandId"]?.stringValue }).count == 2)
    // Only the first message's own answer ends its wait for a repeat.
    #expect(lostAt(h) != nil)
  }

  /// A message that may have been sent, with the machine back.
  func unconfirmed(_ h: Harness, _ text: String = "Hello", images: [OutgoingMedia] = [], to target: ChatTarget? = nil) async throws {
    let outcome = try await loseAnswer(h, text, images: images, to: target)
    await waitOut(h, outcome)
    #expect(outcome.error as? SendFailure == .mayHaveBeenSent)
    h.network.mode = .up
    h.engine.reconnect(machineId: env)
    try #require(await until { h.model.machine(env)?.status == .connected && h.engine.machines[env]?.isOnline == true })
  }

  /// The machine tells the photo messages of one command apart by their attachment ids.
  @Test func aRepeatedPhotoMessageKeepsItsUploads() async throws {
    let h = try await harness()
    defer { h.engine.setActive(false) }
    let photo = try PhotoAttachmentTests().image()
    try await unconfirmed(h, images: [photo, photo])
    try await h.engine.send("Hello", images: [photo, photo], to: h.project)
    #expect(h.network.uploadAttempts == 2)
    #expect(h.machine.payloads("attachments.createUploadUrl").count == 2)
    #expect(h.sent.count == 2)
    #expect(h.sent.first?["commandId"]?.stringValue != nil)
    #expect(h.sent.first?["commandId"] == h.sent.last?["commandId"])
    guard case let .array(attachments)? = h.sent.last?["attachments"] else {
      Issue.record("No attachments")
      return
    }
    #expect(attachments.map { $0["id"]?.stringValue } == ["pending-1", "pending-2"])
    #expect(h.sent.first?["attachments"] == h.sent.last?["attachments"])

    // That one was answered, so the next is a new message with its own uploads.
    try await h.engine.send("Hello", images: [photo, photo], to: h.project)
    #expect(h.network.uploadAttempts == 4)
    #expect(h.sent.last?["commandId"] != h.sent.first?["commandId"])
  }

  /// With photos the machine puts a fingerprint after the command id.
  @Test func aPhotoMessageAlreadyInTheChatIsNotRepeated() async throws {
    let h = try await harness()
    defer { h.engine.setActive(false) }
    h.engine.open(h.model.session(for: h.project))
    let thread = h.model.session(for: h.thread)
    h.engine.open(thread)
    let photo = try PhotoAttachmentTests().image()
    try await unconfirmed(h, images: [photo])
    #expect(await until { h.engine.controllers[h.thread]?.projection?.messages.isEmpty == false })
    let command = try #require(h.sent.first?["commandId"]?.stringValue)
    var projection = try #require(h.engine.controllers[h.thread]?.projection)
    var message = try #require(projection.messages.first { $0.role == .user })
    message.id = "coordinator-send:proj_1:\(command):0f3a"
    projection.messages.append(message)
    let controller = try #require(h.engine.controllers[h.project])
    controller.projection = projection
    try await h.engine.send("Hello", images: [photo], to: h.project)
    #expect(h.sent.count == 2)
    #expect(h.sent.last?["commandId"]?.stringValue != command)
    #expect(h.network.uploadAttempts == 2)
  }

  /// The machine reports the project paused or running again.
  func setPaused(_ h: Harness, _ paused: Bool) async throws {
    let entry = try #require(h.engine.machines[env])
    let project = FixtureJSON.project.replacingOccurrences(of: #""paused": false"#, with: #""paused": \#(paused)"#)
    // A socket counts as online before it asks for the list, so the first word may come too early.
    for _ in 0..<20 where entry.project("proj_1")?.isPaused != paused {
      let shellId = try #require(h.machine.requests("orchestration.subscribeShell").last?["id"]?.intValue)
      let sequence = try #require(entry.snapshot?.snapshotSequence) + 1
      let update = FakeMachine.chunk(shellId, #"{"kind":"project.updated","sequence":\#(sequence),"project":\#(project)}"#)
      for socket in h.connector.connections.values { socket.push(update) }
      _ = await until(timeout: .milliseconds(250)) { entry.project("proj_1")?.isPaused == paused }
    }
    try #require(entry.project("proj_1")?.isPaused == paused)
  }

  @Test func aRepeatBlockedByAPausedProjectKeepsItsIds() async throws {
    let h = try await harness()
    defer { h.engine.setActive(false) }
    try await unconfirmed(h)
    let lost = try #require(lostAt(h))
    try await setPaused(h, true)
    h.clock.advance(.seconds(5))
    let reason = SyncError.sendBlocked("This project is paused. Resume it to send messages.")
    await #expect(throws: reason) { try await h.engine.send("Hello", to: h.project) }
    // Another message that never left changes nothing either.
    await #expect(throws: reason) { try await h.engine.send("Something else", to: h.project) }
    #expect(lostAt(h) == lost)
    #expect(h.sent.count == 1)

    try await setPaused(h, false)
    try await h.engine.send("Hello", to: h.project)
    #expect(h.sent.count == 2)
    #expect(Set(h.sent.map { $0["commandId"]?.stringValue }).count == 1)
    #expect(h.engine.unconfirmedSends.isEmpty)
  }

  @Test func theMachinesOwnAnswerAfterALostOneStays() async throws {
    let h = try await harness()
    defer { h.engine.setActive(false) }
    let outcome = try await loseAnswer(h)
    h.machine.fail("projects.coordinatorSend", with: #"{"_tag":"ProjectError","message":"The project is busy."}"#)
    h.network.mode = .up
    h.engine.reconnect(machineId: env)
    #expect(await until { outcome.isFinished })
    #expect((outcome.error as? SyncError)?.serverError != nil)
    #expect(h.sent.count == 2)
  }

  // MARK: - Refusals that say nothing about the message before

  func workspaceError(_ code: String) -> String {
    #"{"_tag":"ProjectWorkspaceError","projectId":"proj_1","code":"\#(code)"}"#
  }

  func commandIds(_ h: Harness, to target: ChatTarget? = nil) -> [String?] {
    messages(h, to: target).map { $0["commandId"]?.stringValue }
  }

  /// The project was paused or lost its model elsewhere, and this device has
  /// not heard. The machine refuses before it looks the command up.
  @Test(arguments: [
    "paused", "archived", "transferred", "not_found", "invalid_coordinator", "model_required", "provider_unavailable",
    "coordinator_tools_required", "unsupported_provider", "update_in_progress", "operation_failed",
  ]) func aRepeatRefusedBeforeTheLookupKeepsItsIds(code: String) async throws {
    let h = try await harness()
    defer { h.engine.setActive(false) }
    try await unconfirmed(h)
    let lost = try #require(lostAt(h))
    h.clock.advance(.seconds(5))
    h.machine.fail("projects.coordinatorSend", with: workspaceError(code))
    let refused = send(h)
    #expect(await until { refused.isFinished })
    #expect((refused.error as? SyncError)?.serverError?.kind == .projectWorkspace(code: code))
    #expect(lostAt(h) == lost)

    try await h.engine.send("Hello", to: h.project)
    #expect(h.sent.count == 3)
    #expect(Set(commandIds(h)).count == 1)
    #expect(h.engine.unconfirmedSends.isEmpty)
  }

  @Test(arguments: ["attachment_unavailable", "conflict"]) func aRefusalAfterTheLookupSettlesTheMessage(code: String) async throws {
    let h = try await harness()
    defer { h.engine.setActive(false) }
    try await unconfirmed(h)
    h.machine.fail("projects.coordinatorSend", with: workspaceError(code))
    let refused = send(h)
    #expect(await until { refused.isFinished })
    #expect(h.engine.unconfirmedSends.isEmpty)
    try await h.engine.send("Hello", to: h.project)
    let ids = commandIds(h)
    #expect(ids.count == 3)
    #expect(ids[0] == ids[1])
    #expect(ids[1] != ids[2])
  }

  /// The send's own retry is refused, so nobody has sent it again yet.
  @Test func aRetryRefusedBeforeTheLookupKeepsItsIds() async throws {
    let h = try await harness()
    defer { h.engine.setActive(false) }
    let outcome = try await loseAnswer(h)
    h.machine.fail("projects.coordinatorSend", with: workspaceError("paused"))
    h.network.mode = .up
    h.engine.reconnect(machineId: env)
    #expect(await until { outcome.isFinished })
    #expect(outcome.error?.localizedDescription == "This project is paused. Resume it to send messages.")
    #expect(h.sent.count == 2)
    try await h.engine.send("Hello", to: h.project)
    #expect(h.sent.count == 3)
    #expect(Set(commandIds(h)).count == 1)
  }

  /// A thread's refusals share one error; the machine names the reason in its cause.
  @Test(arguments: [
    (#"{"name":"OrchestratorDispatchError","message":"m","cause":{"name":"ProjectWorkspaceError","message":"This project is paused."}}"#, true),
    (#"{"name":"OrchestratorDispatchError","message":"m","cause":{"name":"ServiceUpdateInProgressError","message":"m"}}"#, true),
    (#"{"name":"AttachmentClaimError","message":"m"}"#, true),
    (#"{"name":"OrchestratorDispatchError","message":"m","cause":"The thread is archived."}"#, false),
    (#"{"name":"OrchestratorCommandPreviouslyRejectedError","message":"m"}"#, false),
    (#"{"name":"OrchestratorTeamRulesRefusedError","message":"m"}"#, false),
  ]) func aThreadRefusalKeepsTheIdsOnlyBeforeTheLookup(cause: String, keeps: Bool) async throws {
    let h = try await harness()
    defer { h.engine.setActive(false) }
    let call = "orchestration.dispatchCommand"
    let messages = { h.machine.payloads(call).filter { $0["type"]?.stringValue == "message.dispatch" } }
    h.machine.loseAnswer(to: call)
    let lost = send(h, to: h.thread)
    try #require(await until { messages().count == 1 })
    try await drop(h, .down)
    await waitOut(h, lost)
    #expect(lost.error as? SendFailure == .mayHaveBeenSent)
    try await reconnect(h)

    h.machine.fail(call, with: #"{"_tag":"OrchestrationV2DispatchCommandError","commandId":"c1","commandType":"message.dispatch","message":"Refused.","cause":\#(cause)}"#)
    let refused = send(h, to: h.thread)
    #expect(await until { refused.isFinished })
    #expect(refused.error?.localizedDescription == "Refused.")
    try await h.engine.send("Hello", to: h.thread)
    #expect(messages().count == 3)
    for key in ["commandId", "messageId"] {
      #expect(Set(messages().map { $0[key]?.stringValue }).count == (keeps ? 1 : 2))
    }
  }

  // MARK: - Another message in between

  func reconnect(_ h: Harness) async throws {
    h.network.mode = .up
    h.engine.reconnect(machineId: env)
    try #require(await until { h.model.machine(env)?.status == .connected && h.engine.machines[env]?.isOnline == true })
  }

  @Test func anotherMessageThatNeverLeftKeepsTheEarlierIds() async throws {
    let h = try await harness()
    defer { h.engine.setActive(false) }
    let first = try await loseAnswer(h)
    await waitOut(h, first)
    let lost = try #require(lostAt(h))
    let other = send(h, "Something else")
    await waitOut(h, other)
    #expect(other.error as? SyncError == offline)
    #expect(lostAt(h) == lost)

    try await reconnect(h)
    try await h.engine.send("Hello", to: h.project)
    #expect(h.sent.map { $0["prompt"]?.stringValue } == ["Hello", "Hello"])
    #expect(Set(commandIds(h)).count == 1)
    #expect(h.engine.unconfirmedSends.isEmpty)
  }

  @Test func anotherMessageTheMachineRefusedKeepsTheEarlierIds() async throws {
    let h = try await harness()
    defer { h.engine.setActive(false) }
    try await unconfirmed(h)
    h.machine.fail("projects.coordinatorSend", with: workspaceError("paused"))
    let other = send(h, "Something else")
    #expect(await until { other.isFinished })
    #expect((other.error as? SyncError)?.serverError != nil)
    try await h.engine.send("Hello", to: h.project)
    let ids = commandIds(h)
    #expect(ids.count == 3)
    #expect(ids[0] == ids[2])
    #expect(ids[0] != ids[1])
  }

  /// A sheet that closes cancels its send, which the machine may already have.
  @Test func aCancelledSendKeepsItsIds() async throws {
    let h = try await harness()
    defer { h.engine.setActive(false) }
    h.machine.loseAnswer(to: "projects.coordinatorSend")
    let sending = Task { try await h.engine.send("Hello", to: h.project) }
    try #require(await until { h.sent.count == 1 })
    sending.cancel()
    await #expect(throws: SendFailure.mayHaveBeenSent) { try await sending.value }
    try await h.engine.send("Hello", to: h.project)
    #expect(h.sent.count == 2)
    #expect(Set(commandIds(h)).count == 1)
  }

  // MARK: - Several unconfirmed messages

  /// B is still on its way, and later fails, while A is sent again.
  @Test func aRepeatDuringAnotherSendKeepsItsIds() async throws {
    let h = try await harness(retryDelay: .milliseconds(300))
    defer { h.engine.setActive(false) }
    try await unconfirmed(h)
    h.network.failUploads(Set(1...50))
    let other = send(h, "Look", images: [try PhotoAttachmentTests().image()])
    #expect(await until { h.network.uploadAttempts >= 1 })
    try await h.engine.send("Hello", to: h.project)
    #expect(!other.isFinished)
    #expect(await until { other.isFinished })
    #expect(other.error is TransportError)

    // The repeat was accepted, so the same words now are a new message.
    try await h.engine.send("Hello", to: h.project)
    let ids = commandIds(h)
    #expect(ids.count == 3)
    #expect(ids[0] == ids[1])
    #expect(ids[1] != ids[2])
    #expect(h.engine.unconfirmedSends.isEmpty)
  }

  /// Whether `outcome` is still open after a moment.
  func staysOpen(_ outcome: Outcome) async -> Bool {
    await !until(timeout: .milliseconds(100)) { outcome.isFinished }
  }

  let accepted = #"{"_tag":"Success","value":{"threadId":"thr_coord","created":false}}"#

  @Test func aSecondTapDuringARepeatWaitsAndIsAcceptedWithIt() async throws {
    let h = try await harness()
    defer { h.engine.setActive(false) }
    try await unconfirmed(h)
    let again = try await unanswered(h)
    let second = send(h)
    let third = send(h)
    #expect(await staysOpen(second))
    #expect(await staysOpen(third))
    #expect(!again.isFinished)

    try answerLast(h, accepted)
    #expect(await until { again.isFinished && second.isFinished && third.isFinished })
    #expect(again.error == nil)
    #expect(second.error == nil)
    #expect(third.error == nil)
    #expect(h.sent.count == 2)
    #expect(h.engine.unconfirmedSends.isEmpty)
    try await h.engine.send("Hello", to: h.project)
    let ids = commandIds(h)
    #expect(ids.count == 3)
    #expect(ids[0] == ids[1])
    #expect(ids[1] != ids[2])
  }

  /// `operation_failed` leaves the message open; `conflict` settles it.
  @Test(arguments: [("operation_failed", true), ("conflict", false)]) func aSecondTapFailsWithTheRepeatItWaitedFor(code: String, keeps: Bool) async throws {
    let h = try await harness()
    defer { h.engine.setActive(false) }
    try await unconfirmed(h)
    let again = try await unanswered(h)
    let second = send(h)
    #expect(await staysOpen(second))
    try answerLast(h, #"{"_tag":"Failure","cause":[{"_tag":"Fail","error":\#(workspaceError(code))}]}"#)
    #expect(await until { again.isFinished && second.isFinished })
    #expect((again.error as? SyncError)?.serverError?.kind == .projectWorkspace(code: code))
    #expect(second.error as? SyncError == again.error as? SyncError)
    #expect(h.sent.count == 2)

    try await h.engine.send("Hello", to: h.project)
    #expect(h.sent.count == 3)
    #expect(Set(commandIds(h)).count == (keeps ? 1 : 2))
    #expect(h.engine.unconfirmedSends.isEmpty)
  }

  @Test func aCancelledSecondTapLeavesTheRepeatAlone() async throws {
    let h = try await harness()
    defer { h.engine.setActive(false) }
    try await unconfirmed(h)
    let again = try await unanswered(h)
    let other = send(h)
    #expect(await staysOpen(other))
    let second = Task { try await h.engine.send("Hello", to: h.project) }
    try await Task.sleep(for: .milliseconds(50))
    second.cancel()
    await #expect(throws: SendFailure.mayHaveBeenSent) { try await second.value }
    // One cancelled before it began to wait must not hang either.
    let early = Task { try await h.engine.send("Hello", to: h.project) }
    early.cancel()
    await #expect(throws: SendFailure.mayHaveBeenSent) { try await early.value }
    #expect(!again.isFinished)
    #expect(!other.isFinished)

    try answerLast(h, accepted)
    #expect(await until { again.isFinished && other.isFinished })
    #expect(again.error == nil)
    #expect(other.error == nil)
    #expect(h.engine.unconfirmedWaits.isEmpty)
    #expect(h.sent.count == 2)
  }

  /// The first send lost its answer and waits for the reconnect; nobody was told anything yet.
  @Test(arguments: [false, true]) func aSecondTapWaitsForAFirstSendStillRetrying(isThread: Bool) async throws {
    let h = try await harness()
    defer { h.engine.setActive(false) }
    let target = isThread ? h.thread : h.project
    let first = try await loseAnswer(h, to: target)
    #expect(await until { h.engine.unconfirmedSends[target] != nil })
    let second = send(h, to: target)
    #expect(await staysOpen(second))
    try await reconnect(h)
    #expect(await until { first.isFinished && second.isFinished })
    #expect(first.error == nil)
    #expect(second.error == nil)
    #expect(messages(h, to: target).count == 2)
    #expect(Set(commandIds(h, to: target)).count == 1)
    #expect(h.engine.unconfirmedSends.isEmpty)
  }

  @Test func aSecondTapFailsWithAFirstSendThatGivesUp() async throws {
    let h = try await harness()
    defer { h.engine.setActive(false) }
    let first = try await loseAnswer(h)
    #expect(await until { lostAt(h) != nil })
    let second = send(h)
    #expect(await staysOpen(second))
    await waitOut(h, first)
    #expect(await until { second.isFinished })
    #expect(first.error as? SendFailure == .mayHaveBeenSent)
    #expect(second.error as? SendFailure == .mayHaveBeenSent)
    try await reconnect(h)
    try await h.engine.send("Hello", to: h.project)
    #expect(h.sent.count == 2)
    #expect(Set(commandIds(h)).count == 1)
    #expect(h.engine.unconfirmedSends.isEmpty)
  }

  /// The composer forgets the model by itself when the app leaves the front or a queued run starts.
  @Test func aRepeatWithAnotherModelKeepsItsIds() async throws {
    let h = try await harness()
    defer { h.engine.setActive(false) }
    let model = ModelSelection(instanceId: "codex", model: "gpt-5")
    let outcome = send(h, modelSelection: model, to: h.thread, losingAnswer: true)
    try #require(await until { messages(h, to: h.thread).count == 1 })
    try await drop(h, .down)
    await waitOut(h, outcome)
    try await reconnect(h)
    try await h.engine.send("Hello", images: [], modelSelection: nil, to: h.thread)
    let sent = messages(h, to: h.thread)
    #expect(sent.count == 2)
    for key in ["commandId", "messageId"] { #expect(Set(sent.map { $0[key]?.stringValue }).count == 1, "\(key)") }
    #expect(sent.first?["modelSelection"]?["model"]?.stringValue == "gpt-5")
    // The choice of now, not the one it was first sent with.
    #expect(sent.last?["modelSelection"]?["model"]?.stringValue == nil)
    #expect(h.engine.unconfirmedSends.isEmpty)
  }

  /// The repeat reached the machine at 9:30 and lost its answer; that is the
  /// news about when, whatever its own retry was told after it.
  @Test(arguments: ["paused", "update_in_progress", "operation_failed"]) func aRepeatThatLostItsAnswerStartsTheTimeOver(code: String) async throws {
    let h = try await harness()
    defer { h.engine.setActive(false) }
    try await unconfirmed(h)
    let lost = try #require(lostAt(h))
    h.clock.advance(lost + .seconds(570) - h.clock.now)
    let again = try await loseAnswer(h)
    h.machine.fail("projects.coordinatorSend", with: workspaceError(code))
    try await reconnect(h)
    #expect(await until { again.isFinished })
    #expect((again.error as? SyncError)?.serverError?.kind == .projectWorkspace(code: code))
    h.clock.advance(lost + .seconds(605) - h.clock.now)
    try await h.engine.send("Hello", to: h.project)
    #expect(h.sent.count == 4)
    #expect(Set(commandIds(h)).count == 1)
  }

  /// A send can stay open far past the limit while the app is in the
  /// background; the time counts from when the person is told.
  @Test func aMessageToldLateKeepsItsIdsFromThen() async throws {
    let h = try await harness()
    defer { h.engine.setActive(false) }
    let outcome = try await loseAnswer(h)
    #expect(await until { h.engine.unconfirmedSends[h.project] != nil })
    h.engine.setActive(false)
    h.clock.advance(.seconds(900))
    #expect(await until { outcome.isFinished })
    #expect(outcome.error != nil)
    h.engine.setActive(true)
    try await reconnect(h)
    try await h.engine.send("Hello", to: h.project)
    #expect(h.sent.count == 2)
    #expect(Set(commandIds(h)).count == 1)
  }

  /// The chat already shows a message whose send is still retrying: the same
  /// words are then a new message, not a tap that waits for the first.
  @Test func theSameWordsAreNewOnceTheChatShowsAMessageStillRetrying() async throws {
    let h = try await harness()
    defer { h.engine.setActive(false) }
    h.engine.open(h.model.session(for: h.project))
    h.engine.open(h.model.session(for: h.thread))
    #expect(await until { h.engine.controllers[h.thread]?.projection?.messages.contains { $0.role == .user } == true })
    let first = try await unanswered(h)
    let command = try #require(h.sent.first?["commandId"]?.stringValue)
    var projection = try #require(h.engine.controllers[h.thread]?.projection)
    var message = try #require(projection.messages.first { $0.role == .user })
    message.id = "coordinator-send:proj_1:\(command)"
    projection.messages.append(message)
    try #require(h.engine.controllers[h.project]).projection = projection
    try await drop(h, .down)
    #expect(await until { h.engine.unconfirmedSends[h.project]?.isEmpty == false })
    let second = send(h)
    try await reconnect(h)
    #expect(await until { first.isFinished && second.isFinished })
    #expect(first.error == nil)
    #expect(second.error == nil)
    #expect(Set(commandIds(h)).count == 2)
  }

  // MARK: - Why a repeat cannot reach the machine

  @Test func aRepeatThatCannotReachTheMachineSaysWhy() async throws {
    let h = try await harness()
    defer { h.engine.setActive(false) }
    try await unconfirmed(h)
    let lost = try #require(lostAt(h))
    h.clock.advance(.seconds(5))
    func expect(_ outcome: Outcome, _ reason: String) async {
      #expect(await until { outcome.isFinished })
      #expect(outcome.error?.localizedDescription == reason)
      #expect(lostAt(h) == lost)
    }
    try await drop(h, .teamRules)
    await expect(send(h), "Team rules turn off phones on this machine.")
    try await reconnect(h)
    try await drop(h, .approval)
    await expect(send(h), "Type ABC234 on Office Mac.")

    try await h.engine.setConnectionEnabled(false, machineId: env)
    await expect(send(h), SyncError.machineDisconnected(label: "Office Mac").localizedDescription)
    h.network.mode = .down
    try await h.engine.setConnectionEnabled(true, machineId: env)
    let waiting = await waitingSend(h)
    let entry = h.engine.machines.removeValue(forKey: env)
    await expect(waiting, SyncError.unknownMachine.localizedDescription)
    h.engine.machines[env] = entry

    try await reconnect(h)
    try await h.engine.send("Hello", to: h.project)
    #expect(h.sent.count == 2)
    #expect(Set(commandIds(h)).count == 1)
  }

  /// Nobody has said yet that this one may be there, and that matters more.
  @Test func aLostAnswerFollowedByARefusalStillSaysItMayHaveArrived() async throws {
    let h = try await harness()
    defer { h.engine.setActive(false) }
    let first = try await unanswered(h)
    try await drop(h, .teamRules)
    #expect(await until { first.isFinished })
    #expect(first.error as? SendFailure == .mayHaveBeenSent)
    #expect(lostAt(h) != nil)
  }

  @Test func anotherMessageThatLosesItsOwnAnswerKeepsTheEarlierIds() async throws {
    let h = try await harness()
    defer { h.engine.setActive(false) }
    try await unconfirmed(h)
    try await unconfirmed(h, "Something else")
    try await h.engine.send("Hello", to: h.project)
    let ids = commandIds(h)
    #expect(ids.count == 3)
    #expect(ids[0] == ids[2])
    #expect(ids[0] != ids[1])
  }

  @Test func twoUnconfirmedMessagesEachKeepTheirIds() async throws {
    let h = try await harness()
    defer { h.engine.setActive(false) }
    try await unconfirmed(h, to: h.thread)
    try await unconfirmed(h, "Something else", to: h.thread)
    try await h.engine.send("Something else", to: h.thread)
    try await h.engine.send("Hello", to: h.thread)
    let sent = messages(h, to: h.thread)
    #expect(sent.count == 4)
    for key in ["commandId", "messageId"] {
      let ids = sent.map { $0[key]?.stringValue }
      #expect(ids[0] == ids[3])
      #expect(ids[1] == ids[2])
      #expect(ids[0] != ids[1])
    }
    #expect(h.engine.unconfirmedSends.isEmpty)
  }

  /// The other message's own retry gets the machine's last word on that message only.
  @Test(arguments: [
    (false, #"{"_tag":"ProjectWorkspaceError","projectId":"proj_1","code":"attachment_unavailable"}"#),
    (true, #"{"_tag":"OrchestrationV2DispatchCommandError","message":"m","cause":{"name":"OrchestratorDispatchError","message":"m","cause":"The thread is archived."}}"#),
    (true, #"{"_tag":"OrchestrationV2DispatchCommandError","message":"m","cause":{"name":"OrchestratorCommandPreviouslyRejectedError","message":"m"}}"#),
    (true, #"{"_tag":"OrchestrationV2DispatchCommandError","message":"m","cause":{"name":"OrchestratorTeamRulesRefusedError","message":"m"}}"#),
  ]) func anotherMessageSettledByARefusalKeepsTheEarlierIds(isThread: Bool, refusal: String) async throws {
    let h = try await harness()
    defer { h.engine.setActive(false) }
    let target = isThread ? h.thread : h.project
    try await unconfirmed(h, to: target)
    let other = try await loseAnswer(h, "Something else", to: target)
    h.machine.fail(call(for: target), with: refusal)
    try await reconnect(h)
    #expect(await until { other.isFinished })
    #expect((other.error as? SyncError)?.serverError != nil)
    try await h.engine.send("Hello", to: target)
    try await h.engine.send("Something else", to: target)
    let ids = commandIds(h, to: target)
    #expect(ids.count == 5)
    #expect(ids[1] == ids[2])
    #expect(ids[0] == ids[3])
    #expect(!ids[0..<4].contains(ids[4]))
    #expect(h.engine.unconfirmedSends.isEmpty)
  }

  /// The machine can store the message and fail after that, with the connection up all along.
  @Test(arguments: [
    (false, #"[{"_tag":"Fail","error":{"_tag":"ProjectWorkspaceError","projectId":"proj_1","code":"operation_failed"}}]"#),
    (false, #"[{"_tag":"Die","defect":"Unexpected."}]"#),
    (false, #"[{"_tag":"Interrupt"}]"#),
    (true, #"[{"_tag":"Die","defect":"Unexpected."}]"#),
    (true, #"[{"_tag":"Fail","error":{"_tag":"OrchestrationV2DispatchCommandError","message":"m","cause":{"name":"OrchestratorDispatchError","message":"m","cause":{"name":"SqlError","message":"m"}}}}]"#),
  ]) func aFirstSendWithAnUnclearAnswerKeepsItsIds(isThread: Bool, cause: String) async throws {
    let h = try await harness()
    defer { h.engine.setActive(false) }
    let target = isThread ? h.thread : h.project
    let first = try await unanswered(h, to: target)
    try answerLast(h, #"{"_tag":"Failure","cause":\#(cause)}"#, to: target)
    #expect(await until { first.isFinished })
    #expect((first.error as? SyncError)?.serverError != nil, "the machine's own words are shown")
    try await h.engine.send("Hello", to: target)
    try await h.engine.send("Hello", to: target)
    let ids = commandIds(h, to: target)
    #expect(ids.count == 3)
    #expect(ids[0] == ids[1])
    #expect(ids[1] != ids[2])
  }

  /// Refused before it could run: nothing is unconfirmed, and nothing says "may have been sent" later.
  @Test func aFirstSendRefusedBeforeItRanIsNotKept() async throws {
    let h = try await harness()
    defer { h.engine.setActive(false) }
    for (target, refusal) in [
      (h.project, workspaceError("paused")),
      (h.thread, #"{"_tag":"OrchestrationV2DispatchCommandError","message":"m","cause":{"name":"AttachmentClaimError","message":"m","cause":{"name":"PlatformError","message":"m"}}}"#),
    ] {
      h.machine.fail(call(for: target), with: refusal)
      let refused = send(h, to: target)
      #expect(await until { refused.isFinished })
      #expect(refused.error is SyncError)
      #expect(h.engine.unconfirmedSends.isEmpty)
    }
  }

  /// The call succeeded, so the message is there whatever the answer looks like.
  @Test func anAcceptedMessageWithAnUnreadableAnswerCountsAsSent() async throws {
    let h = try await harness()
    defer { h.engine.setActive(false) }
    let session = h.model.session(for: h.project)
    h.engine.open(session)
    h.machine.answer("projects.coordinatorSend", with: "{}")
    let first = send(h)
    #expect(await until { first.isFinished })
    #expect(first.error == nil)
    #expect(session.lastError == nil)
    #expect(h.engine.unconfirmedSends.isEmpty)

    // The same for a repeat, which it settles.
    try await unconfirmed(h, "Something else")
    let again = send(h, "Something else")
    #expect(await until { again.isFinished })
    #expect(again.error == nil)
    #expect(h.engine.unconfirmedSends.isEmpty)
    let last = send(h, "Something else")
    #expect(await until { last.isFinished })
    let ids = commandIds(h)
    #expect(ids.count == 4)
    #expect(ids[1] == ids[2])
    #expect(Set(ids).count == 3)
  }

  @Test func aSendCancelledBeforeItWentOutIsNotUnconfirmed() async throws {
    let h = try await harness()
    defer { h.engine.setActive(false) }
    let early = Task { try await h.engine.send("Hello", to: h.project) }
    early.cancel()
    await #expect(throws: CancellationError.self) { try await early.value }
    #expect(h.sent.isEmpty)
    #expect(h.engine.unconfirmedSends.isEmpty)

    // A repeat stopped there is as unconfirmed as it was.
    try await unconfirmed(h)
    let lost = try #require(lostAt(h))
    h.clock.advance(.seconds(5))
    let again = Task { try await h.engine.send("Hello", to: h.project) }
    again.cancel()
    await #expect(throws: SendFailure.mayHaveBeenSent) { try await again.value }
    #expect(h.sent.count == 1)
    #expect(lostAt(h) == lost)
    try await h.engine.send("Hello", to: h.project)
    #expect(Set(commandIds(h)).count == 1)
  }

  /// Only a repeat that went out itself, and lost its answer too, starts the time over.
  @Test func aRepeatThatNeverLeftKeepsItsTime() async throws {
    let h = try await harness()
    defer { h.engine.setActive(false) }
    try await unconfirmed(h)
    let lost = try #require(lostAt(h))
    try await drop(h, .down)
    let offline = send(h)
    await waitOut(h, offline)
    #expect(offline.error as? SendFailure == .mayHaveBeenSent)
    #expect(h.sent.count == 1)
    #expect(lostAt(h) == lost)

    try await reconnect(h)
    try await unconfirmed(h)
    #expect(h.sent.count == 2)
    #expect(try #require(lostAt(h)) > lost)
    try await h.engine.send("Hello", to: h.project)
    #expect(Set(commandIds(h)).count == 1)
  }

  /// An answer that leaves open whether the message ran.
  func unclear(_ h: Harness, _ text: String) async {
    h.machine.fail("projects.coordinatorSend", with: workspaceError("operation_failed"))
    let outcome = send(h, text)
    #expect(await until { outcome.isFinished })
    #expect(outcome.error != nil)
  }

  @Test func onlyTheOldMessageExpires() async throws {
    let h = try await harness()
    defer { h.engine.setActive(false) }
    await unclear(h, "Hello")
    h.clock.advance(.seconds(400))
    await unclear(h, "Something else")
    h.clock.advance(.seconds(201))
    try await h.engine.send("Hello", to: h.project)
    try await h.engine.send("Something else", to: h.project)
    let ids = commandIds(h)
    #expect(ids.count == 4)
    #expect(ids[0] != ids[2])
    #expect(ids[1] == ids[3])
    #expect(h.engine.unconfirmedSends.isEmpty)
  }

  @Test func aChatKeepsItsLastEightUnconfirmedMessages() async throws {
    let h = try await harness()
    defer { h.engine.setActive(false) }
    for number in 0..<9 { await unclear(h, "Message \(number)") }
    for number in 0..<9 { try await h.engine.send("Message \(number)", to: h.project) }
    let ids = commandIds(h)
    #expect(ids.count == 18)
    #expect(ids[0] != ids[9], "the oldest made room")
    for number in 1..<9 { #expect(ids[number] == ids[number + 9]) }
  }

  @Test func aNinthMessageIsKeptWhileTheEightAreOnTheirWay() async throws {
    let h = try await harness()
    defer { h.engine.setActive(false) }
    for number in 0..<8 { await unclear(h, "Message \(number)") }
    var repeats: [Outcome] = []
    for number in 0..<8 { repeats.append(try await unanswered(h, "Message \(number)")) }
    let requests = h.machine.requests("projects.coordinatorSend").suffix(8).compactMap { $0["id"]?.intValue }
    await unclear(h, "Message 8")
    #expect(h.engine.unconfirmedSends[h.project]?.count == 9)
    try await h.engine.send("Message 8", to: h.project)
    let ids = commandIds(h)
    #expect(ids.count == 18)
    #expect(ids[16] == ids[17])

    let socket = try #require(h.connector.connections.values.last)
    for id in requests { socket.push(#"{"_tag":"Exit","requestId":\#(id),"exit":\#(accepted)}"#) }
    #expect(await until { repeats.allSatisfy(\.isFinished) })
    #expect(repeats.allSatisfy { $0.error == nil })
    #expect(h.engine.unconfirmedSends.isEmpty)
  }

  @Test func theSameWordsAfterAnAcceptedMessageAreANewOne() async throws {
    let h = try await harness()
    defer { h.engine.setActive(false) }
    try await unconfirmed(h, "Something else")
    for _ in 0..<2 { try await h.engine.send("Hello", to: h.project) }
    #expect(Set(commandIds(h)).count == 3)
  }

  // MARK: - The watch and words said aloud

  /// The iPhone is up for the watch only briefly, so the answer cannot wait
  /// for a reconnect. The engine's clock stands still: only the short wait ends these.
  @Test func wordsFromTheWatchKeepTheShortWait() async throws {
    let h = try await harness()
    defer { h.engine.setActive(false) }
    try await drop(h, .down)
    let outcome = Outcome()
    Task {
      do { try await h.engine.send("Hello", utterance: UUID().uuidString, to: h.project) } catch { outcome.error = error }
      outcome.isFinished = true
    }
    #expect(await until { outcome.isFinished })
    #expect(outcome.error as? SyncError == offline)

    guard case let .project(ref) = h.project else { return }
    let target = WatchTarget(kind: .project, environmentId: ref.environmentId, itemId: ref.projectId)
    for spoken in [nil, SpokenSend.watch("Hello")] {
      var reply: WatchReply?
      Task { reply = await WatchBridge(model: h.model).say("Hello", to: target, spoken: spoken, id: nil) }
      #expect(await until { reply != nil })
      #expect(reply?.ok == false)
      #expect(reply?.message == offline.localizedDescription)
    }
    #expect(h.sent.isEmpty)
    // Ends whatever still waits.
    h.clock.advance(.seconds(601))
  }

  // MARK: - The error after it

  @Test func anOfflineErrorGoesWithTheOutageAndAServerErrorStays() async throws {
    let h = try await harness()
    defer { h.engine.setActive(false) }
    let session = h.model.session(for: h.project)
    h.engine.open(session)
    try await drop(h, .down)
    let outcome = await waitingSend(h)
    #expect(await wait(h, .seconds(40)))
    h.clock.advance(.seconds(5))
    #expect(await until { outcome.isFinished })
    #expect(session.lastError == offline.localizedDescription)
    h.network.mode = .up
    h.engine.reconnect(machineId: env)
    #expect(await until { h.model.machine(env)?.status == .connected })
    #expect(session.lastError == nil)

    h.machine.fail("projects.coordinatorSend", with: #"{"_tag":"ProjectError","message":"The project is busy."}"#)
    let refused = send(h)
    #expect(await until { refused.isFinished })
    let shown = try #require(session.lastError)
    #expect(refused.error is SyncError)
    let sockets = h.connector.connections.values.count
    h.engine.reconnect(machineId: env)
    #expect(await until { h.connector.connections.values.count > sockets && h.engine.machines[env]?.isOnline == true })
    h.engine.publishNow()
    #expect(session.lastError == shown)
  }

  /// A command that is not a send shows the same sentence in the chat.
  @Test func anOfflineErrorFromAnotherActionClearsToo() async throws {
    let h = try await harness()
    defer { h.engine.setActive(false) }
    let session = h.model.session(for: h.thread)
    try await drop(h, .down)
    do {
      try await h.engine.perform(.pin, on: ThreadRef(environmentId: env, threadId: "thr_1"))
    } catch {
      session.lastError = error.localizedDescription
    }
    #expect(session.lastError != nil)
    h.network.mode = .up
    h.engine.reconnect(machineId: env)
    #expect(await until { session.lastError == nil })
  }

  /// Another chat's failure on the same machine adds its own text; this chat's
  /// connection error still goes when the machine is back.
  @Test func aSecondConnectionErrorKeepsTheFirstClearable() async throws {
    let h = try await harness()
    defer { h.engine.setActive(false) }
    let session = h.model.session(for: h.project)
    session.offlineErrors.insert("The photo could not be uploaded.")
    session.lastError = "The photo could not be uploaded."
    session.offlineErrors.insert(offline.localizedDescription)
    session.clearOfflineError()
    #expect(session.lastError == nil)
    session.lastError = "The project is busy."
    session.clearOfflineError()
    #expect(session.lastError == "The project is busy.")
  }
}
