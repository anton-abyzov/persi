import SwiftUI

/// The message composer: a glass capsule with attach, a growing text field, mic
/// and send. With nothing to send the mic is the main control, where send
/// sits once there is text. While a run is active and the field is empty,
/// that place holds stop; typing turns it into send, which queues the message.
/// A suggested next prompt shows as a chip above it while the field is empty
/// and idle.
public struct ComposerBar: View {
  @Binding var text: String
  let selection: Binding<TextSelection?>?
  let isRunning: Bool
  let placeholder: String?
  let blockedReason: String?
  let hasAttachments: Bool
  let suggestion: String?
  let focus: FocusState<Bool>.Binding?
  let hardwareKeyboard: Bool
  let onSend: () -> Void
  let onStop: (() -> Void)?
  let onAttach: (() -> Void)?
  let onMic: (() -> Void)?
  let isDictating: Bool
  private var attachmentControl: AnyView?
  private var talk: (isTalking: Bool, action: () -> Void)?
  let onAcceptSuggestion: ((String) -> Void)?

  @FocusState private var ownFocus: Bool
  /// Dictation began with the mic as the main control. It stays there until
  /// dictation stops, so the button to stop it never moves under the finger.
  @State private var micHeld = false
  @Environment(\.verticalSizeClass) private var verticalSizeClass

  /// - Parameters:
  ///   - placeholder: Overrides "Message…" (idle) and "Queue a message…" (running).
  ///   - blockedReason: When set, sending is off and this line shows above the
  ///     composer. Typing and dictating stay on: the draft is kept, and turning
  ///     the field off while a connection flickers closed the keyboard and cut
  ///     keyboard dictation off mid-sentence.
  ///   - hasAttachments: Something to send even with no text.
  ///   - suggestion: A predicted next prompt, offered while the field is empty.
  ///   - focus: Lets the caller move focus into the field.
  ///   - hardwareKeyboard: One is attached, so focusing the field raises no
  ///     software keyboard.
  ///   - onStop: Hides the stop button when nil.
  ///   - onAttach: Hides the attach button when nil.
  ///   - onMic: Hides the mic button when nil.
  ///   - selection: The field's cursor, so dictation can write at it.
  ///   - isDictating: The mic is listening; it stays shown, filled, to stop it.
  ///   - onAcceptSuggestion: Fills the draft with the suggestion; hides it when nil.
  public init(
    text: Binding<String>,
    selection: Binding<TextSelection?>? = nil,
    isRunning: Bool = false,
    placeholder: String? = nil,
    blockedReason: String? = nil,
    hasAttachments: Bool = false,
    suggestion: String? = nil,
    focus: FocusState<Bool>.Binding? = nil,
    hardwareKeyboard: Bool = false,
    onSend: @escaping () -> Void,
    onStop: (() -> Void)? = nil,
    onAttach: (() -> Void)? = nil,
    onMic: (() -> Void)? = nil,
    isDictating: Bool = false,
    onAcceptSuggestion: ((String) -> Void)? = nil
  ) {
    self._text = text
    self.selection = selection
    self.isRunning = isRunning
    self.placeholder = placeholder
    self.blockedReason = blockedReason
    self.hasAttachments = hasAttachments
    self.suggestion = suggestion
    self.focus = focus
    self.hardwareKeyboard = hardwareKeyboard
    self.onSend = onSend
    self.onStop = onStop
    self.onAttach = onAttach
    self.onMic = onMic
    self.isDictating = isDictating
    self.onAcceptSuggestion = onAcceptSuggestion
  }

  /// Places a feature-owned attachment control at the actual composer anchor.
  /// Its menus and pickers must be attached here, not to the enclosing screen.
  public func attachmentControl<Control: View>(@ViewBuilder _ control: () -> Control) -> Self {
    var copy = self
    copy.attachmentControl = AnyView(control())
    return copy
  }

  /// A live Talk button beside the mic (1719): one tap starts a conversation,
  /// a second ends it. Dictation writes into the message; Talk speaks with Persi.
  /// Hidden when `action` is nil.
  public func talkControl(isTalking: Bool, action: (() -> Void)?) -> Self {
    var copy = self
    copy.talk = action.map { (isTalking, $0) }
    return copy
  }

  /// The stop square is a small solid shape; at the default scale it reads
  /// as a dot, so it is drawn larger than the other composer glyphs.
  static let stopGlyphScale: CGFloat = 0.55

  /// Command+Return belongs to the composer being typed in. A wide screen
  /// shows the coordinator's composer beside the thread's, and the system
  /// gives a shortcut both claim to the first one, whichever has focus.
  static func sendShortcut(focused: Bool) -> KeyboardShortcut? {
    focused ? KeyboardShortcut(.return, modifiers: .command) : nil
  }

