import XCTest

@MainActor
final class OverviewUITests: SWCUITestCase {
  func testOverviewGroupsThreadsAndOpensOne() throws {
    launch()
    waitForHome()
    try requireModalDrawer("it already holds the project's threads, so the chat has no Threads button")
    openProject("SpecWeave")

    tap(hittableButton("Threads"))
    waitFor(text(startingWith: "Threads"), "The overview header is missing")
    XCTAssertTrue(text(startingWith: "Threads").label.contains("SpecWeave"))
    // The shared order: Needs you, Failed, Working, ..., Finished.
    let needsYou = text(startingWith: "Needs you")
    let failed = text(startingWith: "Failed")
    let working = text(startingWith: "Working")
    waitFor(needsYou)
    waitFor(failed)
    waitFor(working)
    XCTAssertLessThan(needsYou.frame.minY, failed.frame.minY, "Failed sits right below Needs you")
    XCTAssertLessThan(failed.frame.minY, working.frame.minY, "Working comes after Failed")
    waitFor(text(startingWith: "Finished"))
    attachScreenshot("Overview")

    tap(button(startingWith: "Fix ledger merge conflicts"))
    let capsule = button(startingWith: "Fix ledger merge conflicts")
    waitForHittable(button("Thread actions"), "The thread did not open")
    XCTAssertTrue(capsule.label.contains("SpecWeave"), "Thread capsule should name the project: \(capsule.label)")
    waitForGone(text(startingWith: "Needs you"))
    attachScreenshot("Thread from overview")

    tap(hittableButton("Back"))
    waitFor(text(startingWith: "Needs you"), "Back should return to the overview")
    waitForHittable(button(startingWith: "Fix ledger merge conflicts"))
    XCTAssertFalse(button("Thread actions").exists)

    tap(hittableButton("Back"))
    waitForHittable(button(startingWith: "SpecWeave, Coordinator"), "Back should return to the project chat")
  }
}
