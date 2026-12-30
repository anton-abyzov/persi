import FoundationModels
import SwiftUI
import Weave

extension EnvironmentValues {
  @Entry var showDeviceChat: Binding<Bool>? = nil
}

struct DeviceChatButton: View {
  @Environment(\.showDeviceChat) private var show

  var body: some View {
    #if os(iOS)
    if let show {
      WeaveButton("Chat on this device", kind: .secondary, fullWidth: true) { show.wrappedValue = true }
        .accessibilityIdentifier("deviceChat.open")
    }
    #endif
  }
}

@MainActor
protocol DeviceResponder {
  var unavailableReason: String? { get }
  func reply(to prompt: String) async throws -> String
  func reset()
}

@available(macOS 26, *)
@MainActor
final class AppleResponder: DeviceResponder {
  private let model = SystemLanguageModel.default
  private var history: Transcript?

  var unavailableReason: String? {
    switch model.availability {
    case .available: return nil
    case .unavailable(.deviceNotEligible): return "This device doesn’t support Apple Intelligence."
    case .unavailable(.appleIntelligenceNotEnabled): return "Turn on Apple Intelligence in Settings to chat on this device."
    case .unavailable(.modelNotReady): return "The model isn’t ready. Connect to Wi-Fi and let Apple Intelligence finish downloading."
    default: return "Apple Intelligence is unavailable right now."
    }
  }

  func reset() { history = nil }

  func reply(to prompt: String) async throws -> String {
    // Commit only completed turns. A stopped request must never enter the next prompt.
    let session = history.map { LanguageModelSession(model: model, transcript: $0) }
      ?? LanguageModelSession(model: model, instructions: """
      Help with writing, summaries and questions. You run on this device with no tools,
      internet, project files or access to computers. Never claim to perform actions.
      """)
    let response = try await session.respond(to: prompt)
    try Task.checkCancellation()
    history = session.transcript
    return response.content
  }
}

@Observable @MainActor
final class DeviceChat {
  struct Turn: Identifiable {
    let id = UUID()
    let question: String
    let answer: String
  }

  private let responder: any DeviceResponder
  private(set) var turns: [Turn] = []
  private(set) var pending: String?
  private(set) var problem: String?
  private(set) var unavailable: String?
  private var task: Task<Void, Never>?
  var draft = ""

  init(_ responder: any DeviceResponder) {
    self.responder = responder
    refresh()
  }

  func refresh() { unavailable = responder.unavailableReason }

  func send() {
    refresh()
    let question = draft.trimmingCharacters(in: .whitespacesAndNewlines)
    guard unavailable == nil, pending == nil, !question.isEmpty else { return }
    pending = question
    problem = nil
    task = Task {
      do {
        try Task.checkCancellation()
        let answer = try await responder.reply(to: question)
        try Task.checkCancellation()
        turns.append(Turn(question: question, answer: answer))
        draft = ""
      } catch {
        guard !Task.isCancelled else { return }
        problem = Self.message(for: error)
        refresh()
      }
      pending = nil
      task = nil
    }
  }

  private static func message(for error: Error) -> String {
    if #available(macOS 26, *), let failure = error as? LanguageModelSession.GenerationError {
      switch failure {
      case .exceededContextWindowSize: return "This chat is full. Copy anything you need, then clear the chat or shorten your question."
      case .guardrailViolation, .refusal: return "The model couldn’t answer that. Try a different question."
      case .unsupportedLanguageOrLocale: return "Try a language supported by Apple Intelligence."
      default: break
      }
    }
    return "Couldn’t finish the reply. Your question is still here."
  }

  func stop() {
    task?.cancel()
    task = nil
    pending = nil
  }

  func clear() {
    stop()
    turns.removeAll()
    draft = ""
    problem = nil
    responder.reset()
  }
}

struct DeviceChatView: View {
  var body: some View {
    if #available(macOS 26, *) { LocalConversation() }
  }
}

@available(macOS 26, *)
private struct LocalConversation: View {
  @Environment(\.dismiss) private var dismiss
  @Environment(\.scenePhase) private var phase
  @State private var chat = DeviceChat(AppleResponder())
  @State private var clearing = false

  var body: some View {
    NavigationStack {
      ScrollViewReader { proxy in
        ScrollView {
          VStack(alignment: .leading, spacing: 18) {
            Label("Apple Intelligence · On device", systemImage: "iphone")
              .font(.headline)
            Text("Ask a question or paste text to summarize. This chat can’t access your computers or files. Closing it clears the conversation.")
              .font(.subheadline).foregroundStyle(.secondary)
            ForEach(chat.turns) { turn in
              question(turn.question)
              Text(turn.answer).textSelection(.enabled)
            }
            if let pending = chat.pending {
              question(pending)
              ProgressView("Thinking…")
            }
            if let reason = chat.unavailable {
              Text(reason)
              Button("Check again") { chat.refresh() }
            } else if let problem = chat.problem {
              Text(problem).foregroundStyle(.secondary)
            }
            Color.clear.frame(height: 1).id("end")
          }
          .frame(maxWidth: .infinity, alignment: .leading)
          .padding()
        }
        .scrollDismissesKeyboard(.interactively)
        .onChange(of: chat.pending) { _, _ in proxy.scrollTo("end") }
      }
      .navigationTitle("Chat on this device")
      .toolbar {
        ToolbarItem(placement: .cancellationAction) {
          Button("Close") { dismiss() }
        }
        ToolbarItem(placement: .primaryAction) {
          Button("Clear", systemImage: "trash") { clearing = true }
            .disabled(chat.turns.isEmpty && chat.draft.isEmpty)
        }
      }
      .confirmationDialog("Clear this conversation?", isPresented: $clearing) {
        Button("Clear chat and draft", role: .destructive) { chat.clear() }
      }
      .safeAreaInset(edge: .bottom) {
        HStack {
          TextField("Ask on this device", text: $chat.draft, axis: .vertical)
            .lineLimit(1...5).textFieldStyle(.roundedBorder)
            .disabled(chat.pending != nil || chat.unavailable != nil)
          if chat.pending != nil {
            Button("Stop") { chat.stop() }
          } else {
            Button("Send") { chat.send() }
              .disabled(chat.unavailable != nil || chat.draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
          }
        }
        .padding().background(.bar)
      }
    }
    .onChange(of: phase) { _, value in if value == .active { chat.refresh() } }
    .onDisappear { chat.clear() }
  }

  private func question(_ text: String) -> some View {
    Text(text).textSelection(.enabled).padding(12)
      .background(.tint.opacity(0.12), in: RoundedRectangle(cornerRadius: 16))
      .frame(maxWidth: .infinity, alignment: .trailing)
  }
}
