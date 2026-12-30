import Testing
import Foundation
@testable import SWCFeatures

@MainActor
private final class FakeResponder: DeviceResponder {
  var unavailableReason: String?
  var requests: [String] = []
  var resets = 0
  var fail = false
  var suspended = false
  var continuation: CheckedContinuation<String, Never>?

  func reply(to prompt: String) async throws -> String {
    requests.append(prompt)
    if fail { throw CancellationError() }
    if suspended { return await withCheckedContinuation { continuation = $0 } }
    return "Local reply"
  }

  func reset() { resets += 1 }
}

@Suite @MainActor
struct DeviceChatTests {
  private func settle(_ chat: DeviceChat) async throws {
    for _ in 0..<200 where chat.pending != nil { try await Task.sleep(for: .milliseconds(5)) }
    try #require(chat.pending == nil)
  }

  @Test func noMachineOrNetworkDependency() async throws {
    let fake = FakeResponder()
    let chat = DeviceChat(fake)
    fake.unavailableReason = "Downloading"
    chat.draft = "Hello"
    chat.send()
    #expect(chat.unavailable == "Downloading")
    #expect(fake.requests.isEmpty)
    fake.unavailableReason = nil
    fake.fail = true
    chat.send()
    try await settle(chat)
    #expect(chat.problem != nil && chat.draft == "Hello")
    fake.fail = false
    chat.send()
    chat.send()
    try await settle(chat)
    #expect(fake.requests == ["Hello", "Hello"])
    #expect(chat.turns.first?.answer == "Local reply")
    #expect(chat.draft.isEmpty && chat.problem == nil)
    chat.clear()
    #expect(chat.turns.isEmpty && fake.resets == 1)
  }

  @Test func cancelledReplyCannotReplaceNewChat() async throws {
    let fake = FakeResponder()
    fake.suspended = true
    let chat = DeviceChat(fake)
    chat.draft = "First"
    chat.send()
    for _ in 0..<200 where fake.continuation == nil { try await Task.sleep(for: .milliseconds(5)) }
    let reply = try #require(fake.continuation)
    chat.stop()
    #expect(chat.draft == "First")
    chat.clear()
    fake.suspended = false
    chat.draft = "Second"
    chat.send()
    reply.resume(returning: "Old reply")
    try await settle(chat)
    #expect(chat.turns.map(\.question) == ["Second"])
  }
}

extension DeviceChatTests {
  @Test(.enabled(if: ProcessInfo.processInfo.environment["PERSI_TEST_LOCAL_MODEL"] == "1"))
  func realOnDeviceReply() async throws {
    if #available(macOS 26, *) {
      let model = AppleResponder()
      try #require(model.unavailableReason == nil)
      let first = try await model.reply(to: "Name the capital of France. One word.")
      #expect(first.localizedCaseInsensitiveContains("Paris"))
      let followUp = try await model.reply(to: "What country was my question about? One word.")
      #expect(followUp.localizedCaseInsensitiveContains("France"))
      model.reset()
    }
  }
}
