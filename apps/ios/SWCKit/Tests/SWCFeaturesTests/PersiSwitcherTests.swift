import Foundation
import Testing
@testable import SWCFeatures
@testable import SWCSync

/// The machine switcher of a linked Persi (1885), on the `one-percy` sample
/// data: Studio and Laptop hold linked seats and Studio runs the routines;
/// Desktop's assistant never joined.
@MainActor
@Suite("Persi switcher")
struct PersiSwitcherTests {
  let studio = ProjectRef(environmentId: "env-studio", projectId: "percy")
  let laptop = ProjectRef(environmentId: "env-laptop", projectId: "percy")
  let desktop = ProjectRef(environmentId: "env-desktop", projectId: "assistant")
  let link = "percy-link"

  private func model(_ scenario: FixtureScenario = .onePercy) -> AppModel {
    let engine = FixtureEngine(scenario: scenario)
    engine.latency = .zero
    engine.streamDelay = .zero
    return AppModel(engine: engine)
  }

  /// Persi's rows as the machines publish them, with Laptop away or back.
  private func show(away: Bool, in model: AppModel) {
    let output = FixtureOnePercy.output(now: Date(), away: away, choice: AideLink.Choice(picks: model.aideSeatPicks))
    model.aide = output.aide
    model.aideSeats = output.aideSeats
  }

  @Test func onlyALinkedPersiAndProjectsOfferTheSwitcher() throws {
    let model = model()
    #expect(CoordinatorSheet.showsSwitcher(for: try #require(model.aide)))
    #expect(!CoordinatorSheet.showsSwitcher(for: try #require(model.project(desktop))))
    #expect(CoordinatorSheet.showsSwitcher(for: try #require(model.projects.first)))
    // The row says where new chats start, not "Coordinator".
    let lead = try #require(model.aide?.members.first)
    #expect(OrchestratorSwitcher.detail(lead, lead: OrchestratorSwitcher.persiLead) == "New chats start here")
  }

  @Test func theChosenMachineIsWherePersiOpens() throws {
    let model = model()
    let router = AppRouter(model: model)
    #expect(router.landing(in: model) == .aide(studio))
    #expect(router.defaultCoordinator(for: try #require(model.aide)) == nil)

    CoordinatorDestination.makeDefault(laptop).open(from: studio, beside: false, router: router, model: model)
    #expect(router.root == .aide(laptop))
    let row = try #require(model.aide)
    #expect(row.ref == laptop)
    #expect(row.machineLabel == "Laptop")
    #expect(router.defaultCoordinator(for: row) == laptop)

    // From another chat, its row, a new chat and a restored seat all open on Laptop.
    let project = try #require(model.projects.first)
    router.open(.project(project.ref))
    router.open(.aide(row.ref))
    #expect(router.landing(in: model) == .aide(laptop))
    router.open(.project(project.ref))
    router.startNewChat(in: model)
    #expect(router.root == .aide(laptop))
    #expect(AppRouter.onTalkSeat(.aide(studio), in: model) == .aide(laptop))
    // A relaunch lands there too.
    #expect(AppRouter(model: model).landing(in: model) == .aide(laptop))
  }

  @Test func automaticClearsTheChoiceAndKeepsTheMachineInUse() throws {
    let model = model()
    let router = AppRouter(model: model)
    CoordinatorDestination.makeDefault(laptop).open(from: studio, beside: false, router: router, model: model)
    CoordinatorDestination.automatic.open(from: laptop, beside: false, router: router, model: model)
    #expect(model.aideSeatPicks.isEmpty)
    #expect(router.defaultCoordinator(for: try #require(model.aide)) == nil)
    // Automatic keeps the seat Persi was using: nothing moves.
    #expect(model.aide?.ref == laptop)
    #expect(router.root == .aide(laptop))
  }

