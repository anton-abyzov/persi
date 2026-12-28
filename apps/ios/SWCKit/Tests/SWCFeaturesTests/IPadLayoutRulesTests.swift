import SwiftUI
import Testing
@testable import SWCFeatures
@testable import Weave

/// The widths an iPad's screens choose, without a simulator: readable caps,
/// the coordinator column and the header title.
@MainActor
@Suite("iPad layout rules")
struct IPadLayoutRulesTests {
  @Test func listRowsStayWithinTheReadableColumn() {
    for width: CGFloat in [320, 507, 678, 720] {
      #expect(ReadableMargin.side(available: width) == 0, "\(width) has no room to spare")
    }
    for width: CGFloat in [820, 956, 1180, 1376] {
      let side = ReadableMargin.side(available: width)
      let rows = width - side * 2
      #expect(rows >= 720 && rows < 722, "\(rows) at \(width)")
    }
    #expect(ReadableMargin.side(available: 0) == 0)
  }

  @Test func coordinatorColumnTakesHalfUntilTheSceneIsLarge() {
    #expect(DrawerColumn.restingWidth(scene: 820, isChat: true) == 410)
    #expect(DrawerColumn.restingWidth(scene: 951, isChat: true) == 475.5)
    #expect(DrawerColumn.restingWidth(scene: 1120, isChat: true) == 560)
    #expect(DrawerColumn.restingWidth(scene: 1180, isChat: true) == 560)
    #expect(DrawerColumn.restingWidth(scene: 1376, isChat: true) == 560)
  }

  @Test func listColumnIsUnchanged() {
    #expect(abs(DrawerColumn.restingWidth(scene: 744, isChat: false) - 312.48) < 0.01)
    #expect(DrawerColumn.restingWidth(scene: 1376, isChat: false) == 420)
  }

  @Test func emptyColumnHidesOnlyOnceNothingIsKnownToBePaired() {
    #expect(RootView.hidesEmptyColumn(machines: 0, isLoading: false))
    #expect(!RootView.hidesEmptyColumn(machines: 0, isLoading: true), "Saved machines may still be loading")
    #expect(!RootView.hidesEmptyColumn(machines: 1, isLoading: false))
  }

  @Test func onlyAStatusCardOnAWideScreenIsCentered() {
    #expect(TranscriptAlignment.anchor(isEmpty: true, wide: true, showsStatusCard: true) == .center)
    #expect(TranscriptAlignment.anchor(isEmpty: true, wide: false, showsStatusCard: true) == .top)
    #expect(TranscriptAlignment.anchor(isEmpty: true, wide: true, showsStatusCard: false) == .top)
    #expect(TranscriptAlignment.anchor(isEmpty: false, wide: true, showsStatusCard: true) == .bottom)
  }

  #if canImport(AppKit)
  /// Where a full-width control ends up on a page `width` wide.
  private func frame(at width: CGFloat, _ screen: (ProbeBox) -> some View) -> CGRect {
    let box = ProbeBox()
    let host = NSHostingView(rootView: screen(box).frame(width: width, height: 100))
    host.frame = CGRect(x: 0, y: 0, width: width, height: 100)
    host.layoutSubtreeIfNeeded()
    return box.frame
  }

  @Test func formsAndPagesAreCappedAndCentered() {
    for width: CGFloat in [820, 1180, 1376] {
      let page = frame(at: width) { box in Probe(box: box) { Color.red }.readableWidth() }
      #expect(page.width == 720 && abs(page.midX - width / 2) < 1, "\(page) at \(width)")
      let form = frame(at: width) { box in Probe(box: box) { Color.red }.readableWidth(WeaveSize.readableForm) }
      #expect(form.width == 560 && abs(form.midX - width / 2) < 1, "\(form) at \(width)")
    }
    #expect(frame(at: 393) { box in Probe(box: box) { Color.red }.readableWidth() }.width == 393, "A phone is unchanged")
  }

  @Test func theCapIsOffInsideASheet() {
    let sheet = frame(at: 900) { box in
      Probe(box: box) { Color.red }.readableWidth().environment(\.capsReadableWidth, false)
    }
    #expect(sheet.width == 900)
  }

  @Test func theGlassTitleStopsAtItsLimitAndAShortOneKeepsItsWidth() {
    let long = String(repeating: "Release checklist ", count: 12)
    let link = TitleCapsuleLink(hint: "Opens the coordinator", identifier: "kind") {}
    func width(_ title: TitleCapsule<EmptyView>) -> CGFloat {
      NSHostingController(rootView: title).sizeThatFits(in: CGSize(width: 1200, height: 60)).width
    }
    #expect(width(TitleCapsule(title: long, action: {})) <= 420)
    #expect(width(TitleCapsule(title: long, subtitle: "Thread in docs", subtitleLink: link, action: {})) <= 420)
    #expect(width(TitleCapsule(title: "Docs", action: {})) < 200, "A short title must not grow to the limit")
    #expect(width(TitleCapsule(title: long, isPlain: true, action: {})) > 420, "Plain text beside the sidebar keeps the header's room")
  }

  /// The leftmost drawn column of a long sent message.
  private func bubbleStart(in column: CGFloat) throws -> CGFloat {
    let bubble = MessageBubble(String(repeating: "Check the release build again. ", count: 20))
    let renderer = ImageRenderer(content: bubble.frame(width: column).environment(\.colorScheme, .light))
    let image = try #require(renderer.cgImage)
    var alpha = [UInt8](repeating: 0, count: image.width * image.height)
    let drawn = alpha.withUnsafeMutableBytes { buffer -> Bool in
      guard let context = CGContext(data: buffer.baseAddress, width: image.width, height: image.height, bitsPerComponent: 8, bytesPerRow: image.width, space: CGColorSpaceCreateDeviceGray(), bitmapInfo: CGImageAlphaInfo.alphaOnly.rawValue) else { return false }
      context.draw(image, in: CGRect(x: 0, y: 0, width: image.width, height: image.height))
      return true
    }
    try #require(drawn)
    let start = (0..<image.width).first { x in (0..<image.height).contains { alpha[$0 * image.width + x] > 0 } }
    return CGFloat(try #require(start)) * column / CGFloat(image.width)
  }

  @Test func sentMessagesStopAtTheBubbleWidth() throws {
    let wide = try bubbleStart(in: 720)
    #expect(wide >= 159 && wide < 200, "starts at \(wide)")
    let phone = try bubbleStart(in: 361)
    #expect(phone >= 55 && phone < 100, "starts at \(phone)")
  }
  #endif
}

#if canImport(AppKit)
@MainActor private final class ProbeBox {
  var frame: CGRect = .zero
}

/// Records where its content is placed.
private struct Probe: Layout {
  let box: ProbeBox

  func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
    subviews.first?.sizeThatFits(proposal) ?? .zero
  }

  func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
    MainActor.assumeIsolated { box.frame = bounds }
    subviews.first?.place(at: bounds.origin, proposal: proposal)
  }
}
#endif
