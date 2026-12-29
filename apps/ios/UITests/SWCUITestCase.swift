import XCTest

/// Shared launch and lookup helpers. Every test runs the app on fixture data.
@MainActor
class SWCUITestCase: XCTestCase {
  var app: XCUIApplication!

  /// Long enough for fixture latency, streamed replies and sheet animations.
  let timeout: TimeInterval = 10

  override func setUp() async throws {
    continueAfterFailure = false
  }

  override func tearDown() async throws {
    app?.terminate()
    app = nil
  }

  @discardableResult
  func launch(fixture: String = "default", route: String? = nil, appearance: String = "light", aide: Bool = true, coordinatorBeside: Bool = false, hardwareKeyboard: Bool = false, extra: [String] = []) -> XCUIApplication {
    app?.terminate()
    let app = XCUIApplication()
    // A sidebar hidden on this simulator earlier must not change the layout under test.
    var arguments = ["-SWCFixture", fixture, "-SWCAppearance", appearance, "-swc.sidebarCollapsed", "NO", "-swc.listColumnWidth", "0", "-swc.chatColumnWidth", "0", "-swc.coordinatorBeside", coordinatorBeside ? "YES" : "NO", "-swc.detailCollapsed", "NO"]
    if let route { arguments += ["-SWCRoute", route] }
    if !aide { arguments += ["-SWCAide", "off"] }
    // The app focuses the composer by itself when a keyboard is attached, and
    // a simulator may report one; say which case a test means.
    arguments += ["-SWCHardwareKeyboard", hardwareKeyboard ? "YES" : "NO"] + extra
    app.launchArguments = arguments
    app.launch()
    self.app = app
    return app
  }

  // MARK: Lookup

  /// A button whose label is exactly `label`.
  func button(_ label: String) -> XCUIElement {
    app.buttons.matching(NSPredicate(format: "label == %@", label)).firstMatch
  }

  /// A button whose label starts with `prefix`, such as a row with a subtitle.
  func button(startingWith prefix: String) -> XCUIElement {
    app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", prefix)).firstMatch
  }

  /// Any element whose label contains `text`.
  func element(containing text: String) -> XCUIElement {
    app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", text)).firstMatch
  }

  /// A static text whose label starts with `prefix`, such as "Working, 2".
  func text(startingWith prefix: String) -> XCUIElement {
    app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH %@", prefix)).firstMatch
  }

  /// A labeled text input. Multiline fields show up as text fields or text views.
  func field(_ label: String) -> XCUIElement {
    let predicate = NSPredicate(format: "label == %@", label)
    let textField = app.textFields.matching(predicate).firstMatch
    if textField.exists { return textField }
    let textView = app.textViews.matching(predicate).firstMatch
    return textView.exists ? textView : textField
  }

  /// The composer's text input.
  var composer: XCUIElement { field("Message") }

  /// Matches a row titled `title`, alone or followed by more spoken parts.
  func titled(_ title: String) -> NSPredicate {
    NSPredicate(format: "label == %@ OR label BEGINSWITH %@", title, "\(title),")
  }

  /// The first hittable button matching `predicate`. Screens under a sheet or
  /// the drawer stay in the tree, so plain lookups can find a covered copy.
  func hittableButton(_ predicate: NSPredicate, file: StaticString = #filePath, line: UInt = #line) -> XCUIElement {
    let query = app.buttons.matching(predicate)
    var found: XCUIElement?
    waitUntil {
      found = query.allElementsBoundByIndex.first { $0.exists && $0.isHittable }
      return found != nil
    }
    guard let found else {
      XCTFail("No hittable button matches \(predicate)", file: file, line: line)
      return query.firstMatch
    }
    return found
  }

  func hittableButton(_ label: String, file: StaticString = #filePath, line: UInt = #line) -> XCUIElement {
    hittableButton(NSPredicate(format: "label == %@", label), file: file, line: line)
  }

  // MARK: Waiting

