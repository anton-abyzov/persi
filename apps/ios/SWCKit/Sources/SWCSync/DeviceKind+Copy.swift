// Screens and voice ask for the kind of device through this module.
@_exported import enum SWCTransport.DeviceKind

/// How screens name this device. Text that quotes a computer's own label
/// ("Pair a phone", "Your phones") keeps the computer's words on both kinds.
extension DeviceKind {
  /// Mid-sentence: "Allow this phone on Office Mac", "Allow this iPad on Office Mac".
  public var generic: String {
    switch self {
    case .phone: "phone"
    case .tablet: "iPad"
    }
  }

  /// The SF Symbol for the device alone.
  public var symbol: String {
    switch self {
    case .phone: "iphone"
    case .tablet: "ipad"
    }
  }

  /// The SF Symbol for the device beside a computer.
  public var withComputerSymbol: String {
    switch self {
    case .phone: "laptopcomputer.and.iphone"
    case .tablet: "laptopcomputer.and.ipad"
    }
  }

  public var systemName: String {
    switch self {
    case .phone: "iOS"
    case .tablet: "iPadOS"
    }
  }
}
