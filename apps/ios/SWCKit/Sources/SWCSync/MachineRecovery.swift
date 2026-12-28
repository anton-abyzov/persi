import Foundation

extension MachineSummary {
  public var canRetryConnection: Bool {
    !isDisconnected && status != .needsRepair && status != .unsupported
  }

  /// The chat's waiting view for a phone the machine has not allowed yet (1408).
  public var approvalTitle: String { "Allow this phone on \(displayName)" }
  public var approvalInstruction: String { "Open Persi on \(displayName) and type this code:" }
  public var approvalProgress: String { "Connects on its own once \(displayName) allows it." }
  public static let approvalOthersHeader = "Also waiting for this phone. Type each code on its own machine; each connects on its own."
  public var approvalUnreachableNote: String { "\(displayName) isn't reachable right now." }
  public var approvalComposerLine: String { "Waiting for \(displayName) to allow this phone. Your draft is kept." }
  public func approvalBanner(code: String) -> String { "Waiting for approval. Type \(code) on \(displayName)." }

  public var recoveryTitle: String {
    if isDisconnected { return "Disconnected on this phone" }
    if deviceApprovalCode != nil { return "Waiting for approval on \(displayName)" }
    if teamRulesRefusal != nil { return "Turned off by team rules" }
    if needsSignIn { return "Sign in again" }
    if isRefusingSignIns { return "\(displayName) is refusing sign-ins for now" }
    if status == .unsupported { return "Update needed" }
    if status == .needsRepair {
      return "Connection needs attention"
    }
    return "\(displayName) is unavailable"
  }

  public var recoveryMessage: String {
    if isDisconnected {
      return "Automatic retries are paused. Reconnect when you're ready. Your connection, saved conversations and drafts stay on this phone."
    }
    if let deviceApprovalCode {
      return "Open Persi on \(displayName) and type this code: \(deviceApprovalCode). This phone connects on its own once \(displayName) allows it."
    }
    if let teamRulesRefusal {
      return "\(teamRulesRefusal) This phone keeps the connection, and the app connects again when the rule is removed."
    }
    if needsSignIn {
      return "Open Persi below and sign in with the same account as your computer. A network outage does not mean you have to connect again."
    }
    if status == .unsupported {
      return "Update Persi on this phone and on \(displayName), then reconnect."
    }
    if isRefusingSignIns {
      return "\(displayName) is up, but it stopped accepting sign-ins from your network for a few minutes after too many failed attempts, usually from another device on the same Wi-Fi with an old connection. You are still signed in. The app tries again on its own; updating Persi on \(displayName) stops one device from locking out the others."
    }
    if status == .needsRepair {
      if viaConnect {
        return "Check your account in Persi, and on the computer check that Persi remote access is on in Settings > Machines. Or connect with a new QR code from that computer."
      }
      return "The direct connection expired or is no longer accepted. On the computer, open Settings > Machines, press Add a device or machine, choose A phone, then Show QR code. Scan it here with Connect again."
    }
    if viaConnect {
      return "Persi is the primary connection. Check that the computer is awake, Persi is running, and Persi remote access is on in its Settings > Machines. A saved direct connection over Wi-Fi or Tailscale is used only as a fallback."
    }
    return "Use Persi to reach this computer. On the computer, sign in and turn on Persi remote access in Settings > Machines. Then sign in with the same account on this phone. Keep the computer awake with Persi running. A direct connection over Wi-Fi or Tailscale is only a fallback."
  }
}
