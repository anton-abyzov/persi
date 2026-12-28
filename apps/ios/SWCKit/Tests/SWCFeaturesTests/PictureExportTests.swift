import Foundation
import Testing
import UniformTypeIdentifiers
@testable import SWCFeatures

/// Answers every request of a test session from `answer`; no network is touched.
private final class StubProtocol: URLProtocol, @unchecked Sendable {
  nonisolated(unsafe) static var answer: (@Sendable (URLRequest) -> (Int, [String: String], Data))?

  override class func canInit(with request: URLRequest) -> Bool { true }
  override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
  override func stopLoading() {}

  override func startLoading() {
    guard let url = request.url, let (status, headers, body) = Self.answer?(request),
          let response = HTTPURLResponse(url: url, statusCode: status, httpVersion: "HTTP/1.1", headerFields: headers) else {
      client?.urlProtocol(self, didFailWithError: URLError(.cannotConnectToHost))
      return
    }
    client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
    client?.urlProtocol(self, didLoad: body)
    client?.urlProtocolDidFinishLoading(self)
  }
}

@MainActor
@Suite("Saving a chat picture", .serialized)
struct PictureExportTests {
  private nonisolated static let png = Data([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0, 0, 0, 13])
  private nonisolated static let jpeg = Data([0xFF, 0xD8, 0xFF, 0xE0, 0, 16, 0x4A, 0x46, 0x49, 0x46, 0, 1])

  private func downloader(_ answer: @escaping @Sendable (URLRequest) -> (Int, [String: String], Data)) -> PictureDownloader {
    StubProtocol.answer = answer
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent("picture-export-tests-\(UUID().uuidString)")
    return PictureDownloader(configuration: {
      let configuration = URLSessionConfiguration.ephemeral
      configuration.protocolClasses = [StubProtocol.self]
      return configuration
    }, folder: folder)
  }

