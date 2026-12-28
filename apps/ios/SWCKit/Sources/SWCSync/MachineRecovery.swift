import Foundation

extension MachineSummary {
  public var canRetryConnection: Bool {
    !isDisconnected && status != .needsRepair && status != .unsupported
  }

  /// The chat's waiting view for a phone the machine has not allowed yet (1408).
  public var approvalTitle: String { approvalTitle(on: .current) }
  public func approvalTitle(on kind: DeviceKind) -> String { "Allow this \(kind.generic) on \(displayName)" }
  public var approvalInstruction: String { "Open Persi on \(displayName) and type this code:" }
  public var approvalProgress: String { "Connects on its own once \(displayName) allows it." }
  public static var approvalOthersHeader: String { approvalOthersHeader(on: .current) }
  public static func approvalOthersHeader(on kind: DeviceKind) -> String {
    "Also waiting for this \(kind.generic). Type each code on its own machine; each connects on its own."
  }
  public var approvalUnreachableNote: String { "\(displayName) isn't reachable right now." }
  public var approvalComposerLine: String { approvalComposerLine(on: .current) }
  public func approvalComposerLine(on kind: DeviceKind) -> String { "Waiting for \(displayName) to allow this \(kind.generic). Your draft is kept." }
  public func approvalBanner(code: String) -> String { "Waiting for approval. Type \(code) on \(displayName)." }

  public var recoveryTitle: String { recoveryTitle(on: .current) }
  public func recoveryTitle(on kind: DeviceKind) -> String {
    if isDisconnected { return "Disconnected on this \(kind.generic)" }
    if deviceApprovalCode != nil { return "Waiting for approval on \(displayName)" }
    if teamRulesRefusal != nil { return "Turned off by team rules" }
    if needsSignIn { return "Sign in again" }
    if signInUnconfirmed { return "Persi couldn't check your sign-in" }
    if isRefusingSignIns { return "\(displayName) is refusing sign-ins for now" }
    if status == .unsupported { return "Update needed" }
    if status == .needsRepair {
      return "Connection needs attention"
    }
    return "\(displayName) is unavailable"
  }

  public var recoveryMessage: String { recoveryMessage(on: .current) }
  /// "Your phones" and "Pair a phone" are the computer's own labels.
  public func recoveryMessage(on kind: DeviceKind) -> String {
    if isDisconnected {
      return "Automatic retries are paused. Reconnect when you're ready. Your pairing, saved conversations and drafts stay on this \(kind.generic)."
    }
    if let deviceApprovalCode {
      return "Open Persi on \(displayName) and type this code: \(deviceApprovalCode). This \(kind.generic) connects on its own once \(displayName) allows it."
    }
    if let teamRulesRefusal {
      return "\(teamRulesRefusal) Your pairing stays on this \(kind.generic), and the app connects again when the rule is removed."
    }
    if needsSignIn {
      return "Open Persi below and sign in with the same account as your computer. A network outage does not require a new pairing."
    }
    if signInUnconfirmed {
      return "You are still signed in on this \(kind.generic), and the app tries again on its own. Reconnect to try now. If this keeps happening, open Persi, sign out and sign in again."
    }
    if status == .unsupported {
      return "Update Persi on this \(kind.generic) and on \(displayName), then reconnect."
    }
    if isRefusingSignIns {
      return "\(displayName) is up, but it stopped accepting sign-ins from your network for a few minutes after too many failed attempts, usually from another device on the same Wi-Fi with an old pairing. You are still signed in. The app tries again on its own; updating Persi on \(displayName) stops one device from locking out the others."
    }
    if status == .needsRepair {
      if viaConnect {
        return "Check your account in Persi, and on the computer check that Settings > Machines > Your phones says it is ready for your \(kind.noun). As a fallback, you can pair with a fresh link or QR code from that computer."
      }
      return "Use Persi to restore access. The fallback pairing is expired or no longer accepted. To refresh that fallback, open Settings > Machines on the computer, choose Pair a phone, then Use a private QR code instead, and use its new link or QR code here."
    }
    if viaConnect {
      return "Persi is the primary connection. Check that the computer is awake, Persi is running, and its Settings > Machines > Your phones says it is ready for your \(kind.noun). A saved Wi-Fi or Tailscale pairing is used only as a fallback."
    }
    return "Use Persi to reach this computer. On the computer, open Settings > Machines > Your phones, sign in and turn it on. Then sign in with the same account on this \(kind.generic). Keep the computer awake with Persi running. Wi-Fi or Tailscale pairing is only a fallback."
  }
}