  func waitFor(_ element: XCUIElement, _ message: String = "", file: StaticString = #filePath, line: UInt = #line) {
    // waitForExistence polls once a second, so check first.
    if element.exists { return }
    XCTAssertTrue(element.waitForExistence(timeout: timeout), message.isEmpty ? "Missing \(element)" : message, file: file, line: line)
  }

  func waitForHittable(_ element: XCUIElement, _ message: String = "", file: StaticString = #filePath, line: UInt = #line) {
    waitFor(element, message, file: file, line: line)
    XCTAssertTrue(waitUntil { element.isHittable }, message.isEmpty ? "Not hittable: \(element)" : message, file: file, line: line)
  }

  func waitForGone(_ element: XCUIElement, _ message: String = "", file: StaticString = #filePath, line: UInt = #line) {
    XCTAssertTrue(element.waitForNonExistence(timeout: timeout), message.isEmpty ? "Still present: \(element)" : message, file: file, line: line)
  }

  /// Polls `condition` until it holds or the timeout passes.
  @discardableResult
  func waitUntil(timeout: TimeInterval? = nil, _ condition: () -> Bool) -> Bool {
    let deadline = Date().addingTimeInterval(timeout ?? self.timeout)
    while Date() < deadline {
      if condition() { return true }
      RunLoop.current.run(until: Date().addingTimeInterval(0.2))
    }
    return condition()
  }

  /// Lets animations finish before reading frames or taking a screenshot.
  func settle(_ seconds: TimeInterval = 0.8) {
    RunLoop.current.run(until: Date().addingTimeInterval(seconds))
  }

  /// Waits for a tap target, then taps it.
  func tap(_ element: XCUIElement, file: StaticString = #filePath, line: UInt = #line) {
    waitForHittable(element, file: file, line: line)
    // SDK 27.1 element activation can miss a custom bar on Duo. A public
    // coordinate tap exercises the visible hit target on its current panel.
    element.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap()
  }

  // On the open Duo, app.frame is always 669 × 951, even when the
  // window and the controls inside it use 951 × 669 coordinates.
  var sceneBounds: CGRect { app.windows.firstMatch.frame }

  /// `WeaveSize.sidebarBreakpoint`: from this width the list is a column and
  /// there is no Menu button.
  static let sidebarBreakpoint: CGFloat = 744

  /// The list sits beside the chat, as on every full-screen iPad.
  var showsSidebar: Bool { sceneBounds.width >= Self.sidebarBreakpoint }

  /// For tests of the drawer itself, which a wide scene does not have.
  func requireModalDrawer(_ reason: String = "there is no drawer to open or close") throws {
    try XCTSkipIf(showsSidebar, "The list is a column on this display; \(reason)")
  }

  /// Identifiers of the Persi rows end with the machine's id. The drawer and
  /// the column beside the chat are different lists with their own prefix.
  var percyRowPrefix: String { showsSidebar ? "sidebar.percy." : "drawer.percy." }

  /// The Persi row of one machine, in whichever list this display shows.
  func percyRow(_ environmentId: String) -> XCUIElement { app.buttons[percyRowPrefix + environmentId] }

  func useWideScene() throws {
    if !showsSidebar {
      XCUIDevice.shared.orientation = .landscapeLeft
      settle()
    }
    try XCTSkipIf(!showsSidebar, "The scene is \(Int(sceneBounds.width)) points wide; this layout starts at \(Int(Self.sidebarBreakpoint))")
  }

  /// On SDK 27 a fully visible button can report no hit point. Check
  /// its actual bounds before a coordinate tap, then verify the result.
  @discardableResult
  func visibleControl(_ element: XCUIElement, file: StaticString = #filePath, line: UInt = #line) -> XCUIElement {
    waitFor(element, file: file, line: line)
    XCTAssertTrue(element.isEnabled, file: file, line: line)
    XCTAssertTrue(waitUntil {
      let frame = element.frame
      return frame.width >= 43.66 && frame.height >= 43.66 && self.sceneBounds.contains(frame)
    }, "Expected a visible 44 pt control: \(element)", file: file, line: line)
    return element
  }

