import XCTest

@MainActor
final class ThreadListParityUITests: SWCUITestCase {
  func testRecentDateGroupsAndProviderLabels() throws { try verifyRecents(appearance: "light") }
  func testRecentDateGroupsDark() throws { try verifyRecents(appearance: "dark") }

  private func verifyRecents(appearance: String) throws {
    launch(fixture: "thread-lists", route: "drawer", appearance: appearance)
    waitFor(app.windows.firstMatch)
    try requireModalDrawer("its rows and headings differ from the drawer's date groups and provider labels")
    waitFor(text(startingWith: "Recents"))
    XCTAssertTrue(button(startingWith: "Release 3.1 checklist").label.contains("Claude Code · Opus 5.5"))
    XCTAssertTrue(button(startingWith: "Write handoff docs").label.contains("Codex · GPT-6.1 Sol"))
    // Scroll through the real drawer, retaining the same chronological order.
    for label in ["Today", "Yesterday", "Previous 7 days", "Previous 30 days", "Older"] {
      let heading = text(startingWith: label)
      for _ in 0..<5 where !heading.isHittable { app.swipeUp() }
      waitForHittable(heading)
      attachScreenshot("Recents-\(appearance)-\(label)")
    }
    XCTAssertFalse(text(startingWith: "Unknown").exists)
  }

  func testProjectGroupsAndModelBadgesLight() throws { try verifyProject(appearance: "light") }
  func testProjectGroupsAndModelBadgesDark() throws { try verifyProject(appearance: "dark") }

  /// The desktop's order (packages/shared/src/threadStatusGroups.json):
  /// Needs you, Failed, Working, Waiting, then Finished, with Resolved folded.
  private func verifyProject(appearance: String) throws {
    launch(fixture: "thread-lists", route: "overview", appearance: appearance)
    // Top of the list, no scrolling: Needs you, then Failed with the recent
    // failure as a row and the 12-day-old one behind "1 older".
    let needsYou = text(startingWith: "Needs you")
    let failed = text(startingWith: "Failed")
    waitForHittable(needsYou)
    waitForHittable(failed)
    XCTAssertLessThan(needsYou.frame.minY, failed.frame.minY, "Failed sits right below Needs you")
    let older = app.buttons["overview.failed-older"]
    waitForHittable(older)
    XCTAssertTrue(older.label.hasPrefix("1 older"), older.label)
    XCTAssertEqual(older.value as? String, "Collapsed")
    let lint = button(startingWith: "Fix lint errors")
    waitForHittable(lint)
    XCTAssertLessThan(failed.frame.minY, lint.frame.minY)
    XCTAssertLessThan(lint.frame.minY, older.frame.minY, "the line sits right under the recent failures")
    XCTAssertFalse(button(startingWith: "Investigate flaky").exists)
    XCTAssertFalse(text(startingWith: "Idle").exists)
    XCTAssertFalse(text(startingWith: "Offline").exists)
    XCTAssertTrue(button(startingWith: "Release 3.1 checklist").label.contains("Claude Code · Opus 5.5"))
    attachScreenshot("Project-groups-\(appearance)")

    // Opened in place: the older failure shows under the line.
    older.tap()
    let flaky = button(startingWith: "Investigate flaky")
    waitForHittable(flaky)
    XCTAssertLessThan(older.frame.minY, flaky.frame.minY)
    XCTAssertEqual(older.value as? String, "Expanded")
    attachScreenshot("Project-failed-\(appearance)")
    older.tap()
    waitForGone(flaky)

    // Then Working and Waiting, below Failed.
    let working = text(startingWith: "Working")
    for _ in 0..<4 where !working.isHittable { app.swipeUp() }
    waitForHittable(working)
    XCTAssertTrue(button(startingWith: "Write handoff docs").label.contains("Codex · GPT-6.1 Sol"))
    let waiting = text(startingWith: "Waiting")
    for _ in 0..<4 where !waiting.isHittable { app.swipeUp() }
    waitForHittable(waiting)
    XCTAssertLessThan(working.frame.minY, waiting.frame.minY)
    XCTAssertTrue(button(startingWith: "Fix ledger merge conflicts").label.contains("GitHub Copilot · Opus 5.5"))
    let finished = text(startingWith: "Finished")
    for _ in 0..<4 where !finished.isHittable { app.swipeUp() }
    waitForHittable(finished)
    let resolved = button(startingWith: "Resolved")
    for _ in 0..<4 where !resolved.isHittable { app.swipeUp() }
    waitForHittable(resolved)
    XCTAssertLessThan(finished.frame.minY, resolved.frame.minY)
    XCTAssertFalse(button(startingWith: "Draft changelog").exists, "Resolved starts folded")
    resolved.tap()
    let changelog = button(startingWith: "Draft changelog")
    waitFor(changelog)
    for _ in 0..<3 where !changelog.isHittable { app.swipeUp() }
    waitForHittable(changelog)
    // The end of the list, so the resolved row is not cut at the edge.
    app.swipeUp()
    waitForHittable(changelog)
    attachScreenshot("Project-resolved-\(appearance)")
    changelog.tap()
    waitForHittable(button("Thread actions"))
  }

  func testImportedSessionsReadCleanlyLight() throws { try verifyImported(appearance: "light") }
  func testImportedSessionsReadCleanlyDark() throws { try verifyImported(appearance: "dark") }

  /// A new install's first project: the thread its coordinator started is
  /// listed, and no imported session prints harness markup.
  private func verifyImported(appearance: String) throws {
    launch(fixture: "imported", route: "overview", appearance: appearance)
    waitFor(text(startingWith: "Finished"))
    XCTAssertTrue(button(startingWith: "In-progress tasks inventory").label.contains("Claude Code · Opus 5.5"))
    let resolved = button(startingWith: "Resolved")
    waitForHittable(resolved)
    resolved.tap()
    waitFor(button(startingWith: "Plan this week of workouts"))
    XCTAssertTrue(button(startingWith: "Initialize Git and add a README.").label.contains("Codex · GPT-5.5"))
    XCTAssertTrue(button(startingWith: "Imported session").exists)
    XCTAssertFalse(element(containing: "<environment_context>").exists)
    // One machine: no row spends a line on its name.
    XCTAssertFalse(element(containing: "Office Mac").exists)
    attachScreenshot("Imported-\(appearance)")
  }
}
