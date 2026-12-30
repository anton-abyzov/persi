import SwiftUI
import SWCSync
import SWCVoice

/// The question before a person's voice first goes to OpenAI (2128). A Talk
/// button asks it before the turn begins, so no microphone, Live Activity or
/// engine hold exists while it is open. Siri, CarPlay, the talk link and a
/// locked phone cannot ask: they run built-in until it is answered here.
extension VoiceTalk {
  /// Whether this tap should ask first: never answered, and the turn would run
  /// on GPT-Live as far as the app knows.
  func asksFirst(_ model: AppModel) -> Bool {
    guard settings.liveConsent == nil, !isRunning, !isLocked(), !model.hidesServices else { return false }
    return settings.engine == .gptLive || (!settings.engineChosen && settings.gptLiveReady)
  }

  /// A tap on a Talk button, which owns `asking` and its alert.
  func tap(model: AppModel, asking: Binding<Bool>) {
    if !asking.wrappedValue, asksFirst(model) {
      asking.wrappedValue = true
      return
    }
    // A tap that lands while `asking` is true proves the alert is not on
    // screen: run the turn, so Talk is never dead.
    asking.wrappedValue = false
    Task { await talk(model: model) }
  }

  /// Saves the answer and runs the turn that was asked for, unless another
  /// entry started one meanwhile.
  func answerConsent(_ allowed: Bool, model: AppModel) async {
    allowLive(allowed)
    guard !isRunning else { return }
    await talk(model: model)
  }
}

/// The alert for one Talk button.
struct TalkConsent: ViewModifier {
  let model: AppModel
  @Binding var asking: Bool

  func body(content: Content) -> some View {
    content
      .alert(VoiceSettings.consentTitle, isPresented: $asking) {
        Button("Allow") { answer(true) }
        Button("Keep it off", role: .cancel) { answer(false) }
      } message: {
        Text(VoiceSettings.consentMessage())
      }
      .task(id: model.aide?.machineOnline) { await VoiceTalk.shared.learnLive(model) }
  }

  private func answer(_ allowed: Bool) {
    Task { await VoiceTalk.shared.answerConsent(allowed, model: model) }
  }
}
