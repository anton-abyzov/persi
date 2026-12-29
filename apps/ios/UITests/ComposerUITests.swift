import XCTest

/// The composer's text line is shorter than 44 pt, so the whole capsule acts
/// as its touch target. This proves a tap outside the text line still focuses it.
@MainActor
final class ComposerUITests: SWCUITestCase {
  func testTapOnCapsuleEdgeFocusesTheField() {
    launch()
    waitForHome()
    let capsule = app.otherElements.matching(identifier: "composer").firstMatch
    XCTAssertTrue(capsule.waitForExistence(timeout: timeout), "Composer capsule not found")
    let field = composer
    XCTAssertTrue(field.waitForExistence(timeout: timeout), "Composer field not found")

    let outer = capsule.frame
    let inner = field.frame
    XCTAssertGreaterThanOrEqual(outer.height, 44, "Composer capsule is shorter than 44 pt")
    XCTAssertGreaterThan(inner.minY - outer.minY, 6, "No room above the text line to tap")

    // A point inside the capsule, above the text line, horizontally over the field.
    let point = CGPoint(x: inner.midX - outer.minX, y: (inner.minY - outer.minY) / 2)
    capsule.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: point.x, dy: point.y)).tap()

    XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: timeout), "Keyboard did not appear")
    app.typeText("Hello")
    XCTAssertEqual(field.value as? String, "Hello")
  }

  /// Read first: New chat on a Persi with history shows it with the keyboard
  /// down and the mic as the main control; in a conversation with nothing in
  /// it yet, the same tap is ready to type.
  func testNewChatRaisesTheKeyboardOnlyInAnEmptyConversation() {
    launch()
    waitForHome()
    openDrawer()
    tap(hittableButton("New chat"))
    waitForGone(button("Close menu"))
    // Longer than the wait for the drawer and for the history to load.
    settle(1.5)
    XCTAssertFalse(app.keyboards.firstMatch.exists, "New chat raised the keyboard over Persi's history")
    let mic = app.buttons["composer.mic"]
    XCTAssertTrue(mic.exists, "No mic with an empty draft")
    XCTAssertGreaterThanOrEqual(min(mic.frame.width, mic.frame.height), 44, "The main mic is smaller than 44 pt")
    XCTAssertFalse(button("Send").exists, "Send shows with nothing to send")
    attachScreenshot("New chat on history")
    tap(composer)
    XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: timeout), "A tap on the composer did not raise the keyboard")

    launch(extra: ["-SWCNewPersi"])
    waitForHome()
    openDrawer()
    tap(hittableButton("New chat"))
    XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: timeout), "New chat in an empty conversation should be ready to type")
    attachScreenshot("New chat, empty conversation")
  }

  /// Attach opens its choices without the keyboard, and a tap on the
  /// conversation puts a raised keyboard away.
  func testAttachLeavesTheKeyboardDownAndATapOnTheChatHidesIt() {
    launch()
    waitForHome()
    let field = composer
    XCTAssertTrue(field.waitForExistence(timeout: timeout), "Composer field not found")
    tap(button("Attach"))
    settle()
    XCTAssertFalse(app.keyboards.firstMatch.exists, "Attach raised the keyboard")
    attachScreenshot("Attach choices")
    if app.buttons["Cancel"].exists { app.buttons["Cancel"].tap() } else { app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.15)).tap() }
    settle()

    tap(field)
    XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: timeout), "Keyboard did not appear")
    let capsule = app.otherElements.matching(identifier: "composer").firstMatch
    // A point in the conversation, above the composer.
    capsule.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0)).withOffset(CGVector(dx: 0, dy: -120)).tap()
    waitForGone(app.keyboards.firstMatch, "A tap on the chat should hide the keyboard")
  }

  /// Search replaces the column and mounts its coordinator on the right.
  /// Type through the app so the test cannot refocus the field it expects.
  func testWideSearchKeepsHardwareKeyboardInput() throws {
    launch(route: "coordinator", coordinatorBeside: true, hardwareKeyboard: true)
    defer { XCUIDevice.shared.orientation = .portrait }
    try useWideScene()
    let panes = app.descendants(matching: .any).matching(identifier: "column.panes").firstMatch
    waitFor(panes, "The coordinator column should be available in the wide window")
    let search = button("Search projects and threads")
    waitFor(search)
    search.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.6)).tap()
    let query = field("Search projects and threads")
    waitFor(query)
    waitFor(composer)
    app.typeText("recipe")
    XCTAssertEqual(query.value as? String, "recipe")
    waitFor(button(startingWith: "Recipe app"))
    attachScreenshot("Search owns hardware input")
  }
}
