import Foundation
import SWCSync
import SWCWatchCore
import Testing
@testable import SWCVoice

/// What voice calls the device it runs on, on both kinds (2083 AC-05).
@MainActor
@Suite struct DeviceKindVoiceCopyTests {
  @Test func spokenLinesNameThisDevice() {
    #expect(PercyVoiceController.needsYouLine(on: .phone) == "Persi needs you on the phone.")
    #expect(PercyVoiceController.needsYouLine(on: .tablet) == "Persi needs you on the iPad.")
    #expect(PercyVoiceController.noPercyLine(on: .phone) == "Persi is not set up on this phone.")
    #expect(PercyVoiceController.noPercyLine(on: .tablet) == "Persi is not set up on this iPad.")
    #expect(PercyVoiceController.timeoutLine(on: .phone) == "No answer yet. It will be on your phone.")
    #expect(PercyVoiceController.timeoutLine(on: .tablet) == "No answer yet. It will be on your iPad.")
    #expect(LockedPercyLink.stillWorking(on: .phone) == "No answer yet. Persi is still working; ask again in a moment or check your phone.")
    #expect(LockedPercyLink.stillWorking(on: .tablet).hasSuffix("check your iPad."))
    #expect(VoiceSettings.consentLine(on: .phone).contains("keeps speech on this iPhone when"))
    #expect(VoiceSettings.consentLine(on: .tablet).contains("keeps speech on this iPad when"))
  }

  @Test func aShortenedReplySaysWhereTheRestIs() {
    let reply = "Two threads need you.\n\n| a | b |"
    let russian = "Два треда ждут вас.\n\n| a | b |"
    #expect(PercyVoiceController.readAloud(reply, answering: nil, on: .phone) == "Two threads need you. The rest is on your iPhone.")
    #expect(PercyVoiceController.readAloud(reply, answering: nil, on: .tablet) == "Two threads need you. The rest is on your iPad.")
    #expect(PercyVoiceController.readAloud(russian, answering: nil, on: .tablet) == "Два треда ждут вас. Остальное на iPad.")
    #expect(PercyVoiceController.readAloud("iPhone 17 is ready.", answering: nil, on: .tablet) == "iPhone 17 is ready.", "The reply's own words stay")
    #expect(SpokenText.forListening(reply) == "Two threads need you. The rest is on your iPhone.", "The watch")
  }

  @Test func anIPadSettingLeavesTheWatchOut() {
    #expect(VoiceSettings.lockedLines(on: .phone) == [VoiceSettings.lockedSubtitle, VoiceSettings.watchPauseLine])
    let tablet = VoiceSettings.lockedLines(on: .tablet)
    #expect(tablet.count == 1)
    #expect(!tablet.joined().contains("Watch") && !tablet.joined().contains("iPhone"))
  }

  @Test func lockedNoticesKeepTheIPhoneTextAndQuoteTheMac() {
    #expect(VoiceLockedPhone.unlockNotice(on: .phone) == VoiceLockedPhone.unlockNotice)
    #expect(VoiceLockedPhone.offNotice(on: .phone) == VoiceLockedPhone.offNotice)
    #expect(VoiceLockedPhone.renewNotice(on: .phone) == VoiceLockedPhone.renewNotice)
    #expect(VoiceLockedPhone.switchedOffNotice(on: .phone) == VoiceLockedPhone.switchedOffNotice)
    #expect(VoiceLockedPhone.unlockNotice(on: .tablet) == "Unlock your iPad to talk to Persi.")
    #expect(VoiceLockedPhone.offNotice(on: .tablet).hasSuffix("turn on Talk while locked in Persi on your iPad."))
    #expect(VoiceLockedPhone.renewNotice(on: .tablet).contains("Unlock your iPad and open Persi once"))
    #expect(VoiceLockedPhone.switchedOffNotice(on: .tablet).contains("Unlock your iPad"))
    #expect(VoiceLockedPhone.switchedOffNotice(on: .tablet).contains("Talk while your iPhone is locked"), "The Mac's own label")
  }

  @Test func fallbacksNameThisDeviceButWatchReasonsNameTheIPhone() {
    #expect(VoiceEngineResolver.notice(for: .unsupported, on: .phone) == "GPT-Live is not available on this iPhone yet. Using built-in voice.")
    #expect(VoiceEngineResolver.notice(for: .unsupported, on: .tablet) == "GPT-Live is not available on this iPad yet. Using built-in voice.")
    // A refused voice login: names the switch and how to renew it (1795 AC-05).
    #expect(VoiceEngineResolver.endNotice(for: .needsUnlock, on: .tablet) == VoiceLockedPhone.renewNotice(on: .tablet))
    #expect(VoiceEngineResolver.notice(for: .needsUnlock, on: .phone) == VoiceLockedPhone.renewNotice)
    for reason in [LiveUnavailable.phoneUnreachable, .phoneIncompatible, .phoneSuspended] {
      #expect(VoiceEngineResolver.notice(for: reason, on: .tablet) == VoiceEngineResolver.notice(for: reason, on: .phone))
    }
  }
}
