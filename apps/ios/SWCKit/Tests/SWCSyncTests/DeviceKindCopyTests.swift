import Foundation
import Testing
@testable import SWCSync
import SWCTransport
import SWCWatchCore

/// What the app calls the device it runs on, on both kinds (2083 AC-04, AC-05).
@Suite struct DeviceKindCopyTests {
  private func machine(_ status: MachineStatus = .offline) -> MachineSummary {
    MachineSummary(id: "m", label: "Office Mac", status: status)
  }

  @Test func eachKindHasItsWordsAndSymbols() {
    #expect(DeviceKind.phone.noun == "iPhone" && DeviceKind.tablet.noun == "iPad")
    #expect(DeviceKind.phone.generic == "phone" && DeviceKind.tablet.generic == "iPad")
    #expect(DeviceKind.phone.symbol == "iphone" && DeviceKind.tablet.symbol == "ipad")
    #expect(DeviceKind.phone.withComputerSymbol == "laptopcomputer.and.iphone")
    #expect(DeviceKind.tablet.withComputerSymbol == "laptopcomputer.and.ipad")
  }

  @Test func approvalNamesThisDevice() {
    #expect(machine().approvalTitle(on: .phone) == "Allow this phone on Office Mac")
    #expect(machine().approvalTitle(on: .tablet) == "Allow this iPad on Office Mac")
    #expect(ApprovalBlock.title(for: [machine()], on: .tablet) == "Allow this iPad on Office Mac")
    #expect(ApprovalBlock.title(for: [machine(), machine()], on: .phone) == "Allow this phone on 2 machines")
    #expect(ApprovalBlock.title(for: [machine(), machine()], on: .tablet) == "Allow this iPad on 2 machines")
    #expect(machine().approvalComposerLine(on: .tablet) == "Waiting for Office Mac to allow this iPad. Your draft is kept.")
    #expect(MachineSummary.approvalOthersHeader(on: .tablet).hasPrefix("Also waiting for this iPad."))
    #expect(AllowDeviceOutcome.ownCode.message(machine: "Office Mac", on: .tablet) == "That is this iPad's own code.")
    #expect(AllowDeviceOutcome.noLongerAllowed.message(machine: "Office Mac", on: .tablet) == "This iPad can no longer allow devices on Office Mac.")
  }

  /// Every recovery state reads the same on both kinds but for the name of
  /// the device, and the computer's own labels stay as the computer writes them.
  @Test func recoveryNamesThisDeviceAndQuotesTheComputer() {
    var states: [MachineSummary] = [machine(), machine(.needsRepair), machine(.unsupported)]
    var account = machine(); account.viaConnect = true; states.append(account)
    account.status = .needsRepair; states.append(account)
    var paused = machine(); paused.isDisconnected = true; states.append(paused)
    var waiting = machine(); waiting.deviceApprovalCode = "K7QX2M"; states.append(waiting)
    var refused = machine(); refused.teamRulesRefusal = "Turned off."; states.append(refused)
    for state in states {
      let phone = state.recoveryMessage(on: .phone)
      let tablet = state.recoveryMessage(on: .tablet)
      #expect(state.recoveryMessage == state.recoveryMessage(on: .current))
      let labels = ["Your phones", "Pair a phone", "A phone"]
      let quoted = labels.reduce(tablet) { $0.replacingOccurrences(of: $1, with: "") }
      #expect(!quoted.localizedCaseInsensitiveContains("phone"), "\(tablet)")
      for label in labels { #expect(phone.contains(label) == tablet.contains(label)) }
    }
    #expect(paused.recoveryTitle(on: .phone) == "Disconnected on this phone")
    #expect(paused.recoveryTitle(on: .tablet) == "Disconnected on this iPad")
  }

  @Test func otherCopyNamesThisDevice() {
    #expect(ConnectError.deviceRemovedMessage(on: .phone) == "This iPhone was removed from your account. Sign in again to reconnect.")
    #expect(ConnectError.deviceRemovedMessage(on: .tablet) == "This iPad was removed from your account. Sign in again to reconnect.")
    #expect(LinkedProjectResolver.switchedOffCoordinatorLabel(machine: "Office Mac", on: .phone) == "Office Mac is switched off on this phone. Turn it on to check its coordinator.")
    #expect(LinkedProjectResolver.switchedOffCoordinatorLabel(machine: "Office Mac", on: .tablet) == "Office Mac is switched off on this iPad. Turn it on to check its coordinator.")
    #expect(MachineDevices.notAllowedMessage(on: .phone) == "This connection can't see devices. Connect the phone again to allow it.")
    #expect(MachineDevices.notAllowedMessage(on: .tablet) == "This connection can't see devices. Connect the iPad again to allow it.")
    #expect(MachineReplyStyles.updateNeededReason(on: .phone) == "Update Persi on this computer to change replies from the phone.")
    #expect(MachineReplyStyles.updateNeededReason(on: .tablet) == "Update Persi on this computer to change replies from the iPad.")
  }

  @MainActor @Test func theDeviceLineNamesTheKind() {
    let model = AppModel(engine: FixtureEngine(scenario: .empty))
    model.thisPhoneName = "iPad Pro 11-inch (M5)"
    #expect(model.thisPhoneLine(on: .tablet) == "This iPad: iPad Pro 11-inch (M5)")
    model.thisPhoneShortID = "7KQ2"
    #expect(model.thisPhoneLine(on: .tablet) == "This iPad: iPad Pro 11-inch (M5) · ID 7KQ2")
  }

  @Test func aboutShowsTheModelOrTheKind() {
    var device = ConnectDevice(label: "x", iosMajorVersion: 26, appVersion: nil, bundleId: nil, apsEnvironment: nil)
    #expect(device.summary(on: .phone) == "iPhone · iOS 26")
    #expect(device.summary(on: .tablet) == "iPad · iPadOS 26")
    device.model = "iPad mini (A17 Pro)"
    #expect(device.summary(on: .tablet) == "iPad mini (A17 Pro) · iPadOS 26")
  }

  /// The model table: every entry is an iPad with a readable name.
  @Test func theIPadTableReadsAsNames() {
    for (identifier, name) in ConnectDevice.iPadNames {
      #expect(DeviceKind(identifier: identifier) == .tablet)
      #expect(DeviceKind(identifier: name) == .tablet && name.contains(" "), "\(identifier): \(name)")
    }
  }

  /// Words said on an iPad name it in the written note; the machine still
  /// gets the "phone" surface it knows, and the watch's note is untouched.
  @Test func wordsSaidOnAnIPadSaySo() {
    #expect(SpokenSend.phone("Is it green?", on: .phone).note == PhoneVoiceNote.english)
    #expect(SpokenSend.phone("Что нового?", on: .phone).note == PhoneVoiceNote.russian)
    let spoken = SpokenSend.phone("Is it green?", on: .tablet)
    #expect(spoken.origin.surface == "phone")
    #expect(spoken.note?.hasPrefix("(Sent by voice from iPad. Answer first") == true)
    #expect(SpokenSend.phone("Что нового?", on: .tablet).note?.hasPrefix("(Сказано голосом с iPad. ") == true)
    #expect(SpokenText.withoutListeningNote(spoken.written("Is it green?")) == "Is it green?", "The transcript hides the note")
    #expect(SpokenSend.watch("Is it green?").note == SpokenText.listeningNote)
  }
}
