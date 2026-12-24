import Foundation
import Observation
#if canImport(GameController)
import GameController
#endif

/// Whether a hardware keyboard is attached, kept current as one connects or
/// disconnects. `-SWCHardwareKeyboard YES|NO` fixes the answer for UI tests.
@Observable
final class HardwareKeyboard {
  static let shared = HardwareKeyboard()

  private(set) var isConnected = false
  @ObservationIgnored private let fixed: Bool?

  private init() {
    fixed = UserDefaults.standard.object(forKey: "SWCHardwareKeyboard") == nil ? nil : UserDefaults.standard.bool(forKey: "SWCHardwareKeyboard")
    refresh()
    #if canImport(GameController)
    guard fixed == nil else { return }
    for name in [Notification.Name.GCKeyboardDidConnect, .GCKeyboardDidDisconnect] {
      NotificationCenter.default.addObserver(forName: name, object: nil, queue: .main) { [weak self] _ in
        MainActor.assumeIsolated { self?.refresh() }
      }
    }
    #endif
  }

  private func refresh() {
    #if canImport(GameController)
    let now = fixed ?? (GCKeyboard.coalesced != nil)
    #else
    let now = fixed ?? false
    #endif
    if now != isConnected { isConnected = now }
  }
}
