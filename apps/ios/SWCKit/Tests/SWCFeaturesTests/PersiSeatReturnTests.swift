import Foundation
import Testing
@testable import SWCFeatures
@testable import SWCSync
import SWCTransport
import SWCWire

/// A linked Persi goes back to the machine chosen on this phone (1989). The
/// case that was reported: a machine is chosen, it sleeps, another machine
/// answers, and the open chat never returned while the app kept running.
/// Six seats in environment order; Bravo runs the routines and Zulu, last in
/// that order, is the one that never sleeps.
@MainActor
@Suite("Persi seat return")
struct PersiSeatReturnTests {
  static let link = "persi-link"
  let alpha = ProjectRef(environmentId: "env-a", projectId: "persi")
  let bravo = ProjectRef(environmentId: "env-b", projectId: "persi")
  let charlie = ProjectRef(environmentId: "env-c", projectId: "persi")
  let delta = ProjectRef(environmentId: "env-d", projectId: "persi")
  let echo = ProjectRef(environmentId: "env-e", projectId: "persi")
  let zulu = ProjectRef(environmentId: "env-z", projectId: "persi")

  var all: [ProjectRef] { [alpha, bravo, charlie, delta, echo, zulu] }
  func label(_ ref: ProjectRef) -> String {
    [alpha: "Alpha", bravo: "Bravo", charlie: "Charlie", delta: "Delta", echo: "Echo", zulu: "Zulu"][ref] ?? ref.environmentId
  }

