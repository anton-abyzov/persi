import XCTest

/// The Talk button starts a voice turn with Persi (1690 AC-01); the
/// `specwithcode://talk` link is covered by VoiceTalkTests. Sample data hears "What needs me?" and speaks silently,
/// so the turn runs on a simulator without a microphone.
@MainActor
final class TalkFlowTests: SWCUITestCase {
  /// The first Persi row's Talk button that is on screen (sample data may list more than one Persi).
  private var talk: XCUIElement {
    let all = app.buttons.matching(identifier: "drawer.percy.talk")
    return all.allElementsBoundByIndex.first(where: \.isHittable) ?? all.firstMatch
  }

  private func waitForValue(_ element: XCUIElement, in values: Set<String>, timeout: TimeInterval = 15) -> String? {
    var seen: String?
    _ = waitUntil(timeout: timeout) {
      let value = element.value as? String ?? ""
      if values.contains(value) { seen = value; return true }
      return false
    }
    return seen
  }

  func testTheTalkButtonRunsATurnWithPercy() throws {
    launch()
    waitForHome()
    try requireModalDrawer("its Persi row has no Talk button")
    openDrawer()
    XCTAssertTrue(waitUntil { self.talk.isHittable }, "The Persi row has no Talk button")
    attachScreenshot("Talk button")
    let button = talk
    button.tap()
    XCTAssertNotNil(waitForValue(button, in: ["Listening", "Thinking", "Talking"]), "The turn never started")
    attachScreenshot("Talk turn running")
    XCTAssertNotNil(waitForValue(button, in: [""], timeout: 30), "The turn never ended")
  }

  /// Sample data opened from the welcome screen runs its turn at a pace a
  /// person can watch, so the Live Activity is still there after going Home,
  /// and the turn ends by itself while the app is in the background.
  func testSampleDataFromTheWelcomeScreenRunsAWatchableTurn() throws {
    launch(fixture: "empty")
    tap(button("Explore with sample data"))
    waitForHome()
    try requireModalDrawer("its Persi row has no Talk button")
    openDrawer()
    XCTAssertTrue(waitUntil { self.talk.isHittable }, "The Persi row has no Talk button")
    let button = talk
    let started = Date()
    button.tap()
    XCTAssertNotNil(waitForValue(button, in: ["Listening"], timeout: 5), "The turn never started listening")
    // Still running well after the quick pace would have ended it.
    settle(3)
    XCTAssertNotEqual(button.value as? String ?? "", "", "The turn ended before a person could leave the app")
    attachScreenshot("Sample turn running")
    XCUIDevice.shared.press(.home)
    settle(2)
    let home = XCUIScreen.main.screenshot()
    let attachment = XCTAttachment(screenshot: home)
    attachment.name = "Home with the Live Activity"
    attachment.lifetime = .keepAlways
    add(attachment)
    // Long enough for the whole turn: 4 s listening, the reply, at most 12 s speaking.
    settle(22)
    app.activate()
    XCTAssertNotNil(waitForValue(talk, in: [""], timeout: 3), "The turn did not end while the app was in the background")
    XCTAssertGreaterThan(Date().timeIntervalSince(started), 9)
  }
}
