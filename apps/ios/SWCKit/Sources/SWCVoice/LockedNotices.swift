import SWCSync
import SWCWire

/// The locked-voice notices for the device that says them. On an iPhone they
/// are the shared texts, which the watch hears too.
extension VoiceLockedPhone {
  /// "Talk while your iPhone is locked" is the Mac's own label, so it stays.
  public static func switchedOffNotice(on kind: DeviceKind) -> String {
    kind == .phone ? switchedOffNotice : "\(switchedOff) Unlock your \(kind.noun) to talk to Persi, or turn on Talk while your iPhone is locked in Persi's voice settings on your Mac."
  }

  public static func unlockNotice(on kind: DeviceKind) -> String {
    kind == .phone ? unlockNotice : "Unlock your \(kind.noun) to talk to Persi."
  }

  public static func offNotice(on kind: DeviceKind) -> String {
    kind == .phone ? offNotice : "Talk while locked is off. Unlock your \(kind.noun) to talk to Persi, or turn on Talk while locked in Persi on your \(kind.noun)."
  }

  public static func renewNotice(on kind: DeviceKind) -> String {
    kind == .phone ? renewNotice : "Talk while locked needs renewing. Unlock your \(kind.noun) and open Persi once, then ask again."
  }
}
