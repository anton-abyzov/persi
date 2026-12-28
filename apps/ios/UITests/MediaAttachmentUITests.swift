import XCTest

/// Photos and videos from the library to a sent message (2084). The simulator's
/// library needs at least one video and ten photos first:
/// `xcrun simctl addmedia <udid> clip.mp4 photo1.jpg ... photo11.jpg`.
/// Skipped when the library has no video.
final class MediaAttachmentUITests: SWCUITestCase {
  private let limitMessage = "You can attach up to 10 photos or videos per message."

  private var removeButtons: XCUIElementQuery {
    app.buttons.matching(NSPredicate(format: "label == 'Remove photo' OR label == 'Remove video'"))
  }

  /// Opens the system photo picker from the composer.
  private func openLibrary() {
    tap(button("Attach"))
    let library = button("Photo Library")
    waitForHittable(library)
    tap(library)
  }

  /// The picker's cells of one kind. It runs out of process, but its cells are in this app's tree.
  private func cells(_ kind: String) -> XCUIElementQuery {
    app.images.matching(NSPredicate(format: "label BEGINSWITH %@", kind))
  }

  private func confirmPicker() {
    for name in ["Add", "Done"] where app.buttons[name].firstMatch.exists {
      app.buttons[name].firstMatch.tap()
      return
    }
    XCTFail("The picker has no Add button")
  }

  func testAVideoAndNinePhotosFillAMessageAndSend() throws {
    launch(route: "thread")
    XCTAssertTrue(composer.waitForExistence(timeout: timeout), "Composer field not found")

    openLibrary()
    let video = cells("Video").firstMatch
    guard video.waitForExistence(timeout: timeout) else {
      throw XCTSkip("The simulator's library has no video. Add media with simctl addmedia.")
    }
    attachScreenshot("1 library offers photos and videos")
    video.tap()
    attachScreenshot("2 video selected")
    confirmPicker()
    let stripVideo = app.descendants(matching: .any)["composer.attachment.video"]
    XCTAssertTrue(stripVideo.waitForExistence(timeout: 30), "The picked video did not reach the composer")
    XCTAssertTrue(button("Remove video").waitForExistence(timeout: timeout))
    attachScreenshot("3 video in the composer")

    openLibrary()
    let photos = cells("Photo")
    XCTAssertTrue(photos.firstMatch.waitForExistence(timeout: timeout), "The library has no photos")
    XCTAssertGreaterThanOrEqual(photos.count, 10, "Add at least ten photos to the simulator's library")
    // Nine fit beside the video; the picker refuses a tenth.
    for index in 0..<10 { photos.element(boundBy: index).tap() }
    attachScreenshot("4 picker stops at nine more")
    confirmPicker()
    let filled = expectation(for: NSPredicate(format: "count == 10"), evaluatedWith: removeButtons)
    wait(for: [filled], timeout: 60)
    attachScreenshot("5 ten in the composer")

    tap(button("Attach"))
    tap(button("Photo Library"))
    XCTAssertTrue(element(containing: limitMessage).waitForExistence(timeout: timeout), "No message at the limit")
    XCTAssertFalse(cells("Photo").firstMatch.exists, "The picker opened with no room left")
    attachScreenshot("6 the limit says so")

    tap(button("Send"))
    let sentVideo = app.buttons.matching(identifier: "message.video").firstMatch
    XCTAssertTrue(sentVideo.waitForExistence(timeout: timeout), "The sent message has no video")
    XCTAssertEqual(app.buttons.matching(identifier: "message.attachment").count, 9)
    XCTAssertEqual(removeButtons.count, 0, "The composer kept what was sent")
    attachScreenshot("7 sent with a video tile")

    // The first row can sit under the header after the reply arrives; its lower edge is clear.
    sentVideo.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.85)).tap()
    XCTAssertTrue(app.descendants(matching: .any)["message.video.player"].waitForExistence(timeout: timeout), "The video did not open in the app")
    sleep(1)
    attachScreenshot("8 video playing in the app")
    app.buttons["message.video.close"].tap()
    XCTAssertTrue(sentVideo.waitForExistence(timeout: timeout))
  }
}
