import SwiftUI
import SWCSync
import Weave

/// A thread's state in a fixed column at the start of its row, in the
/// desktop's language: a speech bubble waits on you, a barred circle cannot
/// move, a check is finished. Rows never move for a status change.
struct ThreadStatusMark: View {
  let thread: ThreadSummary

  var body: some View {
    Group {
      switch Self.state(of: thread) {
      case .unknown: symbol("questionmark.circle", Color.weave.muted)
      case .offline: StatusDot(.offline)
      case .needsYou: symbol(Self.needsYouSymbol(thread), Color.weave.warn)
      case .failed: symbol("minus.circle", Color.weave.fail)
      case .working:
        ProgressView()
          .controlSize(.small)
          .tint(Color.weave.iris)
      case .waiting: symbol("hourglass", Color.weave.iris)
      case .stopped: symbol("stop.circle", Color.weave.muted)
      case .paused: symbol("pause.circle", Color.weave.muted)
      case .finished: symbol("checkmark", Color.weave.muted)
      case .resolved: symbol("checkmark.circle", Color.weave.muted)
      case .planned: StatusDot(.idle)
      }
    }
    .frame(width: 20, height: 20)
    .accessibilityHidden(true)
  }

  private func symbol(_ name: String, _ color: Color) -> some View {
    Image(systemName: name)
      .font(.system(size: 14, weight: .semibold))
      .foregroundStyle(color)
  }

  /// The desktop's states, with an unreachable machine's unknown drawn apart.
  enum State: Equatable {
    case unknown, offline, needsYou, failed, working, waiting, stopped, paused, finished, resolved, planned

    /// The status word, always one of the desktop's states.
    var label: String {
      switch self {
      case .unknown, .offline: CanonicalThreadState.unknown.label
      case .needsYou: CanonicalThreadState.needsYou.label
      case .failed: CanonicalThreadState.failed.label
      case .working: CanonicalThreadState.working.label
      case .waiting: CanonicalThreadState.waiting.label
      case .stopped: CanonicalThreadState.stopped.label
      case .paused: CanonicalThreadState.paused.label
      case .finished: CanonicalThreadState.finished.label
      case .resolved: CanonicalThreadState.resolved.label
      case .planned: CanonicalThreadState.planned.label
      }
    }
  }

  /// A raised hand waits for access to be allowed; a bubble waits for a reply or an approval.
  static func needsYouSymbol(_ thread: ThreadSummary) -> String {
    thread.asksForAccess ? "hand.raised" : "bubble.left.fill"
  }

  static func state(of thread: ThreadSummary) -> State {
    switch thread.state {
    // An offline machine's run state is out of date, so nothing else is claimed.
    case .unknown: thread.showsMachineOffline ? .offline : .unknown
    case .needsYou: .needsYou
    case .working: .working
    case .waiting: .waiting
    case .failed: .failed
    case .stopped: .stopped
    case .planned: .planned
    case .paused: .paused
    case .finished: .finished
    case .resolved: .resolved
    }
  }
}