  private var isBlocked: Bool { blockedReason != nil }
  private var isEmpty: Bool { text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && !hasAttachments }
  private var canSend: Bool { !isEmpty && !isBlocked }
  private var showsStop: Bool { isRunning && isEmpty && onStop != nil }
  /// The mic stands where send does while there is nothing to send.
  /// A dictation that began there keeps it, even if a reply starts meanwhile.
  private var micIsMain: Bool { onMic != nil && (micHeld || (isEmpty && !showsStop)) }
  private var shownSuggestion: String? {
    guard onAcceptSuggestion != nil, isEmpty, !isRunning, !isBlocked else { return nil }
    return suggestion
  }

  public var body: some View {
    VStack(alignment: .leading, spacing: WeaveSpacing.s2) {
      if let blockedReason {
        Label(blockedReason, systemImage: "exclamationmark.circle")
          .font(.weave(.callout))
          .foregroundStyle(Color.weave.muted)
          .contentTransition(.identity)
          .padding(.horizontal, WeaveSpacing.s4)
          .transition(.opacity)
      }
      if let shownSuggestion, let onAcceptSuggestion {
        Button {
          onAcceptSuggestion(shownSuggestion)
          // The next tap is Send; the keyboard comes up only if asked for.
          if hardwareKeyboard { (focus ?? $ownFocus).wrappedValue = true }
        } label: {
          Label(shownSuggestion, systemImage: "arrow.turn.down.right")
            .font(.weave(.callout))
            .foregroundStyle(Color.weave.ink)
            .lineLimit(2)
            .multilineTextAlignment(.leading)
            .padding(.horizontal, WeaveSpacing.s3)
            .padding(.vertical, WeaveSpacing.s2)
            .background(Color.weave.sunken, in: Capsule())
            .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .frame(minHeight: WeaveSize.minTap)
        .padding(.horizontal, WeaveSpacing.s2)
        .accessibilityLabel("Suggested prompt: \(shownSuggestion)")
        .accessibilityHint("Fills the message")
        .accessibilityIdentifier("composer.suggestion")
        .transition(.opacity)
      }
      HStack(alignment: .bottom, spacing: WeaveSpacing.s2) {
        if let attachmentControl {
          attachmentControl
            .frame(width: WeaveSize.innerControl, height: WeaveSize.innerControl)
            .disabled(isBlocked)
        } else if let onAttach {
          WeaveIconButton("plus", label: "Attach", style: .sunken, size: WeaveSize.innerControl, action: onAttach)
            .frame(width: WeaveSize.innerControl, height: WeaveSize.innerControl)
            .disabled(isBlocked)
        }
        let prompt = placeholder ?? (isRunning ? "Queue a message…" : "Message…")
        field(prompt)
          .font(.weave(.body))
          .foregroundStyle(Color.weave.ink)
          // Landscape phones have little height; a 6-line field would hide the transcript.
          .lineLimit(1...(verticalSizeClass == .compact ? 3 : 6))
          .focused(focus ?? $ownFocus)
          // Only a hardware keyboard reports key presses: its Return sends
          // and Shift+Return adds a line. The software Return adds a line.
          .onKeyPress(.return, phases: .down) { press in
            // Caps Lock and the number pad are modifiers too, but not chords.
            let chord = press.modifiers.intersection([.shift, .control, .option, .command])
            // While this field has focus, Send carries the Command+Return shortcut; it is away while the mic holds its slot.
            guard chord.isEmpty || (chord == .command && micIsMain) else { return .ignored }
            if canSend { onSend() }
            return .handled
          }
          .onKeyPress(.escape, phases: .down) { _ in
            (focus ?? $ownFocus).wrappedValue = false
            return .handled
          }
          .padding(.vertical, 7)
          .padding(.leading, onAttach == nil && attachmentControl == nil ? WeaveSpacing.s2 : 0)
          .frame(minHeight: WeaveSize.innerControl)
          .accessibilityLabel("Message")
        if let talk {
          WeaveIconButton(talk.isTalking ? "waveform.circle.fill" : "waveform", label: talk.isTalking ? "End live talk" : "Talk live with Persi", style: talk.isTalking ? .filled : .sunken, size: WeaveSize.innerControl, action: talk.action)
            .frame(width: WeaveSize.innerControl, height: WeaveSize.innerControl)
            .accessibilityIdentifier("composer.talk")
        }
        // Always offered, so a message can be dictated in parts: new words go
        // in at the cursor and never replace what is already written.
        if let onMic, !micIsMain {
          WeaveIconButton(isDictating ? "mic.fill" : "mic", label: isDictating ? "Stop dictation" : "Dictate", style: isDictating ? .filled : .sunken, size: WeaveSize.innerControl, action: onMic)
            .symbolEffect(.pulse, isActive: isDictating)
            .frame(width: WeaveSize.innerControl, height: WeaveSize.innerControl)
            .accessibilityIdentifier("composer.mic")
        }
        if let onMic, micIsMain {
          // Drawn at the full 44 pt target in a slot as wide; its height
          // reaches into the capsule's own padding.
          WeaveIconButton(isDictating ? "mic.fill" : "mic", label: isDictating ? "Stop dictation" : "Dictate", style: .filled, size: WeaveSize.minTap, action: onMic)
            .symbolEffect(.pulse, isActive: isDictating)
            .frame(width: WeaveSize.minTap, height: WeaveSize.innerControl)
            .accessibilityIdentifier("composer.mic")
            .transition(.scale.combined(with: .opacity))
        } else {
          trailingButton
            .frame(width: WeaveSize.innerControl, height: WeaveSize.innerControl)
        }
      }
      .padding(WeaveSpacing.s2)
      .frame(minHeight: WeaveSize.composer)
      .weaveGlass(in: RoundedRectangle(cornerRadius: WeaveSize.composer / 2, style: .continuous))
      .contentShape(RoundedRectangle(cornerRadius: WeaveSize.composer / 2, style: .continuous))
      .onTapGesture { (focus ?? $ownFocus).wrappedValue = true }
      // The whole capsule is the field's touch target; the identifier lets UI
      // tests measure it instead of the field's text line.
      .accessibilityElement(children: .contain)
      .accessibilityIdentifier("composer")
    }
    .onChange(of: isDictating) { _, listening in micHeld = listening && micIsMain }
    .animation(.easeOut(duration: 0.15), value: showsStop)
    .animation(.easeOut(duration: 0.15), value: micIsMain)
    .animation(.easeOut(duration: 0.15), value: blockedReason)
    .animation(.easeOut(duration: 0.15), value: shownSuggestion)
  }

  @ViewBuilder private func field(_ prompt: String) -> some View {
    if let selection {
      TextField(prompt, text: $text, selection: selection, prompt: Text.weavePlaceholder(prompt), axis: .vertical)
        // Dictation rewrites the draft from outside the field; a cursor left
        // past the new end must not outlive it.
        .onChange(of: text) { _, now in
          guard case let .selection(range)? = selection.wrappedValue?.indices, range.upperBound > now.endIndex else { return }
          selection.wrappedValue = nil
        }
    } else {
      TextField(prompt, text: $text, prompt: Text.weavePlaceholder(prompt), axis: .vertical)
    }
  }

  @ViewBuilder private var trailingButton: some View {
    if showsStop, let onStop {
      // A bare square reads as "stop recording" beside a dictation keyboard;
      // the turning ring ties it to the agent's reply that is still running.
      WeaveIconButton("stop.fill", label: "Stop reply", style: .sunken, size: WeaveSize.innerControl, glyphScale: Self.stopGlyphScale, action: onStop)
        .overlay { RunningRing(diameter: WeaveSize.innerControl) }
        .accessibilityHint("Stops the agent's current turn")
        .disabled(isBlocked)
        .transition(.scale.combined(with: .opacity))
    } else {
      WeaveIconButton("arrow.up", label: isRunning ? "Queue message" : "Send", style: .filled, size: WeaveSize.innerControl) {
        if canSend { onSend() }
      }
      .disabled(!canSend)
      .keyboardShortcut(Self.sendShortcut(focused: (focus ?? $ownFocus).wrappedValue))
      .transition(.scale.combined(with: .opacity))
    }
  }
}

#Preview("Light") {
  ComposerBarPreview().weavePreview(.light)
}

