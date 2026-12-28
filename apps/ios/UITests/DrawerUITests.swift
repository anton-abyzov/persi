import XCTest

@MainActor
final class DrawerUITests: SWCUITestCase {
  func testReopeningKeepsExpandedChatsAtTheSameOffset() throws {
    launch(fixture: "long", route: "drawer")
    try requireModalDrawer()
    let expand = button("Show all 10 chats")
    for _ in 0..<5 where !expand.isHittable { app.swipeUp() }
    tap(expand)
    app.swipeUp()
    settle()

    let fold = button("Show fewer chats")
    waitForHittable(fold)
    let before = fold.frame.minY
    attachScreenshot("drawer-scrolled")
    app.coordinate(withNormalizedOffset: CGVector(dx: 0.97, dy: 0.5)).tap()
    waitForGone(button("Close menu"))
    button("Menu").tap()
    waitFor(button("Close menu"))
    settle()

    attachScreenshot("drawer-reopened")
    XCTAssertTrue(fold.isHittable)
    XCTAssertEqual(fold.frame.minY, before, accuracy: 1)
  }

  func testArchivedAndAutomatedAreSeparateProjectGroups() throws {
    launch(fixture: "duplicates")
    waitForHome()
    if showsSidebar {
      // Beside the chat the list opens on the landing project; the groups are one level up.
      let allProjects = app.buttons["sidebar.all-projects"]
      if allProjects.waitForExistence(timeout: 5) { tap(allProjects) }
    } else {
      tap(button("Menu"))
      waitFor(button("Close menu"))
    }
    waitFor(button("Automated (1)"))
    waitFor(button("Archived (1)"))
    attachScreenshot("Project partitions folded")
    button("Archived (1)").tap()
    waitForHittable(button(startingWith: "Archived check"))
    XCTAssertFalse(button(startingWith: "Active check").exists)
    attachScreenshot("Archived project group")
    button("Hide archived").tap()
    button("Automated (1)").tap()
    waitForHittable(button(startingWith: "Active check"))
    XCTAssertFalse(button(startingWith: "Archived check").exists)
    attachScreenshot("Automated project group")
  }

  func testDrawerListsAideProjectsRecentsAndMachines() throws {
    launch()
    waitForHome()
    openDrawer()
    attachScreenshot("Drawer")

    for title in ["Persi", "SpecWeave", "Verified Skill", "Recipe app", "Docs site"] {
      XCTAssertTrue(hittableButton(titled(title)).exists, "Drawer is missing \(title)")
    }
    waitFor(app.staticTexts["Projects"])
    // The column's heading is one labeled element rather than plain text.
    waitFor(element(containing: "Recents"))
    XCTAssertTrue(hittableButton(titled("Release 3.1 checklist")).exists, "Recents are missing the release thread")

    // Machines sit below the fold.
    hittableButton(titled("Release 3.1 checklist")).swipeUp()
    waitFor(app.staticTexts["Machines"])
    for machine in ["Office Mac", "Build box", "Travel laptop"] {
      XCTAssertTrue(hittableButton(NSPredicate(format: "label CONTAINS %@", machine)).exists, "Drawer is missing machine \(machine)")
    }
    attachScreenshot("Drawer, machines")
  }

  /// Each machine keeps its own Persi; the drawer lists every one, and the
  /// build box's opens on the build box.
  func testDrawerListsEachMachinesPercyAndOpensIt() throws {
    launch()
    waitForHome()
    openDrawer()
    let office = percyRow("env-studio-mac")
    let buildBox = percyRow("env-build-box")
    waitFor(office, "The drawer should list the Office Mac's Persi")
    waitFor(buildBox, "The drawer should list the build box's Persi")
    attachScreenshot("Persi on each machine")

    tap(buildBox)
    let capsule = button(startingWith: "Persi, Coordinator")
    // SDK 27 can report no hit point for a visible title: check where it is.
    visibleControl(capsule)
    XCTAssertTrue(capsule.label.contains("Build box"), "The capsule should name the build box: \(capsule.label)")
    attachScreenshot("Build box Persi")
  }

  func testDrawerHidesAideWhileItsSwitchIsOff() throws {
    launch(aide: false)
    waitForHome()
    openDrawer(firstRow: "SpecWeave")
    XCTAssertFalse(app.buttons.matching(titled("Persi")).firstMatch.exists, "Persi shows while its switch is off")
    XCTAssertFalse(app.buttons.matching(titled("Set up Persi")).firstMatch.exists, "Set up Persi shows while its switch is off")
    attachScreenshot("Drawer without Persi")
  }

  func testTappingAProjectOpensItsCoordinatorChat() throws {
    launch()
    waitForHome()
    XCTAssertTrue(button(startingWith: "Persi, Coordinator").exists, "Home should be the Persi chat")

    openDrawer()
    hittableButton(titled("Recipe app")).tap()

    let capsule = button(startingWith: "Recipe app, Coordinator")
    waitForHittable(capsule, "The title capsule should show the project")
    XCTAssertTrue(capsule.label.contains("Build box"), "Capsule should name the machine: \(capsule.label)")
    waitForGone(button("Close menu"), "The drawer should close after picking a project")
    XCTAssertTrue(field("Message").exists)
    XCTAssertEqual(composer.placeholderValue, "Message the coordinator…")
    attachScreenshot("Recipe app coordinator")
  }

  func testCoveredScreenIsHiddenFromAccessibility() throws {
    continueAfterFailure = true
    launch()
    waitForHome()
    try requireModalDrawer()
    XCTAssertFalse(button("New chat").exists, "The closed drawer's New chat button is still exposed")
    XCTAssertFalse(button("Search projects and threads").exists, "The closed drawer's search button is still exposed")

    openDrawer()
    XCTAssertFalse(button("Threads").exists, "The chat under the open drawer is still exposed")
    XCTAssertFalse(field("Message").exists, "The composer under the open drawer is still exposed")

    // Closing gives the chat back to VoiceOver and hides the drawer again.
    tap(button("Close menu"))
    waitForGone(button("Close menu"))
    waitForHittable(button("Threads"))
    XCTAssertFalse(button("New chat").exists, "The closed drawer's New chat button is exposed again")
  }

  func testCloseMenuClosesTheDrawer() throws {
    launch()
    waitForHome()
    try requireModalDrawer()
    openDrawer()

    let close = button("Close menu")
    if close.isHittable {
      close.tap()
    } else {
      // The dimmed card sits right of the drawer; tap its visible part.
      app.coordinate(withNormalizedOffset: CGVector(dx: 0.95, dy: 0.5)).tap()
    }
    waitForGone(close, "Close menu should close the drawer")
    waitForHittable(button("Menu"))
    XCTAssertTrue(button(startingWith: "Persi, Coordinator").isHittable, "The chat should be usable again")
  }
}
