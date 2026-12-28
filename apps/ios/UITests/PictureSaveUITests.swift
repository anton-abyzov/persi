import XCTest

/// A picture in a reply can be saved to Photos and shared, from the reply and
/// from the file viewer, on sample data. `SWC_SHOT_DIR`
/// (`TEST_RUNNER_SWC_SHOT_DIR` through xcodebuild) receives each screenshot.
@MainActor
final class PictureSaveUITests: SWCUITestCase {
  private var shot = 0

  func testSavingAndSharingAReplyPicture() throws {
    // A run on the app before this change records every missing step.
    if ProcessInfo.processInfo.environment["SWC_MEDIA_BEFORE"] == "1" { continueAfterFailure = true }
    launch(fixture: "artifacts")
    waitForHome()
    let picture = app.buttons["markdown.image"].firstMatch
    XCTAssertTrue(picture.waitForExistence(timeout: timeout), "The reply shows no picture")
    XCTAssertTrue(waitUntil { picture.isEnabled && picture.isHittable }, "The picture did not load")
    settle(1.5)
    capture("reply")

    // Touch and hold on the picture in the reply.
    picture.press(forDuration: 1.2)
    let save = button("Save to Photos")
    let appeared = save.waitForExistence(timeout: 5)
    capture("reply-menu")
    XCTAssertTrue(appeared, "Touch and hold on a reply picture offers no Save to Photos")
    XCTAssertTrue(button("Share…").exists, "Touch and hold on a reply picture offers no Share")
    save.tap()
    XCTAssertTrue(savedAfterAllowing(), "Saving from the reply did not confirm")
    capture("reply-saved")

    // Share from the same menu: the system sheet opens over the chat.
    XCTAssertTrue(waitUntil { picture.isHittable })
    picture.press(forDuration: 1.2)
    tap(button("Share…"))
    expectShareSheet("reply-share")

    // A photo on one of the person's own messages, full screen.
    let photo = app.buttons["message.attachment"].firstMatch
    revealOlder(photo)
    tap(photo)
    let photoSave = app.buttons["message.attachment.save"]
    XCTAssertTrue(photoSave.waitForExistence(timeout: timeout), "A message photo offers no Save to Photos")
    XCTAssertTrue(app.buttons["message.attachment.share"].exists, "A message photo offers no Share")
    photoSave.tap()
    XCTAssertTrue(savedAfterAllowing(), "Saving a message photo did not confirm")
    capture("photo-saved")
    tap(app.buttons["message.attachment.share"])
    expectShareSheet("photo-share")
    tap(app.buttons["message.attachment.close"])

    // The same picture in the file viewer.
    XCTAssertTrue(waitUntil { picture.isHittable })
    picture.tap()
    XCTAssertTrue(app.descendants(matching: .any)["hostFile.viewer"].waitForExistence(timeout: timeout), "The picture did not open")
    let viewerSave = app.buttons["hostFile.save"]
    let viewerShare = app.buttons["hostFile.share"]
    let offered = viewerSave.waitForExistence(timeout: timeout)
    settle(1.5)
    capture("viewer")
    XCTAssertTrue(offered && viewerShare.exists, "The viewer offers no Save or Share for a picture")

    // WebKit's own menu, which shares the signed address, stays closed.
    // The picture sits at the top of the page; before this change the press opened "Share…", "Save to Photos", "Copy".
    app.descendants(matching: .any)["hostFile.content"].coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.15)).press(forDuration: 1.5)
    XCTAssertFalse(button("Share…").waitForExistence(timeout: 2), "The web view still opens its own picture menu")

    viewerSave.tap()
    XCTAssertTrue(savedAfterAllowing(), "Saving from the viewer did not confirm")
    capture("viewer-saved")

    XCTAssertTrue(waitUntil { viewerShare.isEnabled })
    viewerShare.tap()
    expectShareSheet("viewer-share")
  }

  /// With add-only access refused, Save says so and offers Settings. Needs a
  /// simulator whose answer is "Don't Allow" or not given yet, so it runs
  /// only when asked: `TEST_RUNNER_SWC_PHOTOS_DENIED=1`.
  func testSavingWithoutAccessOffersSettings() throws {
    try XCTSkipUnless(ProcessInfo.processInfo.environment["SWC_PHOTOS_DENIED"] == "1", "Runs on a simulator with Photos access refused")
    launch(fixture: "artifacts")
    waitForHome()
    let picture = app.buttons["markdown.image"].firstMatch
    XCTAssertTrue(picture.waitForExistence(timeout: timeout))
    XCTAssertTrue(waitUntil { picture.isEnabled && picture.isHittable })
    picture.press(forDuration: 1.2)
    tap(button("Save to Photos"))
    let refuse = XCUIApplication(bundleIdentifier: "com.apple.springboard").buttons.matching(NSPredicate(format: "identifier ENDSWITH %@ OR label BEGINSWITH %@", "PhotosAdd-deny-button", "Don")).firstMatch
    // Answered here, before any look at the app lets XCTest's own handler tap Allow.
    if refuse.waitForExistence(timeout: 6) { refuse.tap() }
    XCTAssertTrue(app.alerts["Photos access is off"].waitForExistence(timeout: timeout), "A refused save says nothing")
    capture("denied")
    XCTAssertTrue(app.alerts.buttons["Open Settings"].exists)
    app.alerts.buttons["Not now"].tap()
    XCTAssertFalse(app.staticTexts["Saved to Photos"].exists)
  }

  /// The system share sheet, carrying a file and so offering to save it; then closes it.
  private func expectShareSheet(_ name: String) {
    let sheet = app.otherElements["ActivityListView"]
    let opened = sheet.waitForExistence(timeout: 15)
    settle(1.5)
    capture(name)
    XCTAssertTrue(opened, "The share sheet did not open")
    XCTAssertTrue(element(containing: "Save Image").waitForExistence(timeout: 5), "The share sheet does not carry the picture as a file")
    // A tap on the dimmed screen above the sheet closes it.
    app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.08)).tap()
    waitForGone(sheet, "The share sheet did not close")
    settle(0.6)
  }

  /// Scrolls the transcript down until `element` can be tapped.
  private func revealOlder(_ element: XCUIElement) {
    for _ in 0..<6 where !(element.exists && element.isHittable) {
      let start = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.35))
      start.press(forDuration: 0.05, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.7)))
    }
  }

  /// Waits for "Saved to Photos". The first save on a simulator asks for
  /// add-only access first; the message stays up for a moment only, so both are watched at once.
  private func savedAfterAllowing() -> Bool {
    let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")
    let allow = springboard.alerts.buttons.matching(NSPredicate(format: "label IN %@", ["Allow", "OK", "Allow Full Access"])).firstMatch
    let saved = app.staticTexts["Saved to Photos"]
    return waitUntil(timeout: 20) {
      if saved.exists { return true }
      if allow.exists {
        capture("photos-permission")
        allow.tap()
      }
      return false
    }
  }

  private func capture(_ name: String) {
    shot += 1
    let screenshot = XCUIScreen.main.screenshot()
    let label = String(format: "%02d-%@", shot, name)
    let attachment = XCTAttachment(screenshot: screenshot)
    attachment.name = label
    attachment.lifetime = .keepAlways
    add(attachment)
    if let dir = ProcessInfo.processInfo.environment["SWC_SHOT_DIR"], !dir.isEmpty {
      try? screenshot.pngRepresentation.write(to: URL(fileURLWithPath: dir).appendingPathComponent("\(label).png"))
    }
  }
}
