import XCTest
import SwiftUI
import Weave
import SWCSync
@testable import SWCFeatures

/// The screens that used to stretch edge to edge, at iPad widths on fixture
/// data. SwiftUI draws most of them without UIKit views to measure, so each
/// test reads the render: everything that is not canvas must sit inside the
/// readable width and be centered. The sidebar is hidden, so the screen has
/// the whole width and any stretching shows.
nonisolated final class IPadLayoutTests: XCTestCase {
  private static let sizes = [CGSize(width: 820, height: 1180), CGSize(width: 1180, height: 820), CGSize(width: 1376, height: 1032)]

  override func setUp() {
    super.setUp()
    Self.clearLayoutChoices()
  }

  override func tearDown() {
    Self.clearLayoutChoices()
    super.tearDown()
  }

  @MainActor func testMachinesStayReadable() throws {
    try check("machines", scenario: .default, maxWidth: WeaveSize.readableColumn) { model, router in
      router.isSidebarCollapsed = true
      router.push(.machines)
      XCTAssertFalse(model.machines.isEmpty)
    }
  }

  @MainActor func testMachineDetailStaysReadable() throws {
    try check("machine", scenario: .default, maxWidth: WeaveSize.readableColumn) { model, router in
      router.isSidebarCollapsed = true
      router.push(.machine(try XCTUnwrap(model.machines.first).id))
    }
  }

  @MainActor func testOverviewRowsStayReadable() throws {
    try check("overview", scenario: .default, maxWidth: WeaveSize.readableColumn) { model, router in
      router.isSidebarCollapsed = true
      router.push(.overview(try XCTUnwrap(model.projects.first { !model.threads(in: $0.ref).isEmpty }).ref))
    }
  }

  @MainActor func testPairingFormStaysReadable() throws {
    try check("pairing", scenario: .default, maxWidth: WeaveSize.readableForm) { _, router in
      router.isSidebarCollapsed = true
      router.push(.pair)
    }
  }

  /// Nothing is paired: the empty list column leaves without the person's
  /// choice being written, and the welcome screen and its buttons share one
  /// centered column.
  @MainActor func testFirstRunHidesTheEmptyColumn() throws {
    try check("first run", scenario: .empty, maxWidth: WeaveSize.readableForm, reach: 0.97) { model, router in
      XCTAssertTrue(model.machines.isEmpty)
      XCTAssertFalse(router.isSidebarCollapsed)
    }
    XCTAssertFalse(UserDefaults.standard.bool(forKey: AppRouter.sidebarCollapsedKey), "Hiding the empty column must not hide the list for good")
  }

  /// The recovery card is one narrow card in the middle of the transcript,
  /// not a line of text across it under the header.
  @MainActor func testRecoveryCardIsNarrowAndCentered() throws {
    let card = WeaveSize.readableMessage + WeaveSpacing.s6 * 2
    let frames = try check("recovery", scenario: .offlineRecovery, maxWidth: card, minWidth: 240, reach: 0.7) { _, router in
      router.isSidebarCollapsed = true
    }
    // On a tall iPad a card hanging from the top would start near 160.
    XCTAssertGreaterThan(try XCTUnwrap(frames.first).minY, 260, "The card hangs from the top")
  }

  // MARK: Helpers

  private static func clearLayoutChoices() {
    for key in ["swc.chatColumnWidth", "swc.sidebarCollapsed", "swc.listColumnWidth", "swc.detailCollapsed", "swc.coordinatorBeside"] {
      UserDefaults.standard.removeObject(forKey: key)
    }
  }

  /// Opens a screen, then renders it at every size. `reach` is how far down
  /// the render is read: a screen with a composer stops above it.
  @discardableResult
  @MainActor private func check(_ name: String, scenario: FixtureScenario, maxWidth: CGFloat, minWidth: CGFloat = 400, reach: CGFloat = 0.6, open: (AppModel, AppRouter) throws -> Void) throws -> [CGRect] {
    let engine = FixtureEngine(scenario: scenario)
    engine.latency = .zero
    engine.streamDelay = .zero
    let model = AppModel(engine: engine)
    XCTAssertTrue(waitFor { !model.isLoading })
    let router = AppBootstrap.router(for: model)
    // The column would hold a chat; the detail alone is under test.
    router.showsCoordinatorBeside = false
    router.appearanceOverride = .light

    let host = UIHostingController(rootView: RootView(model: model))
    let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.first as? UIWindowScene)
    let previous = scene.windows.first(where: \.isKeyWindow)
    let window = UIWindow(windowScene: scene)
    window.rootViewController = host
    window.makeKeyAndVisible()
    defer {
      window.isHidden = true
      window.rootViewController = nil
      previous?.makeKey()
    }
    try open(model, router)

    var frames: [CGRect] = []
    for size in Self.sizes {
      let context = "\(name) at \(Int(size.width))x\(Int(size.height))"
      host.view.frame = CGRect(origin: .zero, size: size)
      host.view.layoutIfNeeded()
      // Past the push, the column's slide and the scroll indicators.
      RunLoop.current.run(until: Date().addingTimeInterval(2))
      // A simulator that reports a hardware keyboard focuses the composer as a
      // chat opens and still shows the software keyboard, which lifts the
      // composer into the part of the render that is read.
      window.endEditing(true)
      RunLoop.current.run(until: Date().addingTimeInterval(1))
      let image = render(host.view)
      let attachment = XCTAttachment(image: image)
      attachment.name = context
      attachment.lifetime = .keepAlways
      add(attachment)
      let drawn = try XCTUnwrap(drawnBounds(in: image, below: 130, above: size.height * reach), "Nothing drawn: \(context)")
      print("layout \(context): \(Int(drawn.minX))...\(Int(drawn.maxX))")
      XCTAssertLessThanOrEqual(drawn.width, maxWidth + 2, context)
      XCTAssertGreaterThan(drawn.width, minWidth, "\(context) lost its content")
      XCTAssertEqual(drawn.midX, size.width / 2, accuracy: 40, "\(context) is off center")
      frames.append(drawn)
    }
    return frames
  }

  @MainActor private func render(_ view: UIView) -> UIImage {
    let format = UIGraphicsImageRendererFormat()
    format.scale = 1
    format.opaque = true
    return UIGraphicsImageRenderer(bounds: view.bounds, format: format).image { _ in
      view.drawHierarchy(in: view.bounds, afterScreenUpdates: true)
    }
  }

  /// The bounds of everything that differs from the canvas between two
  /// heights. The canvas is read beside the content, clear of the edge.
  @MainActor private func drawnBounds(in image: UIImage, below top: CGFloat, above bottom: CGFloat) -> CGRect? {
    guard let source = image.cgImage else { return nil }
    let width = source.width, height = source.height
    var pixels = [UInt8](repeating: 0, count: width * height * 4)
    let drawn = pixels.withUnsafeMutableBytes { buffer -> Bool in
      guard let context = CGContext(data: buffer.baseAddress, width: width, height: height, bitsPerComponent: 8, bytesPerRow: width * 4, space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { return false }
      context.draw(source, in: CGRect(x: 0, y: 0, width: width, height: height))
      return true
    }
    guard drawn else { return nil }
    let rows = Int(top)..<min(Int(bottom), height)
    let canvas = (rows.lowerBound * width + width - 20) * 4
    var minX = width, maxX = -1, minY = height, maxY = -1
    for y in rows {
      // The outermost points can hold a scroll indicator.
      for x in 12..<(width - 12) {
        let pixel = (y * width + x) * 4
        let differs = (0..<3).contains { abs(Int(pixels[pixel + $0]) - Int(pixels[canvas + $0])) > 4 }
        guard differs else { continue }
        minX = min(minX, x); maxX = max(maxX, x)
        minY = min(minY, y); maxY = max(maxY, y)
      }
    }
    guard maxX >= 0 else { return nil }
    return CGRect(x: minX, y: minY, width: maxX - minX + 1, height: maxY - minY + 1)
  }

  @MainActor private func waitFor(timeout: TimeInterval = 5, _ condition: () -> Bool) -> Bool {
    let deadline = Date().addingTimeInterval(timeout)
    while Date() < deadline {
      if condition() { return true }
      RunLoop.current.run(until: Date().addingTimeInterval(0.05))
    }
    return condition()
  }
}
