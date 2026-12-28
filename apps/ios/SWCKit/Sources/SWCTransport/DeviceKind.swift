import Foundation

/// Whether this app runs on an iPhone or an iPad.
///
/// Resolved once from the hardware identifier, so it holds in every window
/// size and in code with no window. Layout never asks for it: screens follow
/// the width. Everything that names or describes this device takes the kind
/// as a parameter, so tests check both on any machine.
///
/// It lives here, below `SWCSync`, because the pairing exchange and the
/// socket report it too. `SWCSync` adds the words and symbols screens use.
public enum DeviceKind: String, Sendable, Hashable, CaseIterable {
  case phone, tablet

  /// Anything that is not an iPad counts as a phone, as before iPads ran the
  /// app natively.
  public init(identifier: String?) {
    self = identifier?.hasPrefix("iPad") == true ? .tablet : .phone
  }

  /// The device this process runs on.
  public static let current = DeviceKind(identifier: hardwareIdentifier())

  /// The hardware identifier, e.g. "iPhone17,1". A simulator reports the
  /// device it simulates.
  public static func hardwareIdentifier(environment: [String: String] = ProcessInfo.processInfo.environment) -> String? {
    if let simulated = environment["SIMULATOR_MODEL_IDENTIFIER"], !simulated.isEmpty { return simulated }
    var info = utsname()
    guard uname(&info) == 0 else { return nil }
    let machine = withUnsafeBytes(of: &info.machine) { raw in
      String(decoding: raw.prefix { $0 != 0 }, as: UTF8.self)
    }
    return machine.isEmpty ? nil : machine
  }

  /// "iPhone" or "iPad", as in "This iPad".
  public var noun: String {
    switch self {
    case .phone: "iPhone"
    case .tablet: "iPad"
    }
  }

  /// `client_device_type` in the token exchange (`AuthClientMetadataDeviceType`).
  public var tokenDeviceType: String {
    switch self {
    case .phone: "mobile"
    case .tablet: "tablet"
    }
  }

  /// `clientDeviceType` on the socket (`ClientDeviceType`), which has its own
  /// word for a phone.
  public var socketDeviceType: String {
    switch self {
    case .phone: "phone"
    case .tablet: "tablet"
    }
  }
}