  // MARK: Navigation

  /// Waits for the root chat after launch.
  func waitForHome(file: StaticString = #filePath, line: UInt = #line) {
    waitFor(app.windows.firstMatch, file: file, line: line)
    if showsSidebar {
      waitFor(button("Search projects and threads"), "The sidebar did not load", file: file, line: line)
      waitFor(composer, "The root chat did not load", file: file, line: line)
      return
    }
    // isHittable can stay false on SDK 27 while a native tap works; see openDrawer.
    let menu = button("Menu")
    waitFor(menu, "The root chat did not load", file: file, line: line)
    XCTAssertTrue(menu.isEnabled, "The root chat did not load", file: file, line: line)
  }

  /// Opens the drawer from the menu button of the root chat and waits for
  /// `firstRow`, its top row. Beside the chat the list is always open, so
  /// there it only goes back to all projects.
  func openDrawer(firstRow: String = "Persi", file: StaticString = #filePath, line: UInt = #line) {
    if showsSidebar {
      waitFor(button("Search projects and threads"), "The sidebar did not load", file: file, line: line)
      let allProjects = app.buttons["sidebar.all-projects"]
      if allProjects.exists { visibleControl(allProjects, file: file, line: line).tap() }
      _ = hittableButton(titled(firstRow), file: file, line: line)
      settle(0.4)
      return
    }
    let menu = button("Menu")
    waitFor(menu, file: file, line: line)
    // On SDK 27.1 Duo, isHittable can be false at accessibility XXXL even
    // though a native coordinate tap opens the drawer. Check the real target
    // and its resulting state instead of relying on that metadata alone.
    XCTAssertTrue(menu.isEnabled, file: file, line: line)
    XCTAssertGreaterThanOrEqual(menu.frame.width, 44, file: file, line: line)
    XCTAssertGreaterThanOrEqual(menu.frame.height, 44, file: file, line: line)
    XCTAssertTrue(sceneBounds.contains(menu.frame), "Menu target is outside the scene", file: file, line: line)
    menu.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap()
    waitFor(button("Close menu"), "The drawer did not open", file: file, line: line)
    _ = hittableButton(titled(firstRow), file: file, line: line)
    settle(0.4)
  }

  /// Opens a project's coordinator chat from the drawer.
  func openProject(_ title: String, file: StaticString = #filePath, line: UInt = #line) {
    openDrawer(file: file, line: line)
    hittableButton(titled(title), file: file, line: line).tap()
    waitForHittable(button(startingWith: "\(title), Coordinator"), "The \(title) chat did not open", file: file, line: line)
    // Taps land in the wrong place while the drawer is still sliding shut.
    waitForGone(button("Close menu"), file: file, line: line)
    settle(0.4)
  }

  /// Opens the thread menu in a thread's header.
  func openThreadMenu(file: StaticString = #filePath, line: UInt = #line) {
    tap(button("Thread actions"), file: file, line: line)
    waitForHittable(button("Rename…"), "The thread menu did not open", file: file, line: line)
  }

  /// Closes an open menu by tapping outside it.
  func dismissMenu() {
    app.coordinate(withNormalizedOffset: CGVector(dx: 0.1, dy: 0.55)).tap()
    _ = button("Rename…").waitForNonExistence(timeout: timeout)
  }

  /// For live tests, which drive the phone's drawer without this class.
  static func requireModalDrawer(in app: XCUIApplication) throws {
    let window = app.windows.firstMatch
    XCTAssertTrue(window.waitForExistence(timeout: 20), "The app did not open a window")
    try XCTSkipIf(window.frame.width >= sidebarBreakpoint, "This run opens the phone's drawer; on this display the list is a column with no Menu button")
  }

  // MARK: Evidence

  func attachScreenshot(_ name: String) {
    let attachment = XCTAttachment(screenshot: app.screenshot())
    attachment.name = name
    attachment.lifetime = .keepAlways
    add(attachment)
  }
}
