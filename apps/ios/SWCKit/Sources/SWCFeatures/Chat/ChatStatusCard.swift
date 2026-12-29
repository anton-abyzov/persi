import SwiftUI
import SWCSync
import Weave

/// What a chat shows in place of its messages: a machine that is out, messages
/// that did not load, or a machine waiting for its owner. Title, message and
/// buttons are one stack in one readable width. On a wide screen it is a card
/// the transcript centers in the space left; on a phone it hangs from the top.
struct ChatStatusCard<Content: View>: View {
  @Environment(\.isWideLayout) private var wide
  @ViewBuilder let content: Content

  var body: some View {
    VStack(spacing: WeaveSpacing.s3) { content }
      .frame(maxWidth: WeaveSize.readableMessage)
      .padding(wide ? WeaveSpacing.s6 : 0)
      .background {
        if wide {
          Color.clear.weavePanel(in: RoundedRectangle(cornerRadius: WeaveRadius.card, style: .continuous))
        }
      }
      .frame(maxWidth: .infinity)
      // The transcript's gutters already hold the card clear of the edges.
      .padding(.horizontal, wide ? 0 : WeaveSpacing.s6)
      .padding(.top, wide ? WeaveSpacing.s4 : WeaveSpacing.s8 * 3)
      .padding(.bottom, wide ? WeaveSpacing.s4 : 0)
  }
}

/// Where a transcript shorter than its screen rests.
enum TranscriptAlignment {
  static func anchor(isEmpty: Bool, wide: Bool, showsStatusCard: Bool) -> UnitPoint {
    guard isEmpty else { return .bottom }
    return wide && showsStatusCard ? .center : .top
  }
}

/// "Open Persi on m1 and type this code:" over the code, which copies on tap.
struct ApprovalCodeRow: View {
  let machine: MachineSummary
  let code: String

  var body: some View {
    VStack(spacing: WeaveSpacing.s1) {
      Text(machine.approvalInstruction)
        .weaveFont(.callout)
        .foregroundStyle(Color.weave.muted)
        .multilineTextAlignment(.center)
        .fixedSize(horizontal: false, vertical: true)
      Button { WeaveClipboard.copyAnnounced(code) } label: {
        HStack(spacing: WeaveSpacing.s2) {
          Text(code)
            .font(Font.weave(.display).monospaced())
            .tracking(4)
            .foregroundStyle(Color.weave.ink)
          Image(systemName: "doc.on.doc")
            .foregroundStyle(Color.weave.muted)
            .accessibilityHidden(true)
        }
      }
      .buttonStyle(.plain)
      .accessibilityLabel("\(machine.displayName) code \(code.map(String.init).joined(separator: " ")). Copy")
      .accessibilityIdentifier("chat.approval-code.\(machine.id)")
      if !machine.approvalReachable {
        Text(machine.approvalUnreachableNote)
          .weaveFont(.caption)
          .foregroundStyle(Color.weave.muted)
      }
    }
    .padding(.vertical, WeaveSpacing.s1)
  }
}

/// Other machines waiting for this phone, smaller than this chat's code so
/// it is clear which code goes where: "linux-mini  BWQ35F" per row (1406).
struct ApprovalOtherMachines: View {
  let machines: [MachineSummary]

  var body: some View {
    VStack(spacing: 0) {
      Text(MachineSummary.approvalOthersHeader)
        .weaveFont(.caption)
        .foregroundStyle(Color.weave.muted)
        .multilineTextAlignment(.center)
        .fixedSize(horizontal: false, vertical: true)
      ForEach(machines) { other in
        if let code = other.deviceApprovalCode {
          Button { WeaveClipboard.copyAnnounced(code) } label: {
            VStack(spacing: 2) {
              HStack(spacing: WeaveSpacing.s2) {
                Text(other.displayName)
                  .weaveFont(.callout)
                  .foregroundStyle(Color.weave.muted)
                Text(code)
                  .font(Font.weave(.headline).monospaced())
                  .tracking(2)
                  .foregroundStyle(other.approvalReachable ? Color.weave.ink : Color.weave.muted)
                Image(systemName: "doc.on.doc")
                  .font(.weave(.caption))
                  .foregroundStyle(Color.weave.muted)
                  .accessibilityHidden(true)
              }
              if !other.approvalReachable {
                Text(other.approvalUnreachableNote)
                  .weaveFont(.footnote)
                  .foregroundStyle(Color.weave.muted)
              }
            }
            .frame(maxWidth: .infinity, minHeight: WeaveSize.minTap)
            .contentShape(Rectangle())
          }
          .buttonStyle(.plain)
          .accessibilityLabel("\(other.displayName) code \(code.map(String.init).joined(separator: " ")). Copy\(other.approvalReachable ? "" : ". \(other.approvalUnreachableNote)")")
          .accessibilityIdentifier("chat.approval-code.\(other.id)")
        }
      }
    }
    .padding(.top, WeaveSpacing.s2)
  }
}
