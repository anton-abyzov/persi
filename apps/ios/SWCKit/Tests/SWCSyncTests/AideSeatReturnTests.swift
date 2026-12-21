import Foundation
import Testing
import SWCTransport
@testable import SWCSync
import SWCWire

/// A linked Persi goes back to the machine chosen on this phone, and no seat
/// moves before a machine's attempt has ended (1989). Laptop is the choice;
/// Studio runs the routines and stands in for it.
@Suite struct AideSeatReturnTests {
  let data = OnePercyTests()
  var studio: ProjectRef { data.studio }
  var laptop: ProjectRef { data.laptop }
  let link = OnePercyTests.link

  /// The linked row. `awaiting` machines are not connected, past the
  /// connecting grace, with their attempt still out.
  private func row(pick: ProjectRef? = nil, offline: Set<String> = [], awaiting: Set<String> = []) throws -> ProjectSummary {
    var machines = try data.fleet(runner: studio, offline: offline.union(awaiting))
    for index in machines.indices where awaiting.contains(machines[index].environmentId) { machines[index].awaiting = true }
    var choice = AideLink.Choice()
    choice.picks[link] = pick
    return try #require(ShellSummaries.build(machines, aideChoice: choice).aide)
  }

  @Test func aMachineInsideItsGraceIsAlsoAwaitingAndAnOnlineOneIsNot() {
    #expect(ShellSummaries.Machine(environmentId: "e", label: "E", online: false, settling: true, snapshot: nil).awaiting)
    #expect(!ShellSummaries.Machine(environmentId: "e", label: "E", online: true, settling: true, awaiting: true, snapshot: nil).awaiting)
    #expect(!ShellSummaries.Machine(environmentId: "e", label: "E", online: false, snapshot: nil).awaiting)
  }

  @Test func theChoiceLeadsUntilItsAttemptHasEnded() throws {
    // Past the grace the machine reads offline, but nothing has said so yet.
    let waiting = try row(pick: laptop, awaiting: [laptop.environmentId])
    #expect(waiting.ref == laptop)
    let member = try #require(waiting.members.first { $0.ref == laptop })
    #expect(member.showsMachineOffline && member.machineAwaiting)
    // The attempt failed: Studio answers.
    let failed = try row(pick: laptop, offline: [laptop.environmentId])
    #expect(failed.ref == studio)
    #expect(failed.members.first { $0.ref == laptop }?.machineAwaiting == false)
    // With no choice, a machine still being tried does not take the seat,
    // and the seat automatic used last keeps it while it is being tried.
    #expect(try row(awaiting: [laptop.environmentId]).ref == studio)
    var machines = try data.fleet(runner: studio, offline: [laptop.environmentId])
    machines[1].awaiting = true
    #expect(ShellSummaries.build(machines, aideChoice: AideLink.Choice(last: [link: laptop])).aide?.ref == laptop)
    machines[1].awaiting = false
    #expect(ShellSummaries.build(machines, aideChoice: AideLink.Choice(last: [link: laptop])).aide?.ref == studio)
  }

  @Test func anOpenChatKeepsItsSeatUntilItsMachinesAttemptHasEnded() throws {
    // Automatic talks to Studio; the chat is open on Laptop, which is being tried.
    #expect(try row(awaiting: [laptop.environmentId]).aideSeat(showing: laptop) == laptop)
    #expect(try row(offline: [laptop.environmentId]).aideSeat(showing: laptop) == studio)
  }

  @Test func theChatGoesBackOnlyToAConnectedChoice() throws {
    let back = try row(pick: laptop)
    #expect(back.aideReturnSeat(showing: studio, pick: laptop) == laptop)
    // Already there, no choice, or a seat of another assistant: nothing to do.
    #expect(back.aideReturnSeat(showing: laptop, pick: laptop) == nil)
    #expect(back.aideReturnSeat(showing: studio, pick: nil) == nil)
    #expect(back.aideReturnSeat(showing: data.desktop, pick: laptop) == nil)
    #expect(back.aideReturnSeat(showing: nil, pick: laptop) == nil)
    // Offline, being tried or inside its grace is not connected.
    #expect(try row(pick: laptop, offline: [laptop.environmentId]).aideReturnSeat(showing: studio, pick: laptop) == nil)
    #expect(try row(pick: laptop, awaiting: [laptop.environmentId]).aideReturnSeat(showing: studio, pick: laptop) == nil)
    let settling = try #require(ShellSummaries.build(try data.fleet(runner: studio, settling: [laptop.environmentId]), aideChoice: AideLink.Choice(picks: [link: laptop])).aide)
    #expect(settling.aideReturnSeat(showing: studio, pick: laptop) == nil)
  }

  @Test func theChatSaysWhichMachineAnswersForTheChoice() throws {
    let away = try row(pick: laptop, offline: [laptop.environmentId])
    #expect(away.aideStandInLine(showing: studio, pick: laptop) == "Laptop is offline, Persi is answering from Studio")
    #expect(away.aideStandInLine(showing: studio, pick: nil) == nil)
    #expect(away.aideStandInLine(showing: laptop, pick: laptop) == nil)
    // Back: no line, on either seat.
    let back = try row(pick: laptop)
    #expect(back.aideStandInLine(showing: studio, pick: laptop) == nil)
    #expect(back.aideStandInLine(showing: laptop, pick: laptop) == nil)
    #expect(AideLink.standInLine(chosen: "", answering: "") == "Your machine is offline, Persi is answering from another machine")
  }
}

