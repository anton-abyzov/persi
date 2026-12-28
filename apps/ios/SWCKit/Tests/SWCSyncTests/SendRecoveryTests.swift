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
  func harness(sendWaitLimit: Duration = .seconds(180)) async throws -> Harness {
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
        retryDelay: .milliseconds(5),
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

  func send(_ h: Harness, images: [OutgoingImage] = [], to target: ChatTarget? = nil) -> Outcome {
    let outcome = Outcome()
    let target = target ?? h.project
    Task {
      do { try await h.engine.send("Hello", images: images, to: target) } catch { outcome.error = error }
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

  /// The message reached the machine; the connection went before the answer came.
  func loseAnswer(_ h: Harness, images: [OutgoingImage] = [], to target: ChatTarget? = nil) async throws -> Outcome {
    h.machine.loseAnswer(to: "projects.coordinatorSend")
    let sent = h.sent.count
    let outcome = send(h, images: images, to: target)
    try #require(await until { h.sent.count == sent + 1 })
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
    #expect(h.engine.unconfirmedSends.isEmpty)
  }

  /// A message that may have been sent, with the machine back.
  func unconfirmed(_ h: Harness, images: [OutgoingImage] = []) async throws {
    let outcome = try await loseAnswer(h, images: images)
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
    let shellId = try #require(h.machine.requests("orchestration.subscribeShell").last?["id"]?.intValue)
    let socket = try #require(h.connector.connections.values.last)
    let sequence = try #require(entry.snapshot?.snapshotSequence) + 1
    let project = FixtureJSON.project.replacingOccurrences(of: #""paused": false"#, with: #""paused": \#(paused)"#)
    socket.push(FakeMachine.chunk(shellId, #"{"kind":"project.updated","sequence":\#(sequence),"project":\#(project)}"#))
    try #require(await until { entry.project("proj_1")?.isPaused == paused })
  }

  @Test func aRepeatBlockedByAPausedProjectKeepsItsIds() async throws {
    let h = try await harness()
    defer { h.engine.setActive(false) }
    try await unconfirmed(h)
    let lostAt = try #require(h.engine.unconfirmedSends[h.project]?.at)
    try await setPaused(h, true)
    h.clock.advance(.seconds(5))
    let reason = SyncError.sendBlocked("This project is paused. Resume it to send messages.")
    await #expect(throws: reason) { try await h.engine.send("Hello", to: h.project) }
    // Another message that never left changes nothing either.
    await #expect(throws: reason) { try await h.engine.send("Something else", to: h.project) }
    #expect(h.engine.unconfirmedSends[h.project]?.at == lostAt)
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
}
