import XCTest

@MainActor
final class ThreadUITests: SWCUITestCase {
  func testApproveResolvesTheApprovalCard() throws {
    launch(route: "thread")
    let approve = visibleControl(button("Approve"))
    XCTAssertTrue(button(startingWith: "Release 3.1 checklist").exists, "The thread route should open the waiting thread")
    attachScreenshot("Approval pending")

    approve.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap()
    waitForGone(button("Approve"), "Approve should resolve the card")
    XCTAssertFalse(button("Deny").exists)
    waitFor(app.staticTexts["Answered"], "The resolved card should say it was answered")
    waitFor(element(containing: "Published"), "The run should continue with a reply")
    attachScreenshot("Approval resolved")
  }

  /// Initial loading must follow the bottom through late text measurements.
  /// Holding the first visible row too early can hide the decision headline.
  func testLargeTextApprovalStartsClearOfTheHeader() throws {
    launch(route: "thread", appearance: "dark", extra: [
      "-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXL"
    ])
    let approve = visibleControl(button("Approve"))
    let deny = visibleControl(button("Deny"))
    let title = app.staticTexts["Command approval on Office Mac"].firstMatch
    waitFor(title)
    let header = app.buttons["chat.kind"]
    waitFor(header)
    settle()
    XCTAssertGreaterThanOrEqual(title.frame.minY, header.frame.maxY)
    XCTAssertLessThanOrEqual(max(approve.frame.maxY, deny.frame.maxY), app.buttons["chat.model-picker"].frame.minY)
    attachScreenshot("Large text approval")
  }

  func testChecklistAtLargeTextKeepsThePendingDecision() {
    launch(route: "thread", appearance: "dark", extra: [
      "-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXL",
      "-UIAccessibilityReduceMotionEnabled", "YES"
    ])
    visibleControl(button("Approve"))
    let progress = visibleControl(button("Provider checklist, 3 of 5 done"))
    progress.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap()
    let done = button("Done")
    waitForHittable(done)
    // The same text can also exist in the transcript behind the sheet.
    let last = app.descendants(matching: .any).matching(identifier: "checklist.step.r5").firstMatch
    for _ in 0..<4 where !last.exists || !sceneBounds.contains(last.frame) {
      app.swipeUp()
      settle(0.4)
    }
    waitFor(last)
    attachScreenshot("Checklist at large text")
    XCTAssertTrue(sceneBounds.contains(last.frame), "Step \(last.frame) outside \(sceneBounds)")
    XCTAssertGreaterThanOrEqual(last.frame.minY, done.frame.maxY)
    XCTAssertTrue(last.label.contains("Open the release pull request") && last.label.contains("Not started"))
    tap(done)
    waitForGone(done)
    visibleControl(button("Approve"))
    visibleControl(button("Deny"))
  }

  /// A settled thought says how long it took, beside the thread's provider mark (0965 D-04, D-05).
  func testSettledThoughtShowsItsDuration() throws {
    for appearance in ["light", "dark"] {
      launch(route: "thread", appearance: appearance)
      visibleControl(button("Approve"))  // the transcript has loaded
      let thought = button("Thought for 14s")
      for _ in 0..<6 where !thought.isHittable { app.swipeDown() }
      XCTAssertTrue(thought.isHittable, "The settled thought should name its duration")
      attachScreenshot("Thought row, \(appearance)")
    }
  }

  func testSendingAddsTheMessageAndAReply() throws {
    launch(route: "thread")
    visibleControl(button("Approve"))
    let message = "Run the smoke tests again"

    tap(composer)
    composer.typeText(message)
    let send = hittableButton("Send")
    XCTAssertTrue(send.isEnabled, "Send should enable once there is text")
    send.tap()

    let sent = app.descendants(matching: .any).matching(identifier: "message.user")
      .containing(.staticText, identifier: message).firstMatch
    waitFor(sent, "The sent text should appear inside a user message")
    waitFor(element(containing: "fold that into the current work"), "A reply should stream in")
    XCTAssertEqual(composer.value as? String ?? "", composer.placeholderValue ?? "", "The composer should be empty after sending")
    attachScreenshot("Message sent")
  }

  func testRunningThreadQueuesAndStops() throws {
    launch(fixture: "running", route: "thread")
    let stop = hittableButton("Stop reply")
    waitFor(composer)
    XCTAssertEqual(composer.placeholderValue, "Queue a message…")
    attachScreenshot("Running")

    stop.tap()
    waitForGone(button("Stop reply"), "Stop should end the run")
    waitFor(element(containing: "Stopped"), "A stop notice should appear")
    XCTAssertTrue(waitUntil { self.composer.placeholderValue == "Message…" }, "The composer should leave queue mode: \(composer.placeholderValue ?? "nil")")
    XCTAssertTrue(button("Dictate").exists, "With nothing to send, the mic stands where Send was")
    attachScreenshot("Stopped")
  }
}
