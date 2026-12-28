import Foundation
import SWCTransport
import SWCWire

/// Messages the machine may have without having said so.
///
/// Such a message is listed from the moment its answer is lost until the
/// machine answers for it, its chat shows it, or it is `sendAgeLimit` old. Sent
/// again before that, it goes under the same ids, which the machine runs once;
/// sent again while it is still on its way, it waits for how that ends. Nothing
/// another message does changes its entry. The machine keeps an id it rejected,
/// so a message it turned down after an unclear answer keeps failing until its
/// entry ends.
extension LiveEngine {
  /// How many of them a chat keeps, more only while all are on their way.
  /// Losing more answers than this within `sendAgeLimit` would take a chat
  /// nobody could follow anyway.
  static let unconfirmedLimit = 8

  /// A message that may be on the machine under `ids`.
  struct UnconfirmedSend {
    let words: String
    /// The photos' own ids, not their bytes.
    let images: [String]
    /// The same photos as the machine staged them.
    var attachments: [ChatAttachment] = []
    /// The command id also names the entry.
    let ids: (command: String, message: String)
    /// When its answer was lost.
    var at: ContinuousClock.Instant
    /// A send of it is on its way, and alone decides what becomes of it.
    var isOnItsWay = true
  }

  /// What a message is to the ones listed.
  enum UnconfirmedClaim {
    case new
    /// It goes under this one's ids. The entry is marked as on its way; the
    /// caller ends that with `settleUnconfirmed` or `keepUnconfirmed`.
    case again(UnconfirmedSend)
    /// The same message is on its way under this command id: see `awaitUnconfirmed`.
    case onItsWay(command: String)
  }

  /// The model does not count: the composer forgets a choice by itself, and the
  /// machine does not compare it when it gets a command again.
  func claimUnconfirmed(_ target: ChatTarget, words: String, images: [OutgoingMedia]) -> UnconfirmedClaim {
    pruneUnconfirmed(target)
    let entries = unconfirmedSends[target] ?? []
    let photos = images.map(\.id)
    let received = receivedMessages(target)
    // One on its way that the chat already shows stays listed for its own
    // send, but the same words are then a new message, as for an idle one.
    let same = entries.indices.filter {
      entries[$0].words == words && entries[$0].images == photos && !Self.shows(received, entries[$0])
    }
    guard let first = same.first else { return .new }
    guard let index = same.first(where: { !entries[$0].isOnItsWay }) else { return .onItsWay(command: entries[first].ids.command) }
    unconfirmedSends[target]?[index].isOnItsWay = true
    return .again(entries[index])
  }

  /// Returns when the send under `command` is accepted, and throws its error
  /// when it fails. Nothing suspends between the claim that named `command` and
  /// the wait being listed, so that send cannot end unnoticed. Whoever takes a
  /// wait off the list resumes it, which makes it exactly once.
  func awaitUnconfirmed(_ command: String) async throws {
    let id = UUID()
    try await withTaskCancellationHandler {
      try await withCheckedThrowingContinuation { unconfirmedWaits[command, default: [:]][id] = $0 }
    } onCancel: {
      // The message itself is still on its way.
      Task { @MainActor in unconfirmedWaits[command]?.removeValue(forKey: id)?.resume(throwing: SendFailure.mayHaveBeenSent) }
    }
  }

  /// Lists a first send that lost its answer, while it is still on its way.
  func addUnconfirmed(_ target: ChatTarget, _ entry: UnconfirmedSend) {
    var entries = unconfirmedSends[target] ?? []
    // One on its way must be there when it ends, so with only those the list
    // grows past its limit.
    while entries.count >= Self.unconfirmedLimit,
          let oldest = entries.indices.filter({ !entries[$0].isOnItsWay }).min(by: { entries[$0].at < entries[$1].at }) {
      entries.remove(at: oldest)
    }
    entries.append(entry)
    setUnconfirmed(target, entries)
  }

  /// The machine said what became of this command.
  func settleUnconfirmed(_ target: ChatTarget, command: String, _ result: Result<Void, any Error>) {
    setUnconfirmed(target, (unconfirmedSends[target] ?? []).filter { $0.ids.command != command })
    endUnconfirmedWaits(command, result)
  }

