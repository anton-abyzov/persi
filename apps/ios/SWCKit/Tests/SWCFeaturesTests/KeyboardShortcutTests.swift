#if canImport(AppKit)
import AppKit
#endif
import SwiftUI
import SWCSync
import Testing
@testable import SWCFeatures
@testable import Weave

/// Command+Return with a hardware keyboard, where a coordinator and a thread
/// each show a composer.
@MainActor
@Suite("Composer send shortcut")
struct ComposerShortcutTests {
  @Test func onlyAFocusedComposerClaimsCommandReturn() {
    #expect(ComposerBar.sendShortcut(focused: true) == KeyboardShortcut(.return, modifiers: .command))
    #expect(ComposerBar.sendShortcut(focused: false) == nil)
  }

  #if canImport(AppKit)
  /// Two composers side by side, each with a draft, in a window that takes keys.
  @Test(.enabled(if: KeyWindow.canShow)) func commandReturnSendsOnlyTheFocusedDraft() async throws {
    let drafts = Drafts()
    let window = KeyWindow.showing(TwoComposers(drafts: drafts))
    defer { window.close() }

    try window.press("\r", keyCode: 36, .command)
    #expect(drafts.sent == [], "With no composer focused nothing is sent")
    for (index, name) in ["coordinator", "thread"].enumerated() {
      drafts.focused = index
      try await settle { drafts.typingIn == index && window.firstResponder is NSText }
      drafts.sent = []
      try window.press("\r", keyCode: 36, .command)
      #expect(drafts.sent == [name])
    }
  }

  /// Lets focus reach the window, for at most two seconds.
  private func settle(_ done: () -> Bool) async throws {
    for _ in 0..<100 {
      try await Task.sleep(for: .milliseconds(20))
      if done() { return }
    }
  }
  #endif
}

#if canImport(AppKit)
@MainActor
@Suite("Wide column shortcuts")
struct ColumnShortcutTests {
  private func model() -> AppModel {
    let engine = FixtureEngine(scenario: .default)
    engine.latency = .zero
    engine.streamDelay = .zero
    return AppModel(engine: engine)
  }

  /// Runs `body` with the column shown, and puts the saved choices back.
  /// Nothing here awaits, so no other test sees them changed.
  private func withRouter(_ router: AppRouter = AppRouter(), coordinatorBeside: Bool, _ body: (AppRouter) throws -> Void) rethrows {
    let saved = (router.showsCoordinatorBeside, router.isSidebarCollapsed, router.isDetailCollapsed)
    defer {
      router.showsCoordinatorBeside = saved.0
      router.isSidebarCollapsed = saved.1
      router.isDetailCollapsed = saved.2
    }
    router.showsCoordinatorBeside = coordinatorBeside
    router.isSidebarCollapsed = false
    router.isDetailCollapsed = false
    try body(router)
  }

  @Test(.enabled(if: KeyWindow.canShow), arguments: [true, false])
  func controlCommandSHidesTheColumnAndBringsItBack(coordinatorBeside: Bool) throws {
    let model = model()
    try withRouter(coordinatorBeside: coordinatorBeside) { router in
      #expect((router.besideCoordinator(in: model) != nil) == coordinatorBeside)
      let header = KeyWindow.showing(ColumnHeader { EmptyView() } modeTrailing: { EmptyView() }.environment(model).environment(router))
      defer { header.close() }
      try header.press("s", keyCode: 1, [.control, .command])
      #expect(router.isSidebarCollapsed)

      let menu = KeyWindow.showing(MenuButton().environment(\.isWideLayout, true).environment(router))
      defer { menu.close() }
      try menu.press("s", keyCode: 1, [.control, .command])
      #expect(!router.isSidebarCollapsed)
    }
  }

  /// Settings opens from the whole app, whatever the column holds.
  @Test(.enabled(if: KeyWindow.canShow), arguments: [true, false], [true, false])
  func commandCommaOpensSettings(coordinatorBeside: Bool, columnHidden: Bool) throws {
    let model = model()
    let router = AppBootstrap.router(for: model)
    defer { AppBootstrap.release(model) }
    try withRouter(router, coordinatorBeside: coordinatorBeside) { router in
      router.isSidebarCollapsed = columnHidden
      #expect((router.besideCoordinator(in: model) != nil) == coordinatorBeside)
      let app = KeyWindow.showing(RootView(model: model))
      defer { app.close() }
      #expect(router.sheet == nil)
      try app.press(",", keyCode: 43, .command)
      #expect(router.sheet == .globalSettings)
      router.sheet = nil
    }
  }

  /// The list also shows as the threads pane beside a coordinator, so a second
  /// Settings shortcut on it would compete with the app's own.
  @Test(.enabled(if: KeyWindow.canShow)) func theListAddsNoSecondSettingsShortcut() throws {
    let model = model()
    try withRouter(coordinatorBeside: false) { router in
      let list = KeyWindow.showing(SidebarView().environment(model).environment(router))
      defer { list.close() }
      try list.press(",", keyCode: 43, .command)
      #expect(router.sheet == nil)
    }
  }
}

@MainActor @Observable private final class Drafts {
  /// The composer to focus, and the one the window has focused.
  var focused: Int?
  var typingIn: Int?
  var sent: [String] = []
}

private final class KeyWindow: NSWindow {
  override var isKeyWindow: Bool { true }
  override var canBecomeKey: Bool { true }

  /// False with no window server to talk to (a login over SSH, a background
  /// job), where these tests skip instead of failing.
  nonisolated static var canShow: Bool { CGSessionCopyCurrentDictionary() != nil }

  static func showing(_ content: some View) -> KeyWindow {
    let window = KeyWindow(contentRect: CGRect(x: 0, y: 0, width: 900, height: 600), styleMask: [.titled], backing: .buffered, defer: false)
    window.isReleasedWhenClosed = false
    let host = NSHostingView(rootView: content)
    window.contentView = host
    host.layoutSubtreeIfNeeded()
    return window
  }

  /// A key as the system sends it: shortcuts first, then the focused view.
  func press(_ key: String, keyCode: UInt16, _ modifiers: NSEvent.ModifierFlags) throws {
    let event = try #require(NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: modifiers, timestamp: 0, windowNumber: windowNumber, context: nil, characters: key, charactersIgnoringModifiers: key, isARepeat: false, keyCode: keyCode))
    if !performKeyEquivalent(with: event) { sendEvent(event) }
  }
}

private struct TwoComposers: View {
  let drafts: Drafts
  @State private var coordinator = "For the coordinator"
  @State private var thread = "For the thread"
  @FocusState private var coordinatorFocused: Bool
  @FocusState private var threadFocused: Bool

  var body: some View {
    HStack {
      ComposerBar(text: $coordinator, focus: $coordinatorFocused, onSend: { drafts.sent.append("coordinator") }, onMic: {})
      ComposerBar(text: $thread, focus: $threadFocused, onSend: { drafts.sent.append("thread") }, onMic: {})
    }
    .onChange(of: drafts.focused) { _, now in
      coordinatorFocused = now == 0
      threadFocused = now == 1
    }
    .onChange(of: coordinatorFocused) { _, now in if now { drafts.typingIn = 0 } }
    .onChange(of: threadFocused) { _, now in if now { drafts.typingIn = 1 } }
  }
}
#endif
