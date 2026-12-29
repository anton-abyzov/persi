import XCTest

/// Real native app on fixture data. iPad runs check the iPad layout itself;
/// only the Duo runtime can validate actual fold/pose behavior.
@MainActor
final class AdaptiveLayoutUITests: SWCUITestCase {
  override func setUp() async throws {
    try await super.setUp()
    XCUIDevice.shared.orientation = .portrait
  }

  override func tearDown() async throws {
    XCUIDevice.shared.orientation = .portrait
    try await super.tearDown()
  }

  func testNavigationAndComposerRemainUsableTogetherWhenExpanded() throws {
    launch()
    waitForHittable(field("Message"))
    let search = button("Search projects and threads")
    // Wide outer-display landscape can still have compact traits. The native
    // component tests enforce the trait/width policy; verify each visible mode here.
    if !button("Menu").exists {
      XCTAssertGreaterThanOrEqual(sceneBounds.width, Self.sidebarBreakpoint)
      waitForHittable(search)
      waitForHittable(field("Message"))
      XCTAssertFalse(button("Close menu").exists)
      let input = field("Message").frame
      XCTAssertGreaterThan(input.minX, search.frame.minX, "Expanded navigation must sit beside the composer")
      // Recipe app lives on Build box. The filter must hide it on Office Mac.
      chooseMachine("Office Mac")
      waitForHittable(button("SpecWeave"))
      XCTAssertFalse(button("Recipe app").exists)
      chooseMachine(nil)
      waitForHittable(button("Recipe app"))
      // A project row goes down a level in the column; its first row opens the coordinator.
      tap(button(startingWith: "Recipe app"))
      waitForHittable(app.buttons["sidebar.all-projects"])
      let recipe = button("Recipe app")
      tap(recipe)
      waitFor(button(startingWith: "Recipe app, Coordinator"))
      XCTAssertTrue(waitUntil { recipe.isSelected }, "The selected chat's sidebar row is not highlighted")
      XCTAssertFalse(button("Close menu").exists, "Expanded navigation must not present a modal drawer")
      waitForHittable(search)
      waitForHittable(field("Message"))
    } else {
      XCTAssertFalse(search.exists)
      openDrawer()
      XCTAssertFalse(field("Message").exists)
      tap(button("Close menu"))
      waitForGone(button("Close menu"))
      waitForHittable(field("Message"))
    }
    attachScreenshot("Adaptive navigation")
  }

