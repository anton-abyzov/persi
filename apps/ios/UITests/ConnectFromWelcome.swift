import XCTest

extension XCTestCase {
  /// Goes through the first-run guide with a connection link and leaves it.
  @MainActor
  func connectFromWelcome(_ app: XCUIApplication, link: String) {
    let start = app.buttons["setup.start"]
    XCTAssertTrue(start.waitForExistence(timeout: 20), "Welcome screen did not appear")
    start.tap()
    let field = app.textFields["Connection link"]
    // With account sign-in the QR code is the second way in.
    let scan = app.buttons["connect.scan"]
    if !field.waitForExistence(timeout: 3), scan.exists { scan.tap() }
    XCTAssertTrue(field.waitForExistence(timeout: 5), "No field for the connection link")
    field.tap()
    field.typeText(link)
    app.buttons["Connect"].tap()
    let finish = app.buttons["setup.finish"]
    XCTAssertTrue(finish.waitForExistence(timeout: 30), "The computer did not connect")
    finish.tap()
  }
}
