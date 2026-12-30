import Foundation
import SWCSync

/// Which engine a turn runs on, and what is said when GPT-Live cannot run it.
public struct ResolvedVoiceEngine: Hashable, Sendable {
  public var engine: VoiceEngineChoice
  /// Spoken before the turn when it falls back to built-in.
  public var notice: String?
}

public enum VoiceEngineResolver {
  /// The reasons that start with "phone" come from a Watch turn, so they always say iPhone.
  public static func notice(for reason: LiveUnavailable, on kind: DeviceKind = .current) -> String {
    switch reason {
    case .phoneUnreachable: "Your iPhone didn’t answer. Using built-in voice."
    case .phoneIncompatible: "Update Persi on your iPhone and Watch. Using built-in voice."
    case .notSetUp: "GPT-Live is not set up on your computer. Using built-in voice."
    case .unreachable: "Your computer is not reachable for GPT-Live. Using built-in voice."
    case .spendLimit: "You reached this month's GPT-Live limit. Using built-in voice."
    case .sessionLimit: "This GPT-Live session reached its time limit. Using built-in voice."
    case .unsupported: "GPT-Live is not available on this \(kind.noun) yet. Using built-in voice."
    case .lockedOff: VoiceLockedPhone.switchedOffNotice(on: kind)
    case .needsUnlock: VoiceLockedPhone.unlockNotice(on: kind)
    case .lockedDisabled: VoiceLockedPhone.offNotice(on: kind)
    case .phoneSuspended: "Your iPhone paused live voice in the background. Using built-in voice."
    case .needsConsent: "To use GPT-Live, allow it in Persi's settings. Using built-in voice."
    }
  }

  /// Said in the built-in voice when the Mac ends a live session early. The
  /// Mac closes GPT-Live at a limit without speaking, so the phone does.
  public static func endNotice(for reason: LiveUnavailable, on kind: DeviceKind = .current) -> String? {
    switch reason {
    case .spendLimit: "You reached this month's GPT-Live limit."
    case .sessionLimit: "This GPT-Live session reached its time limit."
    case .lockedOff: VoiceLockedPhone.switchedOffNotice(on: kind)
    case .needsUnlock: VoiceLockedPhone.unlockNotice(on: kind)
    case .unreachable: "Lost the connection to your computer."
    case .lockedDisabled: VoiceLockedPhone.offNotice(on: kind)
    // The person just turned live voice off: nothing to explain.
    case .notSetUp, .unsupported, .phoneUnreachable, .phoneIncompatible, .phoneSuspended, .needsConsent: nil
    }
  }

  /// `liveProblem` is why the last attempt to open GPT-Live failed, if it did.
  public static func resolve(chosen: VoiceEngineChoice, liveProblem: LiveUnavailable?) -> ResolvedVoiceEngine {
    guard chosen == .gptLive else { return ResolvedVoiceEngine(engine: .builtIn, notice: nil) }
    if let liveProblem { return ResolvedVoiceEngine(engine: .builtIn, notice: notice(for: liveProblem)) }
    return ResolvedVoiceEngine(engine: .gptLive, notice: nil)
  }
}
