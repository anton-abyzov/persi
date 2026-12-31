import Testing
import Foundation
@testable import SWCFeatures

private struct Failure: Error {}

@MainActor
private final class FakeResponder: DeviceResponder {
  var unavailableReason: String?
  var requests: [String] = []
  var resets = 0
  var fail = false
  var suspended = false
  var continuations: [CheckedContinuation<String, Error>] = []

  func reply(to prompt: String) async throws -> String {
    requests.append(prompt)
    if fail { throw Failure() }
    if suspended { return try await withCheckedThrowingContinuation { continuations.append($0) } }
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

  private func requests(_ fake: FakeResponder, reach count: Int) async throws {
    for _ in 0..<200 where fake.continuations.count < count { try await Task.sleep(for: .milliseconds(5)) }
    try #require(fake.continuations.count == count)
  }

  /// A stopped request and a cleared one both finish late, one with a reply and
  /// one with an error, while a newer request is still waiting.
  @Test func staleReplyAndErrorCannotTouchNewRequest() async throws {
    let fake = FakeResponder()
    fake.suspended = true
    let chat = DeviceChat(fake)
    chat.draft = "First"
    chat.send()
    try await requests(fake, reach: 1)
    chat.stop()
    #expect(chat.draft == "First" && chat.pending == nil)
    chat.send()
    try await requests(fake, reach: 2)
    chat.clear()
    #expect(chat.pending == nil && chat.draft.isEmpty && fake.resets == 1)
    chat.draft = "Second"
    chat.send()
    try await requests(fake, reach: 3)
    fake.continuations[0].resume(returning: "Old reply")
    fake.continuations[1].resume(throwing: Failure())
    try await Task.sleep(for: .milliseconds(50))
    #expect(chat.pending == "Second" && chat.turns.isEmpty && chat.problem == nil)
    fake.continuations[2].resume(returning: "New reply")
    try await settle(chat)
    #expect(chat.turns.map(\.question) == ["Second"])
    #expect(chat.turns.map(\.answer) == ["New reply"])
    #expect(chat.draft.isEmpty && chat.problem == nil)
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
    } else {
      Issue.record("The on-device model needs macOS 26 or newer.")
    }
  }
}
