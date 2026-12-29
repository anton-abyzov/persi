import XCTest

/// Real hinge folds on the iPhone Duo simulator. The test cannot fold the
/// device itself, so it writes the pose it wants into the folder named by
/// `SWC_DUO_FOLD_SIGNAL` and `Tools/duo-fold-test.sh` applies it with the
/// fold helper. Without that variable the test skips.
@MainActor
final class DuoFoldUITests: SWCUITestCase {
  private var signal: URL?

  override func setUp() async throws {
    try await super.setUp()
    guard let path = ProcessInfo.processInfo.environment["SWC_DUO_FOLD_SIGNAL"], !path.isEmpty else {
      throw XCTSkip("Run through Tools/duo-fold-test.sh on the Duo simulator")
    }
    signal = URL(fileURLWithPath: path)
  }

  func testFoldAndUnfoldKeepDraftScrollAndAccessibility() throws {
    launch(fixture: "long")
    try pose("closed")
    let input = field("Message")
    waitForHittable(input)
    tap(input)
    input.typeText("Unsent fold draft")
    // Avoid both ends. The top and bottom can survive a fold even if
    // the app forgets the message the reader was looking at.
    for _ in 0..<4 { app.swipeDown(velocity: .fast) }
    settle()
    let first = app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH %@", "Check-in 1:")).firstMatch
    if onScreen(first) {
      app.swipeUp(velocity: .slow)
      settle()
    }
    let anchor = try visibleCheckIn()
    XCTAssertFalse(onScreen(first), "Exercise a reading position inside history")
    attachScreenshot("Folded before unfolding")

    for (target, expanded) in [("open", true), ("closed", false)] {
      try pose(target)
      waitForHittable(input)
      XCTAssertEqual(input.value as? String, "Unsent fold draft", "Draft lost after \(target)")
      XCTAssertTrue(waitUntil { self.onScreen(self.app.staticTexts[anchor]) },
                    "Scroll position lost after \(target): \(anchor) is off screen")
      XCTAssertFalse(button("Close menu").exists, "A modal drawer covers the chat after \(target)")
      if expanded {
        waitForHittable(button("Search projects and threads"), "Sidebar not reachable after unfolding")
      } else {
        waitForHittable(button("Menu"), "Menu not reachable after folding")
      }
      attachScreenshot("After \(target)")
    }
  }

  /// A reader who looked back and then returned to the newest line is at the
  /// bottom again. A fold must keep that line above the composer.
  func testFoldKeepsTheNewestLineAfterReturningToTheBottom() throws {
    launch(fixture: "long")
    try pose("closed")
    waitForHittable(field("Message"))
    let toLatest = button("Scroll to latest")
    for _ in 0..<2 { app.swipeDown(velocity: .fast) }
    XCTAssertTrue(waitUntil { toLatest.exists }, "Scrolling back did not leave the bottom")
    for _ in 0..<8 where toLatest.exists { app.swipeUp(velocity: .fast); settle() }
    XCTAssertFalse(toLatest.exists, "Could not return to the newest line by hand")
    // The line resting just above the composer is the one the reader is on.
    let composerTop = field("Message").frame.minY
    let lines = app.staticTexts.allElementsBoundByIndex.filter {
      onScreen($0) && !$0.label.isEmpty && $0.frame.maxY < composerTop && $0.frame.minY > sceneBounds.minY + 120
    }
    let lowest = try XCTUnwrap(lines.max { $0.frame.maxY < $1.frame.maxY }?.label, "No line above the composer")
    let kept = app.staticTexts.matching(NSPredicate(format: "label == %@", lowest))
    for target in ["open", "closed"] {
      try pose(target)
      XCTAssertTrue(waitUntil { kept.allElementsBoundByIndex.contains { self.onScreen($0) } },
                    "The newest line left the screen after \(target): \(lowest)")
      XCTAssertFalse(toLatest.exists, "The reader was moved off the bottom after \(target)")
      attachScreenshot("Bottom kept after \(target)")
    }
  }

