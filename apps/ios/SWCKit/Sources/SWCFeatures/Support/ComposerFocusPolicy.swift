import Foundation
import SWCSync

/// Why a chat's composer is asked to take focus.
nonisolated enum ComposerFocusReason: Hashable, Sendable {
  /// The "New chat" button.
  case newChat
  /// The "Thread in …" line of a thread beside its coordinator.
  case threadLine
}

/// A request for one chat's composer to take focus. The chat decides, since it
/// knows its width and whether the conversation has history.
nonisolated struct ComposerFocusRequest: Hashable, Sendable {
  let id = UUID()
  let target: ChatTarget
  let reason: ComposerFocusReason
  let made = Date()
}

/// The chat whose composer the person focused, and the pane it sat in. A fold
/// moves a coordinator between the main stack and the column; its focus goes along.
nonisolated struct KeyboardOwner: Hashable, Sendable {
  let target: ChatTarget
  let inColumn: Bool
}

/// Read first, type on intent: the software keyboard comes up after a gesture
/// that means "I want to type", never from navigation, launch, return or a
/// fold. With a hardware keyboard, focus costs no screen space and is given freely.
nonisolated enum ComposerFocusPolicy {
  /// A return after longer than this, with nothing typed, goes back to reading.
  /// Shorter trips keep the keyboard: a dictation keyboard switches to its own
  /// app for a moment to start the microphone.
  static let awayLimit: TimeInterval = 60
  /// How long a request stays good while its chat is not on screen yet.
  static let requestLife: TimeInterval = 3
  /// How long a chat that left the screen keeps the keyboard on offer to the
  /// pane a fold mounts in its place.
  static let handoffLife: Duration = .seconds(1)
  /// How long a request waits to learn whether the conversation has history.
  static let historyWait: Duration = .seconds(2)

  /// - Parameter isEmpty: nil while the conversation has not loaded.
  static func grants(_ reason: ComposerFocusReason, isEmpty: Bool?, wide: Bool, hardwareKeyboard: Bool) -> Bool {
    if hardwareKeyboard { return true }
    switch reason {
    case .newChat: return isEmpty == true && !wide
    case .threadLine: return false
    }
  }

  static func isFresh(_ request: ComposerFocusRequest, now: Date = Date()) -> Bool {
    now.timeIntervalSince(request.made) <= requestLife
  }

  /// A chat coming on screen takes focus only with a hardware keyboard. Of two
  /// panes, the one the person opened: the column's coordinator only while no
  /// thread is open beside it.
  static func focusesOnOpen(hardwareKeyboard: Bool, inColumn: Bool, threadBeside: Bool) -> Bool {
    hardwareKeyboard && !(inColumn && threadBeside)
  }

  /// Going to another screen puts every software keyboard away.
  static func resignsOnNavigation(hardwareKeyboard: Bool) -> Bool { !hardwareKeyboard }

  static func resignsOnReturn(away: TimeInterval, hasDraft: Bool, hardwareKeyboard: Bool, limit: TimeInterval = awayLimit) -> Bool {
    !hardwareKeyboard && !hasDraft && away > limit
  }

  /// Unplugging the keyboard would raise the software one over a chat that
  /// was only being read.
  static func resignsOnDisconnect(hasDraft: Bool) -> Bool { !hasDraft }
}