#Preview("Dark") {
  ComposerBarPreview().weavePreview(.dark)
}

private struct ComposerBarPreview: View {
  @State private var empty = ""
  @State private var draft = "Ship the release after checks pass"
  @State private var long = "First line of a longer message\nSecond line\nThird line"

  var body: some View {
    VStack(spacing: WeaveSpacing.s6) {
      ComposerBar(text: $empty, onSend: {}, onAttach: {}, onMic: {})
      ComposerBar(text: $draft, onSend: {}, onAttach: {}, onMic: {})
      ComposerBar(text: $draft, onSend: {})
      ComposerBar(text: $empty, isRunning: true, onSend: {}, onStop: {}, onAttach: {})
      ComposerBar(text: $draft, isRunning: true, onSend: {}, onStop: {})
      ComposerBar(text: $long, onSend: {}, onAttach: {})
      ComposerBar(text: $empty, suggestion: "Run the tests and open a PR", onSend: {}, onAcceptSuggestion: { empty = $0 })
      ComposerBar(text: $empty, blockedReason: "M4 is offline. Messages send when it reconnects.", onSend: {})
    }
  }
}

/// A partial iris ring that turns around the stop button while a run is
/// working; with Reduce Motion it stays still.
private struct RunningRing: View {
  let diameter: CGFloat
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @State private var turning = false

  var body: some View {
    Circle()
      .trim(from: 0, to: 0.28)
      .stroke(Color.weave.iris, style: StrokeStyle(lineWidth: 2, lineCap: .round))
      .frame(width: diameter, height: diameter)
      .rotationEffect(.degrees(turning ? 360 : 0))
      .animation(reduceMotion ? nil : .linear(duration: 1.1).repeatForever(autoreverses: false), value: turning)
      .onAppear { turning = true }
      .allowsHitTesting(false)
      .accessibilityHidden(true)
  }
}