  /// The send ended with `error`, which does not say what became of this
  /// command: it waits for the next repeat. `lostAt` is when the send last lost
  /// a call's answer, and only that starts the entry's time over, from now:
  /// the person is told only now, and a send can stay open far longer than the
  /// limit while the app is in the background. An unclear
  /// answer such as `operation_failed` does not: the machine may have recorded
  /// a rejection under these ids, which would then block the message for as
  /// long as the person keeps trying.
  func keepUnconfirmed(_ target: ChatTarget, command: String, lostAt: ContinuousClock.Instant?, _ error: any Error) {
    if let index = unconfirmedSends[target]?.firstIndex(where: { $0.ids.command == command }) {
      unconfirmedSends[target]?[index].isOnItsWay = false
      if lostAt != nil { unconfirmedSends[target]?[index].at = options.now() }
    }
    endUnconfirmedWaits(command, .failure(error))
  }

  private func endUnconfirmedWaits(_ command: String, _ result: Result<Void, any Error>) {
    for wait in (unconfirmedWaits.removeValue(forKey: command) ?? [:]).values { wait.resume(with: result) }
  }

  /// Drops the messages that are too old or in the loaded chat.
  private func pruneUnconfirmed(_ target: ChatTarget) {
    guard let entries = unconfirmedSends[target] else { return }
    let received = receivedMessages(target)
    setUnconfirmed(target, entries.filter { entry in
      if entry.isOnItsWay { return true }
      guard options.now() - entry.at < options.sendAgeLimit else { return false }
      return !Self.shows(received, entry)
    })
  }

  /// The ids of the person's messages in the loaded chat.
  private func receivedMessages(_ target: ChatTarget) -> [String] {
    (controllers[target]?.projection.map(TranscriptMapper.receivedUserMessages) ?? []).map(\.messageId)
  }

  /// A coordinator's message id ends in the command id, or with photos has it
  /// before a fingerprint of the message.
  private static func shows(_ received: [String], _ entry: UnconfirmedSend) -> Bool {
    let command = entry.ids.command
    return received.contains { $0 == entry.ids.message || $0.hasSuffix(command) || $0.contains(":\(command):") }
  }

  private func setUnconfirmed(_ target: ChatTarget, _ entries: [UnconfirmedSend]) {
    unconfirmedSends[target] = entries.isEmpty ? nil : entries
  }

  // MARK: - What an answer says

  /// Whether `error` says what became of a message sent under these ids, now or
  /// earlier. A refused or missing connection does not, and neither does a
  /// refusal the machine makes before it looks those ids up.
  /// Only answers known to come after the lookup count: any other, one a newer
  /// machine adds included, may hide a message that already ran.
  static func settlesSend(_ error: Error) -> Bool {
    guard case let SyncError.server(answer) = error else { return false }
    switch answer.kind {
    case let .projectWorkspace(code):
      // Paused, archived, moved, updating and every model or provider refusal
      // come first, and `operation_failed` can come from either side.
      return ["attachment_unavailable", "conflict"].contains(code)
    case .dispatch:
      // The innermost name is the reason. A plain dispatch error is the
      // thread's own refusal, whose cause is only a sentence.
      return [
        "OrchestratorDispatchError",
        "OrchestratorCommandRejectedError",
        "OrchestratorCommandPreviouslyRejectedError",
        "OrchestratorCommandIdConflictError",
        "OrchestratorSubagentThreadReadOnlyError",
        "OrchestratorThreadAboveModeLimitError",
        "OrchestratorTeamRulesRefusedError",
      ].contains(causeNames(answer).last)
    default:
      return false
    }
  }

  /// Whether the machine may have run a message and still answered this: it
  /// stores the message first, and what it does after that can fail.
  static func mayHaveRun(_ answer: ServerError) -> Bool {
    switch answer.kind {
    case .defect, .interrupted: true
    case let .projectWorkspace(code): code == "operation_failed"
    case .dispatch:
      // Anything but a refusal known to come before the message is stored.
      !settlesSend(SyncError.server(answer))
        && Set(causeNames(answer)).isDisjoint(with: ["ProjectWorkspaceError", "ServiceUpdateInProgressError", "AttachmentClaimError"])
    default: false
    }
  }

  /// One error covers every refusal of a thread message; the names under it,
  /// from the outside in, tell them apart.
  private static func causeNames(_ answer: ServerError) -> [String] {
    var names: [String] = []
    var cause = answer.raw["cause"]
    while case .object? = cause {
      names.append(cause?["name"]?.stringValue ?? "Error")
      cause = cause?["cause"]
    }
    return names
  }
}
