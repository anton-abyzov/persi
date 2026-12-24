import Foundation
import Testing
import SWCSync
@testable import SWCFeatures

/// Read first, type on intent: when the composer may take the keyboard.
@Suite struct ComposerFocusPolicyTests {
  @Test(arguments: [
    // reason, conversation empty, wide, hardware keyboard, granted
    (ComposerFocusReason.newChat, Bool?.some(true), false, false, true),
    (.newChat, false, false, false, false),  // Persi with history
    (.newChat, nil, false, false, false),    // history not known yet
    (.newChat, true, true, false, false),    // unfolded Duo in landscape
    (.newChat, false, true, true, true),
    (.threadLine, true, true, false, false),
    (.threadLine, false, true, true, true),
  ])
  func aRequestIsGrantedOnlyOnIntent(reason: ComposerFocusReason, isEmpty: Bool?, wide: Bool, hardware: Bool, granted: Bool) {
    #expect(ComposerFocusPolicy.grants(reason, isEmpty: isEmpty, wide: wide, hardwareKeyboard: hardware) == granted)
  }

  /// A dictation keyboard leaves for its own app for a moment; that return
  /// must find the keyboard still up. So must a return to a draft.
  @Test func onlyALongAbsenceWithNothingTypedReturnsToReading() {
    #expect(ComposerFocusPolicy.resignsOnReturn(away: 61, hasDraft: false, hardwareKeyboard: false))
    #expect(!ComposerFocusPolicy.resignsOnReturn(away: 5, hasDraft: false, hardwareKeyboard: false))
    #expect(!ComposerFocusPolicy.resignsOnReturn(away: 600, hasDraft: true, hardwareKeyboard: false))
    #expect(!ComposerFocusPolicy.resignsOnReturn(away: 600, hasDraft: false, hardwareKeyboard: true))
  }

  @Test func aHardwareKeyboardFocusesTheOpenedPaneOnly() {
    #expect(!ComposerFocusPolicy.focusesOnOpen(hardwareKeyboard: false, inColumn: false, threadBeside: false))
    #expect(ComposerFocusPolicy.focusesOnOpen(hardwareKeyboard: true, inColumn: false, threadBeside: true))
    #expect(ComposerFocusPolicy.focusesOnOpen(hardwareKeyboard: true, inColumn: true, threadBeside: false))
    #expect(!ComposerFocusPolicy.focusesOnOpen(hardwareKeyboard: true, inColumn: true, threadBeside: true))
  }

  @Test @MainActor func aConversationIsEmptyOnlyOnceThatIsKnown() {
    let session = ChatSession(id: .aide(ProjectRef(environmentId: "m", projectId: "p")), title: "Persi", subtitle: "", machineLabel: "", machineOnline: true)
    #expect(session.isEmptyConversation == nil)
    session.isLoaded = true
    #expect(session.isEmptyConversation == true)
    session.loadError = "Could not load"
    #expect(session.isEmptyConversation == nil)
  }
}
