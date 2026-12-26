import SwiftUI
import SWCSync
import Weave

/// Read the current provider plan without moving the conversation underneath.
struct ProviderChecklistSheet: View {
  let session: ChatSession
  @Environment(\.dismiss) private var dismiss

  var body: some View {
    NavigationStack {
      List {
        if let plan = session.plan {
          Section {
            ForEach(session.checklist) { step in
              HStack(alignment: .firstTextBaseline, spacing: WeaveSpacing.s3) {
                WeaveProgressGlyph(state: step.status.progressState)
                  .alignmentGuide(.firstTextBaseline) { $0[VerticalAlignment.center] + 5 }
                Text(step.text)
                  .weaveFont(.body, weight: step.status == .running ? .semibold : .regular)
                  .fixedSize(horizontal: false, vertical: true)
              }
              .accessibilityElement(children: .combine)
              .accessibilityIdentifier("checklist.step.\(step.id)")
            }
          } header: {
            Text("\(plan.completed) of \(plan.total) done")
          }
        } else {
          Text("No current checklist")
        }
      }
      .navigationTitle("Provider checklist")
      #if os(iOS)
      .navigationBarTitleDisplayMode(.inline)
      .keepChecklistDismissalVisible()
      #endif
      .toolbar {
        ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } }
      }
    }
  }
}

#if os(iOS)
private extension View {
  /// On the folded Duo scrolling to the last step can hide the only Done button.
  @ViewBuilder
  func keepChecklistDismissalVisible() -> some View {
    #if compiler(>=6.4)
    if #available(iOS 27, *) {
      self.toolbarMinimizationBehavior(.never, for: .navigationBar)
    } else {
      self
    }
    #else
    self
    #endif
  }
}
#endif
