import CoreGraphics
import Testing
import Weave

@Suite struct LayoutClassTests {
  /// Widths of the phones and iPads the app supports, and the class each gets.
  @Test func everyPhoneWidthGetsOneClass() {
    let phones: [(String, CGFloat, WeaveLayoutClass)] = [
      ("iPhone SE (1st generation)", 320, .compact),
      ("folded iPhone Duo beside its rail", 358, .compact),
      ("iPhone SE (3rd generation), mini", 375, .regular),
      ("iPhone 16e", 390, .regular),
      ("iPhone 16, 16 Pro", 393, .regular),
      ("iPhone 17, 17 Pro", 402, .regular),
      ("iPhone 16 Plus", 430, .large),
      ("iPhone 17 Pro Max", 440, .large),
      ("iPad in a narrow Split View", 320, .compact),
      ("iPad in Split View", 507, .large),
      ("unfolded iPhone Duo held upright", 669, .large),
      ("iPad in a wide Split View", 678, .large),
      ("one point short of an iPad mini", 743, .large),
      ("iPad mini", 744, .wide),
      ("iPad", 820, .wide),
      ("iPad Pro 11-inch", 834, .wide),
      ("unfolded iPhone Duo", 951, .wide),
      ("iPad Pro 13-inch", 1032, .wide),
      ("iPad Pro 13-inch in landscape", 1376, .wide),
    ]
    for (name, width, expected) in phones {
      #expect(WeaveLayoutClass(width: width) == expected, "\(name) at \(width)")
    }
  }

  @Test func wideStartsAtTheSidebarBreakpoint() {
    #expect(WeaveLayoutClass(width: WeaveSize.sidebarBreakpoint) == .wide)
    #expect(WeaveLayoutClass(width: WeaveSize.sidebarBreakpoint - 1) == .large)
    #expect(WeaveLayoutClass.compact < .regular && WeaveLayoutClass.large < .wide)
  }
}
