import SwiftUI

private nonisolated struct CapsReadableWidthKey: EnvironmentKey {
  static let defaultValue = true
}

extension EnvironmentValues {
  /// False inside a sheet, which already has a readable width of its own.
  public nonisolated var capsReadableWidth: Bool {
    get { self[CapsReadableWidthKey.self] }
    set { self[CapsReadableWidthKey.self] = newValue }
  }
}

/// The space each side of a list needs so its rows stay within a readable
/// column while the list itself still fills, and scrolls across, its pane.
public nonisolated enum ReadableMargin {
  public static func side(available: CGFloat, maxWidth: CGFloat = WeaveSize.readableColumn) -> CGFloat {
    max(0, ((available - maxWidth) / 2).rounded(.down))
  }
}

extension View {
  /// Keeps content within `maxWidth` and centered once its pane is wider, so
  /// a row's title and value stay together on an iPad. Narrower panes and
  /// sheets are unchanged. Content narrower than the column keeps `alignment`
  /// inside it.
  public func readableWidth(_ maxWidth: CGFloat = WeaveSize.readableColumn, alignment: Alignment = .leading) -> some View {
    modifier(ReadableWidth(maxWidth: maxWidth, alignment: alignment))
  }

  /// The same cap for a `List`: margins around the rows, so a swipe beside
  /// them still scrolls.
  public func readableListMargins(_ maxWidth: CGFloat = WeaveSize.readableColumn) -> some View {
    modifier(ReadableListMargins(maxWidth: maxWidth))
  }

  /// The system's highlight under a trackpad or mouse pointer. Disabled
  /// controls get none. Touch is unchanged.
  public func pointerHighlight() -> some View {
    modifier(PointerHighlight())
  }
}

private struct ReadableWidth: ViewModifier {
  let maxWidth: CGFloat
  let alignment: Alignment
  @Environment(\.capsReadableWidth) private var caps

  func body(content: Content) -> some View {
    content
      .frame(maxWidth: caps ? maxWidth : .infinity, alignment: alignment)
      .frame(maxWidth: .infinity)
  }
}

private struct ReadableListMargins: ViewModifier {
  let maxWidth: CGFloat
  @Environment(\.capsReadableWidth) private var caps
  /// The list's own width, which its margins never change.
  @State private var available: CGFloat = 0
  private var side: CGFloat { caps ? ReadableMargin.side(available: available, maxWidth: maxWidth) : 0 }

  func body(content: Content) -> some View {
    content
      // nil keeps the list's own margins, so a phone's list is untouched.
      .contentMargins(.horizontal, side > 0 ? side : nil, for: .scrollContent)
      .onGeometryChange(for: CGFloat.self) { $0.size.width.rounded() } action: { available = $0 }
  }
}

private struct PointerHighlight: ViewModifier {
  @Environment(\.isEnabled) private var isEnabled

  func body(content: Content) -> some View {
    #if os(iOS)
    content.hoverEffect(.highlight, isEnabled: isEnabled)
    #else
    content
    #endif
  }
}

/// Offers its one subview at most `maxWidth` and takes the size it answers.
/// A flexible frame would grow a short title to the limit instead.
struct WidthLimit: Layout {
  /// nil passes the offer through.
  var maxWidth: CGFloat?

  private func size(_ proposal: ProposedViewSize, _ subviews: Subviews) -> (offer: ProposedViewSize, size: CGSize) {
    guard let view = subviews.first else { return (proposal, .zero) }
    guard let maxWidth else { return (proposal, view.sizeThatFits(proposal)) }
    var offer = proposal
    offer.width = proposal.width.map { min($0, maxWidth) }
    let size = view.sizeThatFits(offer)
    guard size.width > maxWidth, offer.width != maxWidth else { return (offer, size) }
    offer.width = maxWidth
    return (offer, view.sizeThatFits(offer))
  }

  func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
    size(proposal, subviews).size
  }

  func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
    subviews.first?.place(at: CGPoint(x: bounds.minX, y: bounds.minY), proposal: size(proposal, subviews).offer)
  }
}
