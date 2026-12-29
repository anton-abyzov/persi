import Foundation
import SWCWatchCore
import WatchConnectivity

extension SystemSpeaker {
  /// Fetches the computer's voice over the watch's session with the iPhone.
  static func overPhone() -> SystemSpeaker {
    SystemSpeaker(isReachable: { WCSession.default.isReachable }, receive: receive)
  }

  private nonisolated static func receive(_ request: Data) async -> Data {
    await withCheckedContinuation { continuation in
      WCSession.default.sendMessageData(request) { continuation.resume(returning: $0) }
        errorHandler: { _ in continuation.resume(returning: Data()) }
    }
  }
}

/// Sample data's speaker: says nothing and, when `holds`, never finishes, so
/// the Talking screen can be captured.
final class SilentSpeaker: Speaking {
  var onFinish: (() -> Void)?
  var onStop: (() -> Void)?
  let holds: Bool
  private var pending: Task<Void, Never>?

  init(holds: Bool) { self.holds = holds }

  func speak(_ text: String, rate: SpeechRate) {
    pending?.cancel()
    guard !holds else { return }
    pending = Task { [weak self] in
      try? await Task.sleep(for: .seconds(2))
      guard !Task.isCancelled else { return }
      self?.onFinish?()
    }
  }

  func stop() {
    pending?.cancel()
    pending = nil
  }
}