  /// The whole height of the header's first control has to work on an unfolded
  /// Duo, where the system takes touches along the top edge of the screen.
  func testTopLeftControlAnswersAlongItsWholeHeight() throws {
    launch(route: "thread", coordinatorBeside: true)
    // Beside a coordinator, the pane switch's last choice hides the column.
    let hide = app.descendants(matching: .any).matching(identifier: "column.panes.detail").firstMatch
    try XCTSkipUnless(hide.waitForExistence(timeout: 5), "No wide column on this display; run it unfolded")
    let reopen = app.buttons["chrome.show-sidebar"]
    settle()
    XCTAssertGreaterThanOrEqual(hide.frame.minY, 18)
    for height in [0.02, 0.5, 0.98] {
      hide.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: height)).tap()
      visibleControl(reopen)
      attachScreenshot("Hidden column with a way back")
      tapLow(reopen)
      // The column cross-fades; the control has no hit point until it settles.
      settle()
      waitForHittable(hide)
    }
    tap(app.buttons["column.threads"])
    settle()
    attachScreenshot("Threads and rail on the unfolded display")
    tap(app.buttons["column.coordinator"])
    settle()
    waitForHittable(hide)
  }

  func testCoordinatorSitsBesideTheThreadWhenWide() throws {
    launch(route: "thread", coordinatorBeside: true)
    try useWideScene()
    let threads = app.buttons["column.threads"]
    visibleControl(threads)
    XCTAssertLessThan(threads.frame.minX, sceneBounds.width / 2, "The switch belongs in the left column")
    attachScreenshot("Coordinator beside thread")

    // On a landscape phone these chips can report no hit point. Tap
    // each visible target and verify the actual selection in both directions.
    tapLow(threads)
    XCTAssertTrue(waitUntil { threads.isSelected })
    let coordinator = visibleControl(app.buttons["column.coordinator"])
    attachScreenshot("Threads in the column")
    tapLow(coordinator)
    XCTAssertTrue(waitUntil { coordinator.isSelected && !threads.isSelected })
  }

  /// A thread's header names its project. The adjacent shortcut opens
  /// the project's coordinator: in place beside it when wide, by going back on a phone.
  func testThreadHeaderNamesItsKindAndOpensTheCoordinator() throws {
    launch(fixture: "long", route: "thread", coordinatorBeside: true)
    let kind = app.buttons["chat.kind"]
    // isHittable can stay false on SDK 27 while a tap works: check it exists, then tap where it is.
    waitFor(kind)
    XCTAssertTrue(kind.label.hasPrefix("Thread in "), kind.label)
    saveShot("header-thread-compact")
    // Wide, start with the thread alone so the shortcut has something to change.
    let both = app.buttons["column.panes.both"]
    let alone = app.buttons["column.panes.detail"]
    let startsWide = app.buttons["column.threads"].exists && alone.exists
    if startsWide {
      alone.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap()
      // Alone, the thread may hide the column and its switch with it.
      XCTAssertTrue(waitUntil { !alone.exists || alone.isSelected }, "The thread did not take the whole detail")
      waitFor(kind)
    }
    kind.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap()
    if startsWide {
      XCTAssertTrue(waitUntil { both.exists && both.isSelected }, "The shortcut did not bring the coordinator back beside the thread")
      XCTAssertTrue(kind.exists, "Opening the coordinator must leave the wide thread in place")
    } else {
      waitFor(button(startingWith: "SpecWeave, Coordinator"))
    }
    saveShot("header-coordinator-compact")

    launch(fixture: "long", route: "thread", coordinatorBeside: true)
    try useWideScene()
    let wideKind = app.buttons["chat.kind"]
    waitFor(wideKind)
    saveShot("header-thread-wide")
    let wideAlone = app.buttons["column.panes.detail"]
    let wideBoth = app.buttons["column.panes.both"]
    waitFor(wideAlone)
    wideAlone.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap()
    XCTAssertTrue(waitUntil { !wideAlone.exists || wideAlone.isSelected }, "The thread did not take the whole detail")
    waitFor(wideKind)
    wideKind.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap()
    settle()
    XCTAssertTrue(waitUntil { wideBoth.exists && wideBoth.isSelected }, "The shortcut did not bring the coordinator back beside the thread")
    XCTAssertTrue(wideKind.exists, "The thread stays open beside its coordinator")
    saveShot("header-thread-wide-after-tap")
  }

  /// The coordinator stays in the left column; beside it are its threads,
  /// then the thread picked from them. The pane switch shows either alone.
  func testCoordinatorStaysLeftWithItsThreadsBeside() throws {
    launch(route: "coordinator", coordinatorBeside: true)
    try useWideScene()
    let middle = sceneBounds.width / 2
    let threadsPane = app.descendants(matching: .any).matching(identifier: "threads-pane.header").firstMatch
    waitForHittable(threadsPane)
    XCTAssertGreaterThan(threadsPane.frame.minX, middle * 0.8, "The threads belong beside the coordinator")
    let panes = app.descendants(matching: .any).matching(identifier: "column.panes").firstMatch
    XCTAssertLessThan(panes.frame.minX, middle, "The pane switch belongs to the coordinator column")
    XCTAssertTrue(app.buttons["column.panes.both"].isSelected)
    XCTAssertFalse(app.buttons["column.panes.column"].isSelected)
    saveShot("1 Coordinator and its threads")

    tap(app.descendants(matching: .any).matching(identifier: "sidebar.thread").firstMatch)
    let back = app.buttons["chat.back-to-threads"]
    waitFor(back)
    XCTAssertGreaterThan(back.frame.minX, middle * 0.8)
    XCTAssertTrue(panes.exists, "The coordinator stays in the column while a thread opens")
    saveShot("2 Thread beside its coordinator")

    tap(app.buttons["column.panes.column"])
    settle()
    XCTAssertFalse(back.isHittable, "Coordinator only hides the thread")
    XCTAssertGreaterThan(panes.frame.minX, 0)
    saveShot("3 Coordinator only")

    tap(app.buttons["column.panes.detail"])
    let reopen = app.buttons["chrome.show-sidebar"]
    visibleControl(reopen)
    XCTAssertLessThan(reopen.frame.minX, middle * 0.5, "Thread only fills the screen")
    saveShot("4 Thread only")
    tapLow(reopen)
    settle()
    waitForHittable(panes)

    tapLow(back)
    waitForHittable(threadsPane)
    XCTAssertTrue(app.buttons["column.panes.both"].isSelected)

    // With no thread open, the other side alone is the threads list.
    tap(app.buttons["column.panes.detail"])
    visibleControl(reopen)
    waitForHittable(threadsPane)
    XCTAssertLessThan(threadsPane.frame.minX, middle * 0.5, "Threads only fills the screen")
    saveShot("5 Threads only")
    tapLow(reopen)
    waitForHittable(panes)
  }

  /// With the column at All projects, the coordinator on the right still
  /// reaches its threads: its header's Threads button brings them back.
  func testCoordinatorReachesItsThreadsFromAllProjects() throws {
    launch(route: "coordinator")
    try useWideScene()
    let middle = sceneBounds.width / 2
    let allProjects = app.buttons["sidebar.all-projects"]
    if allProjects.exists { tap(allProjects); settle() }
    let threadsButton = app.buttons["chat.threads"]
    waitForHittable(threadsButton)
    XCTAssertGreaterThan(threadsButton.frame.minX, middle * 0.8, "The coordinator header offers its threads")
    saveShot("6 All projects beside the coordinator")

    tap(threadsButton)
    let thread = app.descendants(matching: .any).matching(identifier: "sidebar.thread").firstMatch
    waitForHittable(thread)
    XCTAssertLessThan(thread.frame.minX, middle, "The column lists the coordinator's threads")
    waitForGone(threadsButton)
    // Grouped by what they need, as on the desktop.
    let groups = app.descendants(matching: .any).matching(identifier: "sidebar.thread-group")
    waitFor(groups.firstMatch)
    XCTAssertTrue(groups.firstMatch.label.hasPrefix("Needs you"), "Needs you leads, got \(groups.firstMatch.label)")
    XCTAssertGreaterThan(groups.count, 1)
    saveShot("7 Threads beside the coordinator")
  }

  /// With the coordinator kept in the column, the same button brings the
  /// coordinator back to the column with its threads beside it.
  func testCoordinatorBesideReachesItsThreadsFromAllProjects() throws {
    launch(route: "coordinator", coordinatorBeside: true)
    try useWideScene()
    let middle = sceneBounds.width / 2
    let threadsPane = app.descendants(matching: .any).matching(identifier: "threads-pane.header").firstMatch
    waitForHittable(threadsPane)
    let threadsButton = app.buttons["chat.threads"]

    tap(app.buttons["sidebar.all-projects"])
    settle()
    waitForHittable(threadsButton)
    saveShot("8 All projects, coordinator kept beside")
    tap(threadsButton)
    waitForHittable(threadsPane)
    XCTAssertGreaterThan(threadsPane.frame.minX, middle * 0.8, "The threads sit beside the coordinator")
    XCTAssertLessThan(app.descendants(matching: .any).matching(identifier: "column.panes").firstMatch.frame.minX, middle)
    saveShot("9 Coordinator and its threads again")
  }

  /// A machine chip keeps the projects on that machine, and each project row
  /// names the machines it is on.
  func testMachineChipNarrowsProjectsAndRowsNameTheirMachines() throws {
    launch()
    try useWideScene()
    let allProjects = app.buttons["sidebar.all-projects"]
    if allProjects.exists { tap(allProjects); settle() }
    let specweave = app.buttons["SpecWeave"]
    let verified = app.buttons["Verified Skill"]
    waitForHittable(specweave)
    waitForHittable(verified)
    XCTAssertTrue((verified.value as? String ?? "").contains("Build box, online"), "The row says which machines it is on")
    XCTAssertTrue(app.descendants(matching: .any).matching(identifier: "sidebar.project-machines").firstMatch.exists)
    saveShot("10 Projects with their machines")

    // Machines that don't fit as chips are all in one menu.
    let menu = app.buttons["sidebar.machine-menu"]
    if menu.exists {
      tap(menu)
      waitForHittable(button(startingWith: "Travel laptop"))
      saveShot("10b Machine menu")
      tap(button(startingWith: "Build box"))
    } else {
      chooseMachine("Build box")
    }
    waitForGone(specweave)
    waitForHittable(verified)
    waitForHittable(app.buttons["Recipe app"])
    saveShot("11 Build box projects")

    chooseMachine(nil)
    waitForHittable(specweave)
  }

  /// Beside Persi's coordinator the screen lists Persi's threads, not every
  /// project; All projects stays one tap back, and Threads returns.
  func testAidesCoordinatorShowsItsOwnThreadsBeside() throws {
    launch(coordinatorBeside: true)
    try useWideScene()
    let middle = sceneBounds.width / 2
    let threadsPane = app.staticTexts["threads-pane.header"]
    waitForHittable(threadsPane)
    XCTAssertEqual(threadsPane.label, "Threads", "Beside Persi the list is Persi's threads")
    XCTAssertGreaterThan(threadsPane.frame.minX, middle * 0.8)
    saveShot("12 Persi and its threads")

    tapLow(app.buttons["sidebar.all-projects"])
    let threadsButton = app.buttons["chat.threads"]
    waitFor(threadsButton)
    settle()
    saveShot("13 All projects beside Persi")
    tapLow(threadsButton)
    waitForHittable(threadsPane)
    XCTAssertEqual(threadsPane.label, "Threads")
  }

  /// A project on several machines narrows its threads to one of them, on the
  /// phone's Threads screen and in the list beside the coordinator, and a
  /// swipe offers Resolve as an icon.
  func testProjectThreadsFilterByMachine() throws {
    launch(route: "overview")
    let filter = app.scrollViews.matching(identifier: "threads.machine-chips").firstMatch
    waitFor(filter)
    chooseThreadMachine("Build box")
    saveShot("14 Threads on one machine")
    chooseThreadMachine(nil)

    let row = button(startingWith: "Add verify gate to CI")
    waitForHittable(row)
    row.swipeLeft()
    let resolve = button("Resolve")
    waitFor(resolve)
    XCTAssertTrue(resolve.staticTexts.allElementsBoundByIndex.allSatisfy { $0.label != "Resolve" }, "The swipe shows an icon, not the word")
    saveShot("15 Swipe to resolve")

    launch(route: "coordinator")
    try useWideScene()
    let allProjects = app.buttons["sidebar.all-projects"]
    if allProjects.exists { tapLow(allProjects); settle() }
    tapLow(app.buttons["chat.threads"])
    waitFor(filter)
    XCTAssertLessThan(filter.frame.minX, sceneBounds.width / 2, "The filter sits over the coordinator's threads")
    chooseThreadMachine("Build box")
    saveShot("16 Threads beside the coordinator on one machine")
  }

  /// A long reply opens and closes again at once on an unfolded Duo.
  func testLongReplyExpandsAndCollapsesWithoutFreezing() throws {
    launch(fixture: "long")
    XCUIDevice.shared.orientation = .landscapeLeft
    settle()
    let more = app.buttons["Show more"]
    waitForHittable(more)
    let start = Date()
    tap(more)
    let less = app.buttons["Show less"]
    for _ in 0..<12 where !less.isHittable { app.swipeUp() }
    waitForHittable(less)
    tap(less)
    waitFor(more)
    XCTAssertLessThan(Date().timeIntervalSince(start), 20, "Expanding and collapsing took too long")
    tap(field("Message"))
    XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 5), "The app stopped answering after collapsing")
  }

  /// Headers at the top edge of an unfolded Duo read as covered to
  /// XCUITest; a tap low in the frame reaches them as a finger does.
  private func tapLow(_ element: XCUIElement) {
    waitFor(element)
    element.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.8)).tap()
  }

  /// Picks a machine from the chips, or from the menu that replaces them
  /// when they don't fit the column; nil picks all of them.
  private func chooseMachine(_ name: String?) {
    let menu = app.buttons["sidebar.machine-menu"]
    if menu.exists {
      tap(menu)
      tap(app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", name ?? "All machines")).firstMatch)
    } else {
      tap(name.map { button(startingWith: $0) } ?? button("All"))
    }
    settle()
  }

  private func chooseThreadMachine(_ name: String?) {
    // An unfolded overview has two filters, one in each column.
    // Use the overview on the right when present, otherwise the only list.
    let filters = app.scrollViews.matching(identifier: "threads.machine-chips")
    waitFor(filters.firstMatch)
    guard let chips = filters.allElementsBoundByIndex.max(by: { $0.frame.minX < $1.frame.minX }) else {
      return XCTFail("No thread machine filter")
    }
    let chip = name.map { chips.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", $0)).firstMatch } ?? chips.buttons["All"]
    waitFor(chip)
    if !chips.frame.contains(chip.frame) {
      if chip.frame.minX < chips.frame.minX { chips.swipeRight() } else { chips.swipeLeft() }
    }
    tap(chip)
    settle()
  }

  /// A screenshot attached to the run and, when SWC_SHOTS_DIR is set for the
  /// runner, written there for before-and-after comparisons.
  private func saveShot(_ name: String) {
    attachScreenshot(name)
    guard let dir = ProcessInfo.processInfo.environment["SWC_SHOTS_DIR"] else { return }
    try? XCUIScreen.main.screenshot().pngRepresentation.write(to: URL(fileURLWithPath: dir).appendingPathComponent("\(name).png"))
  }

  func testBothLandscapeRotationsPreserveDraftAndSelectedChat() throws {
    launch(route: "thread")
    let input = field("Message")
    waitForHittable(input)
    tap(input)
    input.typeText("Unsent resizing draft")
    let originalPortrait = sceneBounds.size
    attachScreenshot("Portrait keyboard and draft")

    for orientation in [UIDeviceOrientation.landscapeLeft, .landscapeRight, .portrait] {
      XCUIDevice.shared.orientation = orientation
      // The unfolded panel starts in a wide window and rotates tall.
      let expected = orientation == .portrait ? originalPortrait.width : originalPortrait.height
      XCTAssertTrue(waitUntil { abs(self.sceneBounds.width - expected) < 2 }, "The window did not rotate with the device")
      waitForHittable(input)
      XCTAssertEqual(input.value as? String, "Unsent resizing draft")
      let bounds = sceneBounds
      XCTAssertGreaterThanOrEqual(input.frame.minX, bounds.minX)
      XCTAssertLessThanOrEqual(input.frame.maxX, bounds.maxX + 1)
      XCTAssertLessThanOrEqual(input.frame.maxY, bounds.maxY + 1)
      XCTAssertFalse(button("Close menu").exists)
      attachScreenshot("Draft orientation \(orientation.rawValue)")
    }
  }

  func testLargeTextAndReduceMotionKeepNavigationReachable() throws {
    launch(appearance: "dark", extra: [
      "-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXXL",
      "-UIAccessibilityReduceMotionEnabled", "YES"
    ])
    waitForHittable(field("Message"))
    if button("Menu").exists { openDrawer() }
    let search = button("Search projects and threads")
    waitFor(search)
    XCTAssertTrue(search.isEnabled)
    XCTAssertGreaterThanOrEqual(min(search.frame.width, search.frame.height), 43.66)
    attachScreenshot("Dark accessibility navigation")
    search.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap()
    waitFor(field("Search projects and threads"))
    app.typeText("recipe")
    waitFor(button(startingWith: "Recipe app"))
  }
}
