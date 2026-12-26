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
      #endif
      .toolbar {
        ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } }
      }
    }
  }
}
