import SwiftUI
import SWCSync
import SWCWire
import Weave

/// Isolates draft text, cursor selection, dictation, and attachment draft state
/// from `ChatScreen` so typing in the composer does not invalidate the
/// transcript `LazyVStack` or recompute folded rows on every keystroke.
struct ChatComposerControl: View {
  let target: ChatTarget
  let session: ChatSession
  let savingModel: Bool
  let placeholder: String
  let approvalComposerLine: String?
  let composerFocused: FocusState<Bool>.Binding
  let onSend: () -> Void
  let onStop: (() -> Void)?
  let onAddMedia: ([PickedMedia], Int, Int) -> Void

  @Environment(AppModel.self) private var model
  @Environment(AppRouter.self) private var router

  @State private var dictation = SpeechDictation()
  @State private var composerSelection: TextSelection?
  @AppStorage(AppDefaults.dictationLanguage) private var dictationLanguage = ""
  @State private var choosingAttachment = false
  @State private var showingMemo = false
  @State private var askingConsent = false

  private var draft: Binding<String> {
    Binding(
      get: { router.drafts[target] ?? "" },
      set: { router.drafts[target] = $0 }
    )
  }

  private var photosPending: Bool {
    router.pendingPhotoBatches[target, default: 0] > 0
  }

  private var pendingImages: [OutgoingMedia] {
    router.attachmentDrafts[target] ?? []
  }

  private var memoAction: (() -> Void)? {
    #if os(iOS)
    guard model.engine is LiveEngine else { return nil }
    return { dictation.stop(); showingMemo = true }
    #else
    return nil
    #endif
  }

  private var blockedReason: String? {
    if savingModel { return "Saving model…" }
    if session.machineOnline {
      return session.sendBlockedReason ?? (photosPending ? "Preparing attachments…" : nil)
    }
    if session.machineSettling { return "Connecting…" }
    return approvalComposerLine ?? "Machine unavailable. Your draft is kept."
  }

  var body: some View {
    VStack(spacing: WeaveSpacing.s2) {
      if let error = dictation.error {
        Banner(error, kind: .fail, onDismiss: { dictation.clearError() })
      }
      if !pendingImages.isEmpty || photosPending {
        ComposerAttachmentStrip(images: pendingImages, isLoading: photosPending) { image in
          router.attachmentDrafts[target]?.removeAll { $0.id == image.id }
        }
      }
      ComposerBar(
        text: draft,
        selection: $composerSelection,
        isRunning: session.showsRunning,
        placeholder: session.showsRunning ? nil : placeholder,
        blockedReason: blockedReason,
        hasAttachments: !pendingImages.isEmpty,
        // Set only from a thread's runs, so chats without runs offer none.
        suggestion: session.isStale ? nil : session.promptSuggestion,
        focus: composerFocused,
        hardwareKeyboard: HardwareKeyboard.shared.isConnected,
        onSend: {
          dictation.stop()
          onSend()
        },
        onStop: session.isStale ? nil : onStop,
        onMic: {
          dictation.toggle(
            language: dictationLanguage,
            draft: draft,
            cursor: DictationText.cursor(composerSelection, in: draft.wrappedValue)
          )
        },
        isDictating: dictation.isActive,
        onAcceptSuggestion: { draft.wrappedValue = $0 }
      )
      .talkControl(
        isTalking: VoiceTalk.shared.isRunning,
        action: model.aideEnabled ? {
          dictation.stop()
          VoiceTalk.shared.tap(model: model, asking: $askingConsent)
        } : nil
      )
      .attachmentControl {
        WeaveIconButton("plus", label: "Attach", style: .sunken, size: WeaveSize.innerControl) {
          choosingAttachment = true
        }
        .attachmentPickers(
          isChoosing: $choosingAttachment,
          remaining: MediaLimits.remaining(after: pendingImages.count),
          memo: memoAction,
          onFull: { session.lastError = MediaLimits.tooMany },
          onLoading: { loading in
            if loading { router.beginPhotoBatch(for: target) }
            else { router.finishPhotoBatch(for: target) }
          }
        ) { onAddMedia($0, $1, $2) }
        #if os(iOS)
        .sheet(isPresented: $showingMemo) {
          if let engine = model.engine as? LiveEngine {
            RecordedMemo(engine: engine, target: target) { words in
              draft.wrappedValue += (draft.wrappedValue.isEmpty ? "" : "\n") + words
            }
            .presentationSizing(.form)
          }
        }
        #endif
      }
      .modifier(TalkConsent(model: model, asking: $askingConsent))
    }
    .onDisappear { dictation.stop() }
  }
}