  static let projectJSON = #"""
  {"id":"persi","title":"Assistant","workspaceRoot":"/assistant","defaultModelSelection":null,
   "workspaceSettings":{"kind":"personal","environment":{"additionalFolders":[],"repositories":[]},"revision":3,"goal":"","instructions":"",
   "coordinatorModelSelection":null,"coordinatorThreadId":"project-coordinator:persi","paused":false,"archived":false,"autoResume":false},
   "scripts":[],"createdAt":"2026-10-01T00:00:00.000Z","updatedAt":"2026-10-01T00:00:00.000Z"}
  """#

  func seat(_ ref: ProjectRef, seats: [ProjectRef]) throws -> ProjectShell {
    var project = try WireCoding.decoder.decode(ProjectShell.self, from: Data(Self.projectJSON.utf8))
    project.workspaceSettings?.logicalProject = LogicalProject(id: Self.link, title: "Persi", coordinatorId: "c", members: seats.map {
      LogicalProjectMember(environmentId: $0.environmentId, projectId: $0.projectId, coordinatorThreadId: "project-coordinator:\($0.projectId)")
    })
    project.workspaceSettings?.coordinatorBinding = CoordinatorBinding(epoch: 1, state: .active, routineOwner: ref == bravo ? true : nil)
    return project
  }

  /// The phone's machines, their seats and what the phone remembers.
  @MainActor final class Fleet {
    let model: AppModel
    let router: AppRouter
    var choice = AideLink.Choice()
    init() {
      let engine = FixtureEngine(scenario: .onePercy)
      engine.latency = .zero
      engine.streamDelay = .zero
      model = AppModel(engine: engine)
      router = AppRouter(model: model)
    }
  }

  /// One publish, as `LiveEngine` does it, then the settle that follows a
  /// change of Persi's rows. `awaiting` seats are not connected and their
  /// attempt has not ended.
  @discardableResult
  func publish(_ fleet: Fleet, seats: [ProjectRef], offline: Set<ProjectRef> = [], awaiting: Set<ProjectRef> = []) throws -> ProjectSummary {
    let machines = try seats.map { ref in
      ShellSummaries.Machine(environmentId: ref.environmentId, label: label(ref), online: !offline.contains(ref) && !awaiting.contains(ref),
                             awaiting: awaiting.contains(ref), snapshot: ShellSnapshot(threads: [], projects: [try seat(ref, seats: seats)]))
    }
    let output = ShellSummaries.build(machines, aideChoice: fleet.choice)
    fleet.choice.last.merge(output.aideTalk) { _, talk in talk }
    fleet.model.aideSeatPicks = fleet.choice.picks
    fleet.model.aide = output.aide
    fleet.model.aideSeats = output.aideSeats
    fleet.model.projects = output.projects
    fleet.model.isLoading = false
    fleet.router.settleAideSeat(in: fleet.model)
    return try #require(output.aide)
  }

  /// Alpha is chosen from its row and its chat is open.
  func chosen(_ seats: [ProjectRef]) throws -> Fleet {
    let fleet = Fleet()
    try publish(fleet, seats: seats)
    fleet.choice.picks[Self.link] = alpha
    try publish(fleet, seats: seats)
    fleet.router.openExact(.aide(alpha))
    #expect(fleet.router.root == .aide(alpha))
    return fleet
  }

  /// 1707 AC-03: the ElevenLabs key goes to the machine Settings names, also
  /// while live talk was moved to another of Persi's machines.
  @Test func theReplyVoiceKeyGoesToPersisOwnMachineNotTheOnePickedForLiveTalk() throws {
    let file = FileManager.default.temporaryDirectory.appendingPathComponent("machines-\(UUID().uuidString).json")
    let live = AppModel(engine: LiveEngine(registry: MachineRegistry(fileURL: file), credentials: InMemoryCredentialStore()))
    let own = try publish(Fleet(), seats: [alpha, bravo])
    live.aide = own
    let picked = try #require([alpha, bravo].first { $0 != own.ref })
    let before = VoiceTalk.shared.voiceMachineId
    defer { VoiceTalk.shared.voiceMachineId = before }
    VoiceTalk.shared.voiceMachineId = picked.environmentId
    let talk = try #require(VoiceTalk.machineRoute(live) as? MachineVoiceRpc)
    #expect(talk.environmentId == picked.environmentId)
    let reply = try #require(VoiceTalk.replyRoute(live) as? MachineVoiceRpc)
    #expect(reply.environmentId == own.ref.environmentId)
  }

  @Test func theChosenMachineSleepsAndWakes() throws {
    try sleepAndWake(seats: [alpha, bravo, zulu], asleep: [alpha], fallback: bravo)
  }

  /// Every laptop sleeps at once and only the last seat in order is awake.
  @Test func everyOtherMachineSleepsToo() throws {
    try sleepAndWake(seats: all, asleep: [alpha, bravo, charlie, delta, echo], fallback: zulu)
  }

  func sleepAndWake(seats: [ProjectRef], asleep: Set<ProjectRef>, fallback: ProjectRef) throws {
    let fleet = try chosen(seats)
    let router = fleet.router, model = fleet.model

    // Alpha sleeps: another machine answers, the chat says so and the choice is kept.
    var row = try publish(fleet, seats: seats, offline: asleep)
    #expect(row.ref == fallback)
    #expect(router.root == .aide(fallback))
    #expect(fleet.choice.picks[Self.link] == alpha)
    #expect(router.aideStandInLine(for: .aide(fallback), in: model) == "Alpha is offline, Persi is answering from \(label(fallback))")

    // Alpha wakes in the same run, the others still asleep: the open chat returns.
    row = try publish(fleet, seats: seats, offline: asleep.subtracting([alpha]))
    #expect(row.ref == alpha)
    #expect(router.root == .aide(alpha))
    #expect(router.landing(in: model) == .aide(alpha))
    #expect(router.aideStandInLine(for: .aide(alpha), in: model) == nil)
    #expect(router.toast?.text == "Persi is back on Alpha")

    // Everything awake: nothing else moves.
    try publish(fleet, seats: seats)
    #expect(router.root == .aide(alpha))
    // A relaunch whose saved chat is the stand-in still opens on the choice.
    #expect(AppRouter.onTalkSeat(.aide(fallback), in: model) == .aide(alpha))
  }

  @Test func aDraftOnTheStandInHoldsTheReturn() throws {
    let seats = [alpha, bravo, zulu]
    let fleet = try chosen(seats)
    let router = fleet.router, model = fleet.model
    try publish(fleet, seats: seats, offline: [alpha])
    router.drafts[.aide(bravo)] = "Remind me to"

    try publish(fleet, seats: seats)
    #expect(router.root == .aide(bravo))
    #expect(router.aideReturnIsHeld(in: model))
    // Sent or cleared: the chat goes back with no machine changing.
    router.drafts[.aide(bravo)] = nil
    #expect(!router.aideReturnIsHeld(in: model))
    router.settleAideSeat(in: model)
    #expect(router.root == .aide(alpha))
  }

  /// Send empties the composer at once, before the message is through and
  /// before its reply starts: the chat must not leave in between.
  @Test func aMessageOnItsWayOutHoldsTheReturn() async throws {
    let seats = [alpha, bravo, zulu]
    let fleet = try chosen(seats)
    let router = fleet.router, model = fleet.model
    try publish(fleet, seats: seats, offline: [alpha])
    router.drafts[.aide(bravo)] = "Remind me to call"
    try publish(fleet, seats: seats)

    // As `ChatView.send` does it.
    router.beginSend(.aide(bravo))
    router.drafts[.aide(bravo)] = ""
    #expect(router.aideReturnIsHeld(in: model))
    router.settleAideSeat(in: model)
    #expect(router.root == .aide(bravo))

    // Through: it still holds for a moment, so the reply can start.
    router.sendSettle = .milliseconds(20)
    router.endSend(.aide(bravo))
    #expect(router.aideReturnIsHeld(in: model))
    let session = model.session(for: .aide(bravo))
    session.isRunning = true
    // The send's own hold ends; the running reply holds on.
    for _ in 0..<1000 where router.sendsInFlight[.aide(bravo)] != nil { try await Task.sleep(for: .milliseconds(5)) }
    #expect(router.sendsInFlight[.aide(bravo)] == nil)
    #expect(router.aideReturnIsHeld(in: model))
    session.isRunning = false
    #expect(!router.aideReturnIsHeld(in: model))
    router.settleAideSeat(in: model)
    #expect(router.root == .aide(alpha))
  }

  @Test func picturesBeingReadHoldTheReturn() throws {
    let seats = [alpha, bravo, zulu]
    let fleet = try chosen(seats)
    let router = fleet.router, model = fleet.model
    try publish(fleet, seats: seats, offline: [alpha])
    router.beginPhotoBatch(for: .aide(bravo))
    try publish(fleet, seats: seats)
    #expect(router.root == .aide(bravo))
    router.finishPhotoBatch(for: .aide(bravo))
    router.settleAideSeat(in: model)
    #expect(router.root == .aide(alpha))
  }

  /// The stand-in fails while the choice is still being tried: the chat
  /// waits and moves once, not to the choice and then on again.
  @Test func aDeadStandInWaitsForTheChoicesAttempt() throws {
    let seats = [alpha, bravo, zulu]
    let fleet = try chosen(seats)
    let router = fleet.router
    try publish(fleet, seats: seats, offline: [alpha])
    #expect(router.root == .aide(bravo))

    try publish(fleet, seats: seats, offline: [bravo], awaiting: [alpha])
    #expect(router.root == .aide(bravo))
    // The choice fails too: the one machine that answers takes the chat.
    try publish(fleet, seats: seats, offline: [alpha, bravo])
    #expect(router.root == .aide(zulu))

    // Or it connects: straight to the choice.
    let other = try chosen(seats)
    try publish(other, seats: seats, offline: [alpha])
    try publish(other, seats: seats, offline: [bravo], awaiting: [alpha])
    try publish(other, seats: seats, offline: [bravo])
    #expect(other.router.root == .aide(alpha))
  }

  @Test func picturesInTheComposerHoldTheReturn() throws {
    let seats = [alpha, bravo, zulu]
    let fleet = try chosen(seats)
    let router = fleet.router, model = fleet.model
    try publish(fleet, seats: seats, offline: [alpha])
    router.attachmentDrafts[.aide(bravo)] = [OutgoingMedia(id: "shot", name: "shot.jpg", data: Data([1]), preview: Data([1]))]
    try publish(fleet, seats: seats)
    #expect(router.root == .aide(bravo))
    router.attachmentDrafts[.aide(bravo)] = nil
    router.settleAideSeat(in: model)
    #expect(router.root == .aide(alpha))
  }

  @Test func aRunningReplyOnTheStandInHoldsTheReturn() throws {
    let seats = [alpha, bravo, zulu]
    let fleet = try chosen(seats)
    let router = fleet.router, model = fleet.model
    try publish(fleet, seats: seats, offline: [alpha])
    let session = model.session(for: .aide(bravo))
    session.isRunning = true

    try publish(fleet, seats: seats)
    #expect(router.root == .aide(bravo))
    #expect(router.aideReturnIsHeld(in: model))
    // The reply ends but another message is queued behind it.
    session.isRunning = false
    session.queuedCount = 1
    router.settleAideSeat(in: model)
    #expect(router.root == .aide(bravo))
    session.queuedCount = 0
    #expect(!router.aideReturnIsHeld(in: model))
    router.settleAideSeat(in: model)
    #expect(router.root == .aide(alpha))
  }

  /// Back from the background every machine is tried again. The chosen one's
  /// attempt outlasts the connecting grace: it reads offline, and nothing
  /// moves until the attempt has ended.
  @Test func afterResumeTheSeatWaitsForTheAttemptToEnd() throws {
    let seats = [alpha, bravo, zulu]
    let fleet = try chosen(seats)
    let router = fleet.router, model = fleet.model

    // Zulu is connected again; Alpha and Bravo are still being tried.
    var row = try publish(fleet, seats: seats, awaiting: [alpha, bravo])
    #expect(row.ref == alpha)
    #expect(row.members.first { $0.ref == alpha }?.showsMachineOffline == true)
    #expect(router.root == .aide(alpha))
    #expect(router.landing(in: model) == .aide(alpha))

    // The attempt fails: now the stand-in answers.
    row = try publish(fleet, seats: seats, offline: [alpha])
    #expect(row.ref == bravo)
    #expect(router.root == .aide(bravo))

    // Next resume, on the stand-in, with Alpha being tried: still no move.
    try publish(fleet, seats: seats, awaiting: [alpha, bravo])
    #expect(router.root == .aide(bravo))
    // Alpha connects: back to the choice.
    try publish(fleet, seats: seats, awaiting: [bravo])
    #expect(router.root == .aide(alpha))
  }

  /// With no choice, the seat automatic shows waits for its attempt too, and
  /// stays put when another machine is back, as before.
  @Test func automaticWaitsForItsSeatAndStaysSticky() throws {
    let seats = [alpha, bravo, zulu]
    let fleet = Fleet()
    let router = fleet.router
    try publish(fleet, seats: seats)
    #expect(router.root == .aide(bravo))

    try publish(fleet, seats: seats, awaiting: [alpha, bravo])
    #expect(router.root == .aide(bravo))
    try publish(fleet, seats: seats, offline: [bravo])
    #expect(router.root == .aide(alpha))
    try publish(fleet, seats: seats)
    #expect(router.root == .aide(alpha))
    #expect(!router.aideReturnIsHeld(in: fleet.model))
  }

  @Test func nothingSettlesInTheBackground() throws {
    let seats = [alpha, bravo, zulu]
    let fleet = try chosen(seats)
    let router = fleet.router, model = fleet.model

    // In the background the sockets close. Even a publish that reads every
    // machine as plainly offline moves nothing.
    router.isAppActive = false
    try publish(fleet, seats: seats, offline: [alpha, bravo, zulu])
    #expect(router.root == .aide(alpha))
    // A Watch, CarPlay or voice session keeps the machines connected there, so
    // one of them can answer: the chat on screen stays where it is too.
    try publish(fleet, seats: seats, offline: [alpha])
    #expect(router.root == .aide(alpha))
    #expect(router.landing(in: model) == .aide(alpha))
    // While another machine stood in, a return does not happen there either.
    router.isAppActive = true
    try publish(fleet, seats: seats, offline: [alpha])
    #expect(router.root == .aide(bravo))
    router.isAppActive = false
    try publish(fleet, seats: seats)
    #expect(router.root == .aide(bravo))
    // In front again: it settles.
    router.isAppActive = true
    router.settleAideSeat(in: model)
    #expect(router.root == .aide(alpha))
  }

  /// The same beside an open thread, where the column draws the chat.
  @Test func theChatBesideAThreadStaysInTheBackground() throws {
    let seats = [alpha, bravo, zulu]
    let fleet = try chosen(seats)
    let router = fleet.router, model = fleet.model
    router.push(.chat(.thread(ThreadRef(environmentId: alpha.environmentId, threadId: "topic"))))
    router.chosenCoordinator = alpha
    #expect(router.openThreadCoordinator(in: model) == .aide(alpha))

    router.isAppActive = false
    try publish(fleet, seats: seats, offline: [alpha])
    #expect(router.openThreadCoordinator(in: model) == .aide(alpha))
    // In front again: the machine that answers takes over.
    router.isAppActive = true
    router.settleAideSeat(in: model)
    #expect(router.openThreadCoordinator(in: model) == .aide(bravo))
  }

  /// With no seat stored at the root (its thread was deleted, or the launch is
  /// still loading), the seat on screen when the app left the front stays.
  @Test(arguments: [false, true]) func aChatWithNoStoredSeatStaysInTheBackground(launching: Bool) throws {
    let seats = [alpha, bravo, zulu]
    let fleet = try chosen(seats)
    let router = fleet.router, model = fleet.model
    router.root = nil
    if launching { router.pendingRestore = LastOpened(root: .aide(alpha), thread: nil) }
    model.isLoading = launching
    #expect(router.landing(in: model) == .aide(alpha))

    router.setAppActive(false, in: model)
    try publish(fleet, seats: seats, offline: [alpha])
    model.isLoading = launching
    #expect(router.landing(in: model) == .aide(alpha))
    // The launch ends in the background: the restored chat is that seat too.
    model.isLoading = false
    #expect(router.applyRestore(in: model))
    #expect(router.landing(in: model) == .aide(alpha))
    // In front again: the machine that answers takes over.
    router.setAppActive(true, in: model)
    router.settleAideSeat(in: model)
    #expect(router.root == .aide(bravo))
  }

  /// A launch that restores one of Persi's threads: nothing is pinned beside
  /// it while the machines load, and the column still keeps its seat.
  @Test func theColumnBesideALoadingThreadStaysInTheBackground() throws {
    let seats = [alpha, bravo, zulu]
    let fleet = try chosen(seats)
    let router = fleet.router, model = fleet.model
    let ref = ThreadRef(environmentId: alpha.environmentId, threadId: "topic")
    model.machines = [MachineSummary(id: alpha.environmentId, label: "Alpha", status: .connected)]
    model.recentThreads = [ThreadSummary(ref: ref, projectRef: alpha, title: "Topic", activity: .idle, updatedAt: Date(), machineLabel: "Alpha", machineOnline: true)]
    router.root = .thread(ref)
    router.chosenCoordinator = nil
    model.isLoading = true
    #expect(router.openThreadCoordinator(in: model) == .aide(alpha))

    router.setAppActive(false, in: model)
    try publish(fleet, seats: seats, offline: [alpha])
    model.isLoading = true
    #expect(router.landing(in: model) == .thread(ref))
    #expect(router.openThreadCoordinator(in: model) == .aide(alpha))
    router.setAppActive(true, in: model)
    #expect(router.openThreadCoordinator(in: model) == .aide(bravo))
  }
}