/// The engine's side of the hold: from the background until a machine's
/// attempt has ended, nothing says whether the machine is reachable.
@MainActor
@Suite struct AwaitingVerdictTests {
  let grace = ConnectingGraceTests()
  var env: String { grace.env }

  private func connected(_ clock: ManualClock) async throws -> ConnectingGraceTests.Harness {
    let h = try await grace.harness(.answer, grace: .seconds(3), clock: clock)
    #expect(await until { h.model.machine(env)?.status == .connected })
    #expect(h.engine.machines[env]?.isAwaiting(at: clock.now) == false)
    return h
  }

  /// To the background and back, with the new attempt still out past the grace.
  private func resumeWithASlowAttempt(_ h: ConnectingGraceTests.Harness, _ clock: ManualClock) async {
    h.gate.set(.hang)
    h.engine.setActive(false)
    #expect(await until { h.engine.machines[env]?.status.state == .offline })
    // However long the app stays in the background, nothing is known.
    clock.advance(.seconds(3600))
    #expect(h.engine.machines[env]?.isAwaiting(at: clock.now) == true)
    h.engine.setActive(true)
    #expect(await until { h.engine.machines[env]?.status.state != .offline })
    clock.advance(.seconds(3))
    h.engine.publishNow()
    // The badge says offline; the verdict is still out.
    #expect(h.model.machine(env)?.isSettling == false)
    #expect(h.engine.machines[env]?.isSettling(at: clock.now) == false)
    #expect(h.engine.machines[env]?.isAwaiting(at: clock.now) == true)
  }

  @Test func aFailedAttemptAfterResumeEndsTheWait() async throws {
    let clock = ManualClock()
    let h = try await connected(clock)
    defer { h.engine.setActive(false) }
    await resumeWithASlowAttempt(h, clock)
    h.gate.set(.fail)
    #expect(await until { h.engine.machines[env]?.isAwaiting(at: clock.now) == false })
    #expect(h.engine.machines[env]?.status.state != .connected)
  }

  /// A failure from before the background can arrive after the app is in
  /// front again. It is not the verdict on the attempt that follows.
  @Test func aLateFailureFromBeforeTheBackgroundIsNotAVerdict() async throws {
    let clock = ManualClock()
    let h = try await connected(clock)
    defer { h.engine.setActive(false) }
    h.gate.set(.hang)
    h.engine.setActive(false)
    #expect(await until { h.engine.machines[env]?.status.state == .offline })
    // In front, and the old failure is delivered before the new attempt starts.
    h.engine.setActive(true)
    h.engine.statusChanged(env, MachineConnection.Status(state: .offline, lastError: .unreachable("gone"), retryAt: Date()))
    #expect(h.engine.machines[env]?.isAwaiting(at: clock.now) == true)
    // The attempt starts, then really fails: that one counts.
    #expect(await until { h.engine.machines[env]?.verdictArmed == true })
    #expect(h.engine.machines[env]?.isAwaiting(at: clock.now) == true)
    h.gate.set(.fail)
    #expect(await until { h.engine.machines[env]?.isAwaiting(at: clock.now) == false })
  }

  @Test func aConnectionAfterResumeEndsTheWait() async throws {
    let clock = ManualClock()
    let h = try await connected(clock)
    defer { h.engine.setActive(false) }
    await resumeWithASlowAttempt(h, clock)
    h.gate.set(.answer)
    #expect(await until { h.model.machine(env)?.status == .connected })
    #expect(h.engine.machines[env]?.isAwaiting(at: clock.now) == false)
  }

  @Test func anAttemptThatNeverEndsStopsHoldingAtTheLimit() async throws {
    let clock = ManualClock()
    let h = try await connected(clock)
    defer { h.engine.setActive(false) }
    await resumeWithASlowAttempt(h, clock)
    // 3 seconds have passed since the attempt started; the limit is 90.
    clock.advance(.seconds(86))
    #expect(h.engine.machines[env]?.isAwaiting(at: clock.now) == true)
    clock.advance(.seconds(1))
    #expect(h.engine.machines[env]?.isAwaiting(at: clock.now) == false)
  }

  @Test func aMachineWaitingForItsCodeNeverHolds() async throws {
    let h = try await grace.harness(.approval, grace: .seconds(60))
    defer { h.engine.setActive(false) }
    #expect(await until { h.engine.machines[env]?.approvalCode == "K7QX2M" })
    #expect(h.engine.machines[env]?.isAwaiting(at: ContinuousClock.now) == false)
    h.engine.setActive(false)
    #expect(await until { h.engine.machines[env]?.status.state == .offline })
    #expect(h.engine.machines[env]?.isAwaiting(at: ContinuousClock.now) == false)
  }
}
