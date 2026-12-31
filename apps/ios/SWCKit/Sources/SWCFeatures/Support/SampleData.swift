import SwiftUI
import SWCSync
import Weave

/// Sample data someone can explore before pairing a machine, for example App
/// Review. It runs on its own model, so nothing in it reaches real machines.
struct SampleDataMode: Sendable {
  /// The screens show sample data right now.
  var isActive = false
  var enter: @MainActor @Sendable () -> Void = {}
  var exit: @MainActor @Sendable () -> Void = {}

  /// Whether Settings leaves out the rows and lines that name a voice or
  /// dictation service. Sample mode and the store screenshots do; real
  /// machines (nil) and the sample data with real provider names never do.
  static func hidesServices(in scenario: FixtureScenario?) -> Bool {
    scenario.map { !$0.usesProviders } ?? false
  }

  /// The line under Dictation in Settings.
  static func dictationFooter(noun: String, hidesServices: Bool) -> String {
    let keyboard = hidesServices ? "Keyboard dictation works too." : "Keyboard dictation, Wispr Flow included, works too."
    return "Tap the mic in any chat. Words appear in the message unsent. Recognition stays on this \(noun) when your language allows. \(keyboard)"
  }
}

extension AppModel {
  /// See `SampleDataMode.hidesServices(in:)`.
  var hidesServices: Bool { SampleDataMode.hidesServices(in: (engine as? FixtureEngine)?.scenario) }
}

private nonisolated struct SampleDataModeKey: EnvironmentKey {
  static let defaultValue = SampleDataMode()
}

extension EnvironmentValues {
  nonisolated var sampleData: SampleDataMode {
    get { self[SampleDataModeKey.self] }
    set { self[SampleDataModeKey.self] = newValue }
  }
}

/// Stays above every screen while sample data is showing.
struct SampleDataBar: View {
  let onExit: () -> Void

  var body: some View {
    HStack(spacing: WeaveSpacing.s2) {
      Image(systemName: "sparkles")
        .font(.system(size: 13, weight: .semibold))
        .accessibilityHidden(true)
      Text("Sample data")
        .font(.weave(.callout, weight: .semibold))
        .lineLimit(1)
      Spacer(minLength: WeaveSpacing.s2)
      Button(action: onExit) {
        Text("Exit")
          .font(.weave(.callout, weight: .semibold))
          .lineLimit(1)
          .padding(.horizontal, WeaveSpacing.s3)
          .frame(minWidth: WeaveSize.minTap, minHeight: WeaveSize.minTap)
          .contentShape(Rectangle())
      }
      .buttonStyle(PressableStyle())
      .accessibilityLabel("Exit sample data")
      .accessibilityHint("Goes back to connecting your computer")
    }
    .foregroundStyle(Color.weave.irisStrong)
    .padding(.leading, WeaveSpacing.gutter)
    .padding(.trailing, WeaveSpacing.s2)
    .frame(minHeight: WeaveSize.minTap)
    .background(Color.weave.irisTint.ignoresSafeArea(edges: .top))
    .dynamicTypeSize(...DynamicTypeSize.accessibility1)
  }
}
