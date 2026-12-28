import XCTest

/// The first-run guide: from a fresh install to a list of connected computers.
@MainActor
final class SetupGuideUITests: SWCUITestCase {
  func testAccountPathEndsOnTheListOfComputers() throws {
    launch(fixture: "connect-welcome")
    waitForHittable(button("Connect your computers"))
    capture("1 Welcome")

    tap(button("Persi isn't on my computer yet"))
    waitFor(element(containing: "persi.dev/download"))
    capture("2 Get Persi")
    tap(button("Persi is installed"))

    waitForHittable(button("Sign in with Apple"))
    XCTAssertTrue(app.buttons["connect.scan"].exists, "The QR code is the way without an account")
    capture("3 Connect")
    tap(button("Back"))
    waitFor(button("Persi is installed"), "Back returns to the step the person came from")
    tap(button("Persi is installed"))
    tap(button("Continue with GitHub"))

    waitFor(app.descendants(matching: .any)["setup.waiting"].firstMatch, "Signed in with no computers waits for them")
    capture("4 Waiting")

    let finish = app.buttons["setup.finish"]
    XCTAssertTrue(finish.waitForExistence(timeout: 20), "Computers should appear without a tap")
    XCTAssertEqual(finish.label, "Start using Persi")
    waitFor(element(containing: "Connected to 1 of 2 computers"))
    waitFor(element(containing: "Approval code 6 X 9 S F 6"), "A waiting computer shows its approval code")
    XCTAssertTrue(app.buttons["setup.add"].exists)
    capture("5 Your computers")

    tap(app.buttons["setup.add"])
    waitFor(element(containing: "On the new computer"))
    capture("6 Add another")
    tap(hittableButton("Back"))
    tap(finish)
    waitForGone(finish, "Start using Persi should open the app")
    capture("7 App")
  }

  func testAnotherComputerOnTheAccountAppearsByItself() throws {
    launch(fixture: "connect-welcome", extra: ["-SWCLaterComputer"])
    tap(button("Connect your computers"))
    tap(button("Continue with GitHub"))
    let add = app.buttons["setup.add"]
    XCTAssertTrue(add.waitForExistence(timeout: 20), "The first computers should appear")
    waitFor(element(containing: "of 2 computers"))
    tap(add)
    waitFor(element(containing: "On the new computer"))
    XCTAssertTrue(element(containing: "Added Travel laptop").waitForExistence(timeout: 20), "The add screen should find the new computer without a tap")
    waitFor(element(containing: "of 3 computers"), "Then it goes back to the list with the new computer")
  }

  func testQRPathWithoutAnAccountShowsTheFirstComputer() throws {
    launch(fixture: "empty")
    tap(button("Connect your computers"))
    let link = field("Connection link")
    waitForHittable(link)
    XCTAssertTrue(element(containing: "Show QR code").exists, "The steps name the desktop button")
    capture("8 QR steps")
    link.tap()
    link.typeText("http://192.168.1.20:3773/#token=ABC\n")
    waitForHittable(app.buttons["setup.finish"])
    waitFor(element(containing: "Connected to 1 computer"))
    tap(app.buttons["setup.finish"])
    waitForGone(app.buttons["setup.finish"])
  }

  func testAddingFromMachinesReturnsThere() throws {
    launch(fixture: "connect", route: "machines")
    waitFor(element(containing: "of 3 computers"))
    capture("9 Machines")
    tap(button("Add another computer"))
    tap(app.buttons["connect.scan"])
    let link = field("Connection link")
    waitForHittable(link)
    link.tap()
    link.typeText("http://192.168.1.20:3773/#token=ABC\n")
    waitFor(element(containing: "of 4 computers"), "The new computer is on the list the person started from")
  }

  /// A picture of a step after it has faded in.
  private func capture(_ name: String) {
    _ = XCTWaiter.wait(for: [expectation(description: "settled")], timeout: 0.7)
    attachScreenshot(name)
  }
}