  private func request(_ address: String = "https://machine.example/api/assets/token/photo.png") throws -> PictureSource {
    .remote(URLRequest(url: try #require(URL(string: address))))
  }

  @Test func theBytesDecideTheType() {
    #expect(PictureExport.type(head: Self.png, mime: "image/jpeg", name: "a.jpg") == .png)
    #expect(PictureExport.type(head: Self.jpeg, mime: nil, name: "a.png") == .jpeg)
    #expect(PictureExport.sniff(Data("GIF89a......".utf8)) == .gif)
    #expect(PictureExport.sniff(Data("RIFF\u{0}\u{0}\u{0}\u{0}WEBPVP8 ".utf8)) == .webP)
    #expect(PictureExport.sniff(Data("\u{0}\u{0}\u{0}\u{1C}ftypavif".utf8)) == PictureExport.avif)
    #expect(PictureExport.sniff(Data("\u{0}\u{0}\u{0}\u{1C}ftypheic".utf8)) == .heic)
  }

  @Test func anErrorPageIsNotAPicture() {
    #expect(PictureExport.type(head: Data("<!doctype html><html>".utf8), mime: "image/png", name: "a.png") == nil)
    #expect(PictureExport.type(head: Data(#"{"error":"gone"}"#.utf8), mime: "image/png", name: "a.png") == nil)
    // A name or a stated type never makes other bytes a picture.
    for body in ["Not Found", "", "%PDF-1.7", "PK\u{3}\u{4}zip", #"<?xml version="1.0"?><Error><Code>AccessDenied</Code></Error>"#, "#!/bin/sh"] {
      #expect(PictureExport.type(head: Data(body.utf8), mime: "image/png", name: "a.png") == nil, "\(body)")
      #expect(PictureExport.type(head: Data(body.utf8), mime: "image/svg+xml", name: "a.svg") == nil, "\(body)")
    }
    #expect(PictureExport.type(head: Data("<html><body><svg></svg></body></html>".utf8), mime: "image/svg+xml", name: "a.svg") == nil)
    #expect(PictureExport.type(head: Data(#"<svg xmlns="http://www.w3.org/2000/svg">"#.utf8), mime: "image/svg+xml", name: "flow.svg") == .svg)
    #expect(PictureExport.type(head: Data(#"<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg">"#.utf8), mime: nil, name: "flow.svg") == .svg)
    #expect(PictureExport.type(head: Data(#"<svg xmlns="http://www.w3.org/2000/svg">"#.utf8), mime: "image/png", name: "flow.png") == nil)
  }

  @Test func onlyRasterPicturesGoToPhotos() {
    #expect(PictureExport.canSaveToPhotos(.png) && PictureExport.canSaveToPhotos(.gif) && PictureExport.canSaveToPhotos(.heic))
    #expect(!PictureExport.canSaveToPhotos(.svg))
    #expect(PictureExport.canSaveToPhotos(name: "Photo.JPG") && PictureExport.canSaveToPhotos(name: "IMG_0001"))
    #expect(!PictureExport.canSaveToPhotos(name: "release-flow.svg"))
  }

  @Test func theCopyIsNamedForItsBytes() {
    #expect(PictureExport.fileName(suggested: "/Users/sample/out/cat.png", type: .png) == "cat.png")
    #expect(PictureExport.fileName(suggested: "cat.png", type: .jpeg) == "cat.jpeg")
    #expect(PictureExport.fileName(suggested: "../../etc/passwd", type: .png) == "passwd.png")
    #expect(PictureExport.fileName(suggested: "", type: .png) == "Picture.png")
    #expect(PictureExport.fileName(suggested: ".hidden", type: .gif) == "hidden.gif")
    #expect(PictureExport.fileName(suggested: "a:b\n.PNG", type: .png) == "ab.png")
    #expect(PictureExport.fileName(suggested: String(repeating: "x", count: 400) + ".png", type: .png).utf8.count <= 124)
  }

  @Test func statusAndLengthAreChecked() {
    #expect(PictureExport.check(status: 200, expectedLength: 10) == nil)
    #expect(PictureExport.check(status: 206, expectedLength: -1) == nil)
    #expect(PictureExport.check(status: 404, expectedLength: 10) == .badStatus(404))
    #expect(PictureExport.check(status: 200, expectedLength: Int64(PictureExport.maxBytes) + 1) == .tooLarge)
  }

  @Test func photosErrorsBecomeAnswers() {
    #expect(PictureExport.result(domain: "PHPhotosErrorDomain", code: 3311) == .denied)
    #expect(PictureExport.result(domain: "PHPhotosErrorDomain", code: 3305) == .failed(.noSpace))
    #expect(PictureExport.result(domain: "PHPhotosErrorDomain", code: 3302) == .failed(.unsupported))
    #expect(PictureExport.result(domain: "NSCocoaErrorDomain", code: 4) == .failed(.other))
    for failure in [PictureExport.Failure.badStatus(404), .badStatus(500), .notAPicture, .unsupported, .tooLarge, .transport, .noSpace, .restricted, .unavailable, .other] {
      #expect(!PictureExport.message(for: failure).isEmpty)
    }
  }

  @Test func aDownloadIsStagedUnderItsOwnName() async throws {
    let body = Self.png + Data(repeating: 7, count: 200_000)
    let seen = LockedBox<URLRequest?>(nil)
    let loader = downloader { request in
      seen.set(request)
      return (200, ["Content-Type": "image/png"], body)
    }
    var source = URLRequest(url: try #require(URL(string: "https://machine.example/api/assets/token/photo.png")))
    source.setValue("Persi/1 (iOS)", forHTTPHeaderField: "User-Agent")
    let staged = try await loader.stage(.remote(source), name: "/Users/sample/out/photo.png")
    defer { staged.remove() }
    #expect(staged.name == "photo.png" && staged.type == .png)
    #expect(try Data(contentsOf: staged.url) == body)
    #expect(seen.get()?.value(forHTTPHeaderField: "User-Agent") == "Persi/1 (iOS)")
    // The token never becomes part of the file the share sheet receives.
    #expect(!staged.url.path.contains("token"))
    staged.remove()
    #expect(!FileManager.default.fileExists(atPath: staged.url.deletingLastPathComponent().path))
  }

  @Test func refusalsAndWrongFilesAreNamed() async throws {
    await #expect(throws: PictureExport.Failure.badStatus(404)) {
      _ = try await downloader { _ in (404, [:], Data("gone".utf8)) }.stage(request(), name: "photo.png")
    }
    await #expect(throws: PictureExport.Failure.notAPicture) {
      _ = try await downloader { _ in (200, ["Content-Type": "text/html"], Data("<html>Sign in</html>".utf8)) }.stage(request(), name: "photo.png")
    }
    await #expect(throws: PictureExport.Failure.tooLarge) {
      _ = try await downloader { _ in (200, ["Content-Length": "\(PictureExport.maxBytes + 1)"], Self.png) }.stage(request(), name: "photo.png")
    }
    await #expect(throws: PictureExport.Failure.unavailable) {
      _ = try await downloader { _ in (200, [:], Self.png) }.stage(request("file:///etc/hosts"), name: "hosts")
    }
  }

  @Test func aCancelledDownloadEndsAtOnce() async throws {
    let loader = downloader { _ in (200, [:], Self.png) }
    let source = try request()
    // Cancelled before it starts, and cancelled while it runs: neither may wait forever.
    for delay in [Duration.zero, .milliseconds(1)] {
      let task = Task { try await loader.stage(source, name: "photo.png") }
      if delay > .zero { try await Task.sleep(for: delay) }
      task.cancel()
      let outcome = await task.result
      if case let .success(staged) = outcome { staged.remove() }
    }
    let exporter = PictureExporter()
    exporter.downloader = loader
    exporter.run(.save, name: "photo.png") { source }
    exporter.cancel()
    for _ in 0..<20_000 where exporter.busy != nil { await Task.yield() }
    #expect(exporter.busy == nil && exporter.toast == nil)
  }

  @Test func bytesInHandAreStagedToo() async throws {
    let loader = downloader { _ in (500, [:], Data()) }
    let staged = try await loader.stage(.data(Self.jpeg, mime: "image/jpeg"), name: "IMG_0001.HEIC")
    defer { staged.remove() }
    #expect(staged.name == "IMG_0001.jpeg" && staged.type == .jpeg)
    await #expect(throws: PictureExport.Failure.notAPicture) {
      _ = try await loader.stage(.data(Data("hello".utf8), mime: nil), name: "notes")
    }
  }

  @Test func onlySampleDataFilesAreReadLocally() throws {
    #expect(throws: PictureExport.Failure.unavailable) {
      _ = try PictureExporter.source(for: URL(fileURLWithPath: "/etc/hosts"))
    }
    guard case let .remote(request) = try PictureExporter.source(for: try #require(URL(string: "https://machine.example/a.png"))) else {
      Issue.record("A machine URL is fetched, not read")
      return
    }
    #expect(request.value(forHTTPHeaderField: "User-Agent")?.isEmpty == false)
  }

  @Test func savingReportsEachOutcomeAndLeavesNothingBusy() async throws {
    for (result, expected) in [
      (PictureExport.SaveResult.saved, "Saved to Photos"),
      (.failed(.noSpace), PictureExport.message(for: .noSpace)),
    ] {
      let exporter = PictureExporter()
      exporter.downloader = downloader { _ in (200, [:], Self.png) }
      let saved = LockedBox<URL?>(nil)
      exporter.saver = { picture in
        saved.set(picture.url)
        return result
      }
      exporter.run(.save, name: "photo.png") { .data(Self.png, mime: nil) }
      #expect(exporter.busy == .save)
      for _ in 0..<2_000 where exporter.busy != nil { await Task.yield() }
      #expect(exporter.toast?.text == expected)
      let url = try #require(saved.get())
      #expect(!FileManager.default.fileExists(atPath: url.path))
    }

    let denied = PictureExporter()
    denied.saver = { _ in .denied }
    denied.run(.save, name: "photo.png") { .data(Self.png, mime: nil) }
    for _ in 0..<2_000 where denied.busy != nil { await Task.yield() }
    #expect(denied.showingDenied && denied.toast == nil)

    let offline = PictureExporter()
    offline.run(.share, name: "photo.png") { nil }
    for _ in 0..<2_000 where offline.busy != nil { await Task.yield() }
    #expect(offline.sharing == nil && offline.toast?.text == PictureExport.message(for: .unavailable))

    let sharing = PictureExporter()
    var close: (@MainActor () -> Void)?
    sharing.presentShare = { _, onClose in
      close = onClose
      return true
    }
    sharing.run(.share, name: "photo.png") { .data(Self.png, mime: nil) }
    for _ in 0..<2_000 where sharing.busy != nil { await Task.yield() }
    let picture = try #require(sharing.sharing)
    #expect(picture.name == "photo.png" && FileManager.default.fileExists(atPath: picture.url.path))
    // The copy lives exactly as long as the share sheet.
    close?()
    #expect(sharing.sharing == nil && !FileManager.default.fileExists(atPath: picture.url.path))
  }
}

private final class LockedBox<Value: Sendable>: @unchecked Sendable {
  private let lock = NSLock()
  private var value: Value
  init(_ value: Value) { self.value = value }
  func set(_ next: Value) { lock.withLock { value = next } }
  func get() -> Value { lock.withLock { value } }
}
