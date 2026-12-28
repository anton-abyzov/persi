import Foundation
import SWCTransport
import UniformTypeIdentifiers
#if os(iOS)
import Photos
#endif

/// The rules for taking a picture out of a chat: what its bytes are, what the
/// copy is called, how large it may be and what a failure means. No network,
/// no Photos, so `swift test` covers it on a Mac.
nonisolated enum PictureExport {
  /// A picture larger than this is refused instead of held in memory.
  static let maxBytes = 64 * 1024 * 1024

  enum Failure: Error, Equatable, Sendable {
    /// The machine or site answered with this status instead of the file.
    case badStatus(Int)
    case notAPicture
    /// A picture Photos cannot hold, such as an SVG.
    case unsupported
    case tooLarge
    case transport
    case noSpace
    case restricted
    /// The machine is offline or cannot serve the file.
    case unavailable
    case other
  }

  enum SaveResult: Equatable, Sendable {
    case saved
    case denied
    case failed(Failure)
  }

  static let avif = UTType(filenameExtension: "avif", conformingTo: .image) ?? .image

  /// What the bytes are, or nil when they are not a picture. Only the bytes
  /// decide: a page, an error text or another file served under a picture's
  /// name is refused. SVG has no signature, so it also needs its name or type.
  static func type(head: Data, mime: String?, name: String) -> UTType? {
    if let sniffed = sniff(head) { return sniffed }
    let saysSVG = mime?.lowercased().hasPrefix("image/svg") == true || (name as NSString).pathExtension.lowercased() == "svg"
    return saysSVG && looksLikeSVG(head) ? .svg : nil
  }

  static func sniff(_ head: Data) -> UTType? {
    let bytes = [UInt8](head.prefix(12))
    func ascii(_ range: Range<Int>) -> String {
      bytes.count >= range.upperBound ? String(decoding: bytes[range], as: UTF8.self) : ""
    }
    if bytes.starts(with: [0x89, 0x50, 0x4E, 0x47]) { return .png }
    if bytes.starts(with: [0xFF, 0xD8, 0xFF]) { return .jpeg }
    if ascii(0..<4) == "GIF8" { return .gif }
    if ascii(0..<4) == "RIFF", ascii(8..<12) == "WEBP" { return .webP }
    if bytes.starts(with: [0x49, 0x49, 0x2A, 0x00]) || bytes.starts(with: [0x4D, 0x4D, 0x00, 0x2A]) { return .tiff }
    if bytes.count >= 6, ascii(0..<2) == "BM", bytes[2...5].contains(where: { $0 != 0 }) { return .bmp }
    guard ascii(4..<8) == "ftyp" else { return nil }
    switch ascii(8..<12) {
    case "avif", "avis": return avif
    case "heic", "heix", "hevc", "hevx", "heim", "heis", "mif1", "msf1": return .heic
    default: return nil
    }
  }

  /// An SVG document: it opens as XML or with the tag itself, has the tag, and is not a page.
  private static func looksLikeSVG(_ head: Data) -> Bool {
    let text = String(decoding: head, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    guard text.hasPrefix("<svg") || text.hasPrefix("<?xml") || text.hasPrefix("<!doctype svg") || text.hasPrefix("<!--") else { return false }
    return text.contains("<svg") && !text.contains("<html") && !text.contains("<body")
  }

  /// Photos holds raster pictures; a vector file can only be shared.
  static func canSaveToPhotos(_ type: UTType) -> Bool {
    [UTType.png, .jpeg, .gif, .webP, .heic, .tiff, .bmp, avif].contains(type)
  }

  /// Whether a file with this name may go to Photos, before its bytes are known: anything but a vector file.
  static func canSaveToPhotos(name: String) -> Bool {
    (name as NSString).pathExtension.lowercased() != "svg"
  }

  /// The name of the copy: the last path component, with an extension that
  /// matches the bytes. Never empty, hidden or a path.
  static func fileName(suggested: String, type: UTType) -> String {
    let last = suggested.split(whereSeparator: { $0 == "/" || $0 == "\\" }).last.map(String.init) ?? ""
    let banned = CharacterSet.controlCharacters.union(.newlines).union(CharacterSet(charactersIn: ":?#"))
    let clean = String(String.UnicodeScalarView(last.unicodeScalars.filter { !banned.contains($0) }))
    let written = (clean as NSString).pathExtension
    let writtenType = written.isEmpty ? nil : UTType(filenameExtension: written)
    var stem = writtenType?.conforms(to: .image) == true ? (clean as NSString).deletingPathExtension : clean
    stem = stem.trimmingCharacters(in: CharacterSet(charactersIn: ". "))
    while stem.utf8.count > 120 { stem.removeLast() }
    let ext = writtenType == type && !written.isEmpty ? written.lowercased() : (type.preferredFilenameExtension ?? "img")
    return "\(stem.isEmpty ? "Picture" : stem).\(ext)"
  }

  /// Nil when an answer carries a file that may be read.
  static func check(status: Int, expectedLength: Int64) -> Failure? {
    guard (200..<300).contains(status) else { return .badStatus(status) }
    return expectedLength > Int64(maxBytes) ? .tooLarge : nil
  }

  /// What a Photos error means. The codes are `PHPhotosError`'s, kept as
  /// numbers so this needs no Photos.
  static func result(domain: String, code: Int) -> SaveResult {
    guard domain == "PHPhotosErrorDomain" else { return .failed(.other) }
    switch code {
    case 3311: return .denied
    case 3310: return .failed(.restricted)
    case 3305: return .failed(.noSpace)
    case 3302, 3303: return .failed(.unsupported)
    default: return .failed(.other)
    }
  }

  /// One sentence for the person, naming the reason.
  static func message(for failure: Failure) -> String {
    switch failure {
    case .badStatus(404), .badStatus(410): "This picture is no longer on that machine."
    case .badStatus(401), .badStatus(403): "That machine refused to share this picture."
    case let .badStatus(code): "The picture couldn't be loaded (error \(code))."
    case .notAPicture: "This file isn't a picture."
    case .unsupported: "Photos can't hold this kind of picture. Use Share instead."
    case .tooLarge: "This picture is over 64 MB, too large to save from here."
    case .transport: "The picture couldn't be loaded. Check the connection and try again."
    case .noSpace: "There isn't enough space on this \(DeviceKind.current.noun) to save the picture."
    case .restricted: "Saving to Photos is restricted on this \(DeviceKind.current.noun)."
    case .unavailable: "This picture is on a machine that isn't connected."
    case .other: "That didn't work. Try again."
    }
  }

  /// Where staged copies live until they are saved or shared.
  static var stagingFolder: URL {
    FileManager.default.temporaryDirectory.appendingPathComponent("picture-export", isDirectory: true)
  }

  /// Removes copies a closed app left behind.
  static func sweep() { try? FileManager.default.removeItem(at: stagingFolder) }
}

/// A picture's bytes in a temporary file of its own folder, named for sharing.
nonisolated struct StagedPicture: Sendable, Equatable, Identifiable {
  let url: URL
  let type: UTType
  var id: URL { url }
  var name: String { url.lastPathComponent }

  func remove() { try? FileManager.default.removeItem(at: url.deletingLastPathComponent()) }
}

/// Where a picture's bytes come from.
nonisolated enum PictureSource: Sendable {
  /// A signed URL on the conversation's machine, or a picture on the web.
  case remote(URLRequest)
  /// Bytes the app already holds.
  case data(Data, mime: String?)
}

/// Fetches a picture's original bytes and stages them. It keeps no cookies and no cache.
nonisolated struct PictureDownloader: Sendable {
  var configuration: @Sendable () -> URLSessionConfiguration = { .ephemeral }
  var folder: URL = PictureExport.stagingFolder

  func stage(_ source: PictureSource, name: String) async throws -> StagedPicture {
    switch source {
    case let .data(data, mime):
      return try await write(data, mime: mime, name: name)
    case let .remote(request):
      guard let scheme = request.url?.scheme?.lowercased(), scheme == "https" || scheme == "http" else {
        throw PictureExport.Failure.unavailable
      }
      let (data, mime) = try await fetch(request)
      try Task.checkCancellation()
      return try await write(data, mime: mime, name: name)
    }
  }

  private func fetch(_ request: URLRequest) async throws -> (Data, String?) {
    try Task.checkCancellation()
    let settings = configuration()
    settings.urlCache = nil
    settings.httpShouldSetCookies = false
    settings.timeoutIntervalForResource = 120
    let collector = PictureCollector()
    let session = URLSession(configuration: settings, delegate: collector, delegateQueue: nil)
    defer { session.invalidateAndCancel() }
    let task = session.dataTask(with: request)
    return try await withTaskCancellationHandler {
      try await withCheckedThrowingContinuation { continuation in
        // A cancellation can land before this line; the collector then answers at once.
        collector.start(continuation)
        if Task.isCancelled {
          collector.finish(.failure(CancellationError()))
        } else {
          task.resume()
        }
      }
    } onCancel: {
      task.cancel()
      collector.finish(.failure(CancellationError()))
    }
  }

  /// Off the caller's actor: a large picture is not written on the main thread.
  @concurrent private func write(_ data: Data, mime: String?, name: String) async throws -> StagedPicture {
    guard data.count <= PictureExport.maxBytes else { throw PictureExport.Failure.tooLarge }
    guard let type = PictureExport.type(head: data.prefix(4096), mime: mime, name: name) else {
      throw PictureExport.Failure.notAPicture
    }
    let own = folder.appendingPathComponent(UUID().uuidString, isDirectory: true)
    let url = own.appendingPathComponent(PictureExport.fileName(suggested: name, type: type))
    do {
      try FileManager.default.createDirectory(at: own, withIntermediateDirectories: true)
      try data.write(to: url, options: .atomic)
    } catch {
      try? FileManager.default.removeItem(at: own)
      throw PictureExport.Failure.noSpace
    }
    return StagedPicture(url: url, type: type)
  }
}

#if os(iOS)
/// Adds a staged picture to the photo library with add-only access. The file
/// goes in as it is, so a GIF stays animated and nothing is re-encoded.
nonisolated enum PhotoSaver {
  static func save(_ picture: StagedPicture) async -> PictureExport.SaveResult {
    guard PictureExport.canSaveToPhotos(picture.type) else { return .failed(.unsupported) }
    switch await PHPhotoLibrary.requestAuthorization(for: .addOnly) {
    case .authorized, .limited: break
    case .restricted: return .failed(.restricted)
    default: return .denied
    }
    let url = picture.url
    let name = picture.name
    do {
      // Photos runs the block on its own queue, so it must not inherit an actor.
      try await PHPhotoLibrary.shared().performChanges { @Sendable in
        let options = PHAssetResourceCreationOptions()
        options.originalFilename = name
        PHAssetCreationRequest.forAsset().addResource(with: .photo, fileURL: url, options: options)
      }
      return .saved
    } catch {
      let error = error as NSError
      return PictureExport.result(domain: error.domain, code: error.code)
    }
  }
}
#endif

/// Gathers one answer's bytes as they arrive and stops at the first sign of a
/// refusal or of a file over the limit, so neither is read to the end. It
/// answers exactly once, whichever comes first: the end, a failure or a cancellation.
private nonisolated final class PictureCollector: NSObject, URLSessionDataDelegate, @unchecked Sendable {
  private typealias Answer = Result<(Data, String?), Error>
  private let lock = NSLock()
  private var continuation: CheckedContinuation<(Data, String?), Error>?
  private var answer: Answer?
  private var data = Data()
  private var mime: String?
  private var failure: PictureExport.Failure?

  func start(_ continuation: CheckedContinuation<(Data, String?), Error>) {
    let ready: Answer? = lock.withLock {
      if answer == nil { self.continuation = continuation }
      return answer
    }
    if let ready { continuation.resume(with: ready) }
  }

  /// The first answer wins; later ones are dropped.
  func finish(_ result: Result<(Data, String?), Error>) {
    let waiting: CheckedContinuation<(Data, String?), Error>? = lock.withLock {
      guard answer == nil else { return nil }
      answer = result
      data = Data()
      defer { continuation = nil }
      return continuation
    }
    waiting?.resume(with: result)
  }

  func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse) async -> URLSession.ResponseDisposition {
    guard let http = response as? HTTPURLResponse else {
      lock.withLock { failure = .transport }
      return .cancel
    }
    if let refusal = PictureExport.check(status: http.statusCode, expectedLength: http.expectedContentLength) {
      lock.withLock { failure = refusal }
      return .cancel
    }
    lock.withLock {
      mime = http.mimeType
      if http.expectedContentLength > 0 { data.reserveCapacity(Int(http.expectedContentLength)) }
    }
    return .allow
  }

  func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive chunk: Data) {
    // The stated length can be absent or wrong, so the count is the limit.
    let over = lock.withLock {
      guard failure == nil, answer == nil else { return true }
      data.append(chunk)
      if data.count > PictureExport.maxBytes {
        failure = .tooLarge
        data = Data()
      }
      return failure != nil
    }
    if over { dataTask.cancel() }
  }

  func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
    let (failure, data, mime) = lock.withLock { (self.failure, self.data, self.mime) }
    if let failure {
      finish(.failure(failure))
    } else if let error {
      finish(.failure((error as? URLError)?.code == .cancelled ? CancellationError() as Error : PictureExport.Failure.transport))
    } else {
      finish(.success((data, mime)))
    }
  }
}
