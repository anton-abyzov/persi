import Foundation
import Observation
import SWCSync

/// A step of the first-run guide that connects this phone to its computers.
nonisolated enum SetupStep: Int, CaseIterable, Sendable {
  case getPersi = 1, connect, computers

  /// The name under the step's mark.
  var name: String {
    switch self {
    case .getPersi: "Get Persi"
    case .connect: "Connect"
    case .computers: "Your computers"
    }
  }
}

/// Where the first-run guide is. It lives as long as the app does and is not
/// saved: a later launch with a computer opens the app as usual.
///
/// It only starts from something the person did, so computers that load a
/// moment after launch never count as newly connected.
@Observable
final class SetupGuide {
  /// The step the person is on; nil is the welcome screen.
  private(set) var chosen: SetupStep?

  var isRunning: Bool { chosen != nil }

  /// The guide covers the root screen: there is no computer yet, or the ones
  /// that just connected have not been shown.
  func isShown(hasComputers: Bool, isLoading: Bool) -> Bool {
    hasComputers ? isRunning : !isLoading
  }

  /// The step on screen. The list of computers needs one, and once there is
  /// one it is the only step left.
  func step(hasComputers: Bool) -> SetupStep? {
    guard let chosen else { return nil }
    if hasComputers { return .computers }
    return chosen == .computers ? .connect : chosen
  }

  /// The person opened the step that gets Persi, so Back from the next
  /// step returns there.
  private var sawGetPersi = false

  func go(to step: SetupStep) {
    if step == .getPersi { sawGetPersi = true }
    chosen = step
  }

  /// Connecting from outside the guide, such as a link, still ends on the
  /// list when this is the phone's first computer. True when that started the
  /// guide, so a connection that fails can end it again.
  @discardableResult
  func connecting(hasComputers: Bool) -> Bool {
    guard !hasComputers, chosen == nil else { return false }
    chosen = .connect
    return true
  }

  func back() {
    if chosen == .connect, sawGetPersi {
      chosen = .getPersi
    } else {
      finish()
    }
  }

  func finish() {
    chosen = nil
    sawGetPersi = false
  }
}

/// How often the guide looks for new computers on the account.
nonisolated enum ComputerWatch {
  static let interval: TimeInterval = 8
  static let longest: TimeInterval = 60

  /// The pause before the next look: longer after each look that failed.
  static func pause(afterFailures failures: Int) -> TimeInterval {
    min(longest, interval * pow(2, Double(min(max(failures, 0), 4))))
  }
}

/// The words about how many computers this phone uses.
nonisolated enum ComputerWords {
  static func addTitle(hasComputers: Bool) -> String {
    hasComputers ? "Add another computer" : "Connect a computer"
  }

  /// "Connected to 2 of 3 computers".
  static func summary(of machines: [MachineSummary]) -> String {
    let online = machines.count { $0.status.isOnline }
    if machines.count == 1 { return online == 1 ? "Connected to 1 computer" : "1 computer, not connected right now" }
    return online == machines.count ? "Connected to \(online) computers" : "Connected to \(online) of \(machines.count) computers"
  }
}
