import Testing
@testable import SWCFeatures
import SWCSync

@MainActor
@Suite("First-run guide")
struct SetupGuideTests {
  private func machine(_ id: String, _ status: MachineStatus) -> MachineSummary {
    MachineSummary(id: id, label: id, status: status)
  }

  @Test func savedComputersOpenTheAppAndNotTheGuide() {
    let guide = SetupGuide()
    #expect(!guide.isShown(hasComputers: false, isLoading: true))
    #expect(guide.isShown(hasComputers: false, isLoading: false))
    // Computers that load a moment later are not newly connected.
    #expect(!guide.isShown(hasComputers: true, isLoading: false))
  }

  @Test func theFirstComputerLeadsToTheListUntilThePersonLeaves() {
    let guide = SetupGuide()
    guide.go(to: .connect)
    #expect(guide.step(hasComputers: false) == .connect)
    #expect(guide.step(hasComputers: true) == .computers)
    #expect(guide.isShown(hasComputers: true, isLoading: false))
    guide.finish()
    #expect(!guide.isShown(hasComputers: true, isLoading: false))
  }

  @Test func aLinkFromOutsideStartsTheGuideOnlyForTheFirstComputer() {
    let guide = SetupGuide()
    guide.connecting(hasComputers: true)
    #expect(!guide.isRunning)
    guide.connecting(hasComputers: false)
    #expect(guide.step(hasComputers: true) == .computers)
  }

  @Test func backGoesToTheStepThePersonCameFrom() {
    let guide = SetupGuide()
    guide.go(to: .getPersi)
    guide.go(to: .connect)
    guide.back()
    #expect(guide.step(hasComputers: false) == .getPersi)
    guide.back()
    #expect(guide.step(hasComputers: false) == nil)
    guide.go(to: .connect)
    guide.back()
    #expect(guide.step(hasComputers: false) == nil)
  }

  @Test func looksLessOftenWhileTheAccountCannotBeReached() {
    #expect([0, 1, 2, 3, 9].map(ComputerWatch.pause(afterFailures:)) == [8, 16, 32, 60, 60])
  }

  @Test func saysHowManyComputersAreConnected() {
    #expect(ComputerWords.summary(of: [machine("a", .connected)]) == "Connected to 1 computer")
    #expect(ComputerWords.summary(of: [machine("a", .offline)]) == "1 computer, not connected right now")
    #expect(ComputerWords.summary(of: [machine("a", .connected), machine("b", .offline)]) == "Connected to 1 of 2 computers")
    #expect(ComputerWords.summary(of: [machine("a", .connected), machine("b", .connected)]) == "Connected to 2 computers")
  }

  @Test func connectingReturnsToWhereThePersonStarted() {
    #expect(StackNavigator.withoutConnecting([.machines, .addDevice, .pair]) == [.machines])
    #expect(StackNavigator.withoutConnecting([.machine("a"), .repair("a")]) == [.machine("a")])
    #expect(StackNavigator.withoutConnecting([.pair]) == [])
  }
}