  @Test func tappingAMachineChoosesIt() throws {
    let model = model()
    let router = AppRouter(model: model)
    CoordinatorDestination.view(laptop).open(from: studio, beside: false, router: router, model: model)
    #expect(router.root == .aide(laptop))
    #expect(router.landing(in: model) == .aide(laptop))
    // The tap is the choice, kept on this phone (1989).
    #expect(model.aideSeatPicks[link] == laptop)
    #expect(model.aide?.ref == laptop)
    // Its row, a new chat and a relaunch all go there.
    router.open(.aide(try #require(model.aide).ref))
    #expect(router.landing(in: model) == .aide(laptop))
    #expect(AppRouter(model: model).landing(in: model) == .aide(laptop))
  }

  @Test func tappingTheMachineShownChoosesItUnlessItIsTheChoice() throws {
    // Automatic shows Studio: a tap on Studio's row makes it the choice.
    #expect(OrchestratorSwitcher.tapOpens(studio, current: studio, persi: true, preferred: nil))
    // Studio stands in for Laptop: a tap on Studio's row moves the choice.
    #expect(OrchestratorSwitcher.tapOpens(studio, current: studio, persi: true, preferred: laptop))
    #expect(!OrchestratorSwitcher.tapOpens(studio, current: studio, persi: true, preferred: studio))
    // A project's shown coordinator has nowhere to go.
    #expect(!OrchestratorSwitcher.tapOpens(studio, current: studio, persi: false, preferred: nil))
    #expect(OrchestratorSwitcher.tapOpens(laptop, current: studio, persi: false, preferred: nil))

    let model = model(.onePercyAway)
    let router = AppRouter(model: model)
    model.engine.chooseAideSeat(laptop, link: link)
    router.open(.aide(studio))
    CoordinatorDestination.view(studio).open(from: studio, beside: false, router: router, model: model)
    #expect(model.aideSeatPicks[link] == studio)
    #expect(router.root == .aide(studio))
    #expect(router.aideStandInLine(for: .aide(studio), in: model) == nil)
  }

  @Test func anOpenChatFollowsTheChoice() throws {
    let model = model()
    let router = AppRouter(model: model)
    router.open(.aide(studio))
    // The choice changes while the chat on Studio is open: it goes there.
    model.engine.chooseAideSeat(laptop, link: link)
    #expect(model.aide?.ref == laptop)
    router.settleAideSeat(in: model)
    #expect(router.root == .aide(laptop))

    // Text in the composer keeps the chat where it is until it is gone.
    router.drafts[.aide(laptop)] = "Half a thought"
    model.engine.chooseAideSeat(studio, link: link)
    router.settleAideSeat(in: model)
    #expect(router.root == .aide(laptop))
    #expect(router.aideReturnIsHeld(in: model))
    router.drafts[.aide(laptop)] = nil
    #expect(!router.aideReturnIsHeld(in: model))
    router.settleAideSeat(in: model)
    #expect(router.root == .aide(studio))
  }

  @Test func aSeatViewedBesideAThreadStaysBesideIt() throws {
    let model = model()
    let router = AppRouter(model: model)
    let chat = try #require(model.threads(in: studio).first)
    router.push(.chat(.thread(chat.ref)))
    CoordinatorDestination.view(laptop).open(from: studio, beside: true, router: router, model: model)
    #expect(router.main.path == [.chat(.thread(chat.ref))])
    #expect(router.openThreadCoordinator(in: model) == .aide(laptop))
    // Folding the thread away shows the same seat.
    router.main.path = []
    #expect(router.landing(in: model) == .aide(laptop))
  }

  @Test func aSeatChosenBesideAThreadComesBackWhenItsMachineReturns() throws {
    let model = model()
    let router = AppRouter(model: model)
    let chat = try #require(model.threads(in: studio).first)
    router.push(.chat(.thread(chat.ref)))
    CoordinatorDestination.view(laptop).open(from: studio, beside: true, router: router, model: model)
    #expect(model.aideSeatPicks[link] == laptop)

    // Laptop drops: the column shows Studio, which answers.
    show(away: true, in: model)
    router.settleAideSeat(in: model)
    #expect(router.openThreadCoordinator(in: model) == .aide(studio))

    // Laptop is back: the column returns to the chosen machine.
    show(away: false, in: model)
    router.settleAideSeat(in: model)
    #expect(router.openThreadCoordinator(in: model) == .aide(laptop))
  }

  @Test func aChosenMachineThatIsOfflineFallsBackAndComesBack() throws {
    let model = model(.onePercyAway)
    let router = AppRouter(model: model)
    model.engine.chooseAideSeat(laptop, link: link)
    let row = try #require(model.aide)
    #expect(row.ref == studio)
    // The choice is kept and shown while Persi answers from Studio.
    #expect(router.defaultCoordinator(for: row) == laptop)
    router.open(.aide(row.ref))
    #expect(router.landing(in: model) == .aide(studio))
    // Opening the offline seat itself lands on the one that answers.
    CoordinatorDestination.view(laptop).open(from: studio, beside: false, router: router, model: model)
    #expect(router.landing(in: model) == .aide(studio))
  }

  @Test func choosingAnOfflineMachineReturnsTheOpenChatWhenItIsBack() throws {
    let model = model(.onePercyAway)
    let router = AppRouter(model: model)
    router.open(.aide(studio))
    // A tap on the offline machine's row saves it all the same.
    CoordinatorDestination.view(laptop).open(from: studio, beside: false, router: router, model: model)
    // The choice is saved; the chat on screen is the seat that answers, and says so.
    #expect(router.defaultCoordinator(for: try #require(model.aide)) == laptop)
    #expect(router.root == .aide(studio))
    #expect(router.aideStandInLine(for: .aide(studio), in: model) == "Laptop is offline, Persi is answering from Studio")

    // Laptop is back in the same run: the chat returns to it.
    show(away: false, in: model)
    router.settleAideSeat(in: model)
    #expect(router.landing(in: model) == .aide(laptop))
    #expect(router.root == .aide(laptop))
    #expect(router.aideStandInLine(for: .aide(laptop), in: model) == nil)
    #expect(router.toast?.text == "Persi is back on Laptop")
  }

  @Test func aThreadOpenedOnItsOwnHasTheChosenSeatBesideIt() throws {
    let model = model()
    let router = AppRouter(model: model)
    let chat = try #require(model.threads(in: studio).first)
    router.openExact(.thread(chat.ref))
    router.pinAideSeatBesideThread(in: model)
    #expect(router.openThreadCoordinator(in: model) == .aide(studio))

    // Laptop is chosen and connected: the column beside the open thread
    // goes to it, as the full chat does.
    model.engine.chooseAideSeat(laptop, link: link)
    #expect(model.aide?.ref == laptop)
    router.settleAideSeat(in: model)
    #expect(router.chosenCoordinator == laptop)
    #expect(router.openThreadCoordinator(in: model) == .aide(laptop))
  }

  @Test func theSeatBesideAThreadIsForgottenWithTheThread() throws {
    let model = model()
    let router = AppRouter(model: model)
    let chat = try #require(model.threads(in: studio).first)
    router.openExact(.thread(chat.ref))
    router.pinAideSeatBesideThread(in: model)
    #expect(router.chosenCoordinator == studio)

    // The thread is gone (deleted or archived): nothing stays pinned.
    router.root = nil
    router.pinAideSeatBesideThread(in: model)
    #expect(router.chosenCoordinator == nil)

    // A project's thread opened after Persi's drops the pin too.
    router.openExact(.thread(chat.ref))
    router.pinAideSeatBesideThread(in: model)
    let project = try #require(model.projects.first)
    let other = try #require(model.threads(in: project.ref).first)
    router.openExact(.thread(other.ref))
    router.pinAideSeatBesideThread(in: model)
    #expect(router.chosenCoordinator == nil)
  }

  @Test func aMachineNotReachedYetOpensItsConnection() {
    var member = ProjectMember(ref: laptop, machineLabel: "Laptop", machineOnline: false)
    member.isUnreached = true
    #expect(OrchestratorSwitcher.detail(member, approvalCode: "ABC123", lead: OrchestratorSwitcher.persiLead) == "Waiting for approval · type ABC123 on Laptop")
    #expect(ProjectIconPicker.glyphs(personal: true).first == "concierge-bell")
    #expect(!ProjectIconPicker.glyphs(personal: false).contains("concierge-bell"))
  }

  @Test func aProjectsSwitcherStillOpensProjects() throws {
    let engine = FixtureEngine(scenario: .fleet)
    engine.latency = .zero
    let model = AppModel(engine: engine)
    let router = AppRouter(model: model)
    let project = try #require(model.projects.first { $0.members.count > 1 })
    let other = try #require(project.members.first { $0.ref != project.ref })
    // A project's row tap only views; the menu is what saves.
    CoordinatorDestination.view(other.ref).open(from: project.ref, beside: false, router: router, model: model)
    #expect(router.root == .project(other.ref))
    #expect(router.defaultCoordinator(for: project) == nil)
    CoordinatorDestination.makeDefault(other.ref).open(from: project.ref, beside: false, router: router, model: model)
    #expect(router.root == .project(other.ref))
    #expect(router.defaultCoordinator(for: project) == other.ref)
    #expect(model.aideSeatPicks.isEmpty)
  }
}