  /// The checklist can be far outside the visible transcript. Reading it
  /// should leave the pending decision in place when the sheet closes.
  func testFoldKeepsTheChecklistAfterTappingProgress() throws {
    launch(route: "thread", extra: ["-SWCLongChecklist"])
    try pose("closed")
    visibleControl(button("Approve"))
    let progress = visibleControl(button("Provider checklist, 3 of 5 done"))
    progress.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap()
    let step = app.descendants(matching: .any).matching(identifier: "checklist.step.r4").firstMatch
    let done = button("Done")
    for target in ["initial", "open", "closed"] {
      if target != "initial" { try pose(target) }
      waitForHittable(done)
      XCTAssertTrue(waitUntil {
        self.onScreen(step) && step.frame.minY >= done.frame.maxY &&
          self.sceneBounds.contains(step.frame) && step.label.contains("Running") &&
          step.label.contains("Publish to npm with the next tag")
      }, "The chosen checklist must stay readable after \(target)")
      attachScreenshot("Checklist after \(target)")
    }
    tap(done)
    waitForGone(done)
    settle()
    let approve = visibleControl(button("Approve"))
    visibleControl(button("Deny"))
    attachScreenshot("Back at the pending decision")
    approve.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap()
    waitFor(app.staticTexts["Answered"])
  }

  func testFoldAndUnfoldKeepTheSelectedThread() throws {
    launch(fixture: "default", route: "thread")
    try pose("closed")
    waitForHittable(field("Message"))
    let title = try XCTUnwrap(headerTitle(), "No thread title in the header")
    for target in ["open", "closed"] {
      try pose(target)
      waitForHittable(field("Message"))
      // Folded the title is a capsule button; beside the list it is plain text.
      let shown = app.descendants(matching: .any).matching(NSPredicate(format: "label == %@ OR label BEGINSWITH %@", title, "\(title),"))
      XCTAssertTrue(waitUntil { shown.allElementsBoundByIndex.contains { self.onScreen($0) && $0.frame.minY < self.sceneBounds.minY + 120 } },
                    "Selected thread \(title) is not the open chat after \(target)")
    }
  }

  /// A fold moves the coordinator between the main stack and the column. A
  /// keyboard the person opened goes with it; one that was down stays down.
  func testFoldKeepsTheCoordinatorsKeyboardAsThePersonLeftIt() throws {
    launch(coordinatorBeside: true)
    try pose("closed")
    let input = field("Message")
    waitForHittable(input)
    for target in ["open", "closed"] {
      try pose(target)
      XCTAssertFalse(app.keyboards.firstMatch.exists, "The keyboard came up by itself after \(target)")
    }
    tap(input)
    XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: timeout), "Keyboard did not appear")
    for target in ["open", "closed"] {
      try pose(target)
      XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: timeout), "The keyboard the person opened was lost after \(target)")
    }
  }

  // MARK: Helpers

  /// Asks the host script for a pose and waits until the scene has it.
  private func pose(_ name: String) throws {
    let signal = try XCTUnwrap(signal)
    let before = sceneBounds.size
    let request = signal.appendingPathComponent("request")
    try name.write(to: request, atomically: true, encoding: .utf8)
    XCTAssertTrue(waitUntil(timeout: 60) { !FileManager.default.fileExists(atPath: request.path) },
                  "Host did not apply pose \(name)")
    let wantsWide = name == "open"
    let applied = waitUntil(timeout: 30) {
      let size = self.sceneBounds.size
      return wantsWide ? size.width >= Self.sidebarBreakpoint : size.width < 600
    }
    XCTAssertTrue(applied, "Scene did not change for \(name): was \(before), now \(sceneBounds.size)")
    settle(1.5)
  }

  private func onScreen(_ element: XCUIElement) -> Bool {
    guard element.exists else { return false }
    let frame = element.frame
    return !frame.isEmpty && sceneBounds.contains(CGPoint(x: frame.midX, y: frame.midY))
  }

  private func visibleCheckIn() throws -> String {
    let texts = app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH %@", "Check-in")).allElementsBoundByIndex
    let visible = texts.filter { onScreen($0) && $0.frame.minY > sceneBounds.minY + 120 }
    let anchor = try XCTUnwrap(visible.first?.label, "No check-in message on screen after scrolling")
    XCTAssertFalse(visible.contains { $0.label.hasPrefix("Check-in 60") }, "Still at the bottom; scrolling did not move")
    return anchor
  }

  /// The fixture opens a known thread. Read its own button, not a
  /// machine label or a project row that also contains a comma.
  private func headerTitle() -> String? {
    let title = button("Release 3.1 checklist")
    guard onScreen(title), title.frame.minY < sceneBounds.minY + 120 else { return nil }
    return title.label
  }
}
