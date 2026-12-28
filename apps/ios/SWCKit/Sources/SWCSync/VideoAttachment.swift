import AVFoundation
import Foundation
import ImageIO
import UniformTypeIdentifiers

/// Where videos wait on this phone. A video is never held whole in memory: the
/// picker's copy lands here, the upload streams from here, and a video just sent
/// plays from here.
public enum OutgoingMediaStore {
  /// Emptied once per launch: drafts live in memory, so nothing refers to what
  /// an earlier launch left behind.
  public static let directory: URL = {
    let url = FileManager.default.temporaryDirectory.appending(path: "outgoing-media", directoryHint: .isDirectory)
    try? FileManager.default.removeItem(at: url)
    try? FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
    return url
  }()

  /// The folder, made again if the system cleared temporary files while the app was suspended.
  static func ensuredDirectory() -> URL {
    try? FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    return directory
  }

  /// Whether a staged video is still on this phone.
  public static func holds(_ file: URL) -> Bool {
    var isDirectory: ObjCBool = false
    return FileManager.default.fileExists(atPath: file.path, isDirectory: &isDirectory) && !isDirectory.boolValue
  }

  /// Removes a staged or prepared video that will not be sent.
  public static func discard(_ file: URL?) {
    if let file { try? FileManager.default.removeItem(at: file) }
  }

  public static var gone: PhotoAttachmentError {
    PhotoAttachmentError(errorDescription: "A video is no longer on this \(DeviceKind.current.generic). Remove it and attach it again.")
  }

  /// Copies a file the system lends for a moment (a picker's export, a camera
  /// recording, a document from Files) to a place that outlives the callback.
  public static func stage(_ source: URL) throws -> URL {
    let ext = source.pathExtension.isEmpty ? "mov" : source.pathExtension.lowercased()
    let staged = ensuredDirectory().appending(path: "\(UUID().uuidString).\(ext)")
    try FileManager.default.copyItem(at: source, to: staged)
    return staged
  }

  /// This phone's copy of an attachment, when it sent it since launch.
  public static func localFile(named name: String) -> URL? {
    // The name of someone else's attachment comes from the machine: only a bare file name is looked up.
    guard !name.isEmpty, !name.hasPrefix("."), !name.contains("/"), !name.contains("\0"),
          name == (name as NSString).lastPathComponent else { return nil }
    let url = directory.appending(path: name)
    return holds(url) ? url : nil
  }

  static func size(of url: URL) -> Int? {
    (try? url.resourceValues(forKeys: [.fileSizeKey]))?.fileSize
  }
}

public enum VideoAttachmentEncoder {
  /// Tried largest first, until the file fits what the machine accepts.
  static let presets = [AVAssetExportPreset1920x1080, AVAssetExportPreset1280x720, AVAssetExportPreset960x540, AVAssetExportPreset640x480]
  /// Containers sent as recorded. Anything else the system can play is rewritten as MP4.
  static let passthrough: [String: (ext: String, mimeType: String)] = [
    "mov": ("mov", "video/quicktime"), "qt": ("mov", "video/quicktime"),
    "mp4": ("mp4", "video/mp4"), "m4v": ("mp4", "video/mp4"),
  ]

  static let unreadable = PhotoAttachmentError(errorDescription: "This video could not be read. Try another one.")
  static let tooLong = PhotoAttachmentError(errorDescription: "This video is too long to send. Trim it and try again.")
  static let notPrepared = PhotoAttachmentError(errorDescription: "This video could not be prepared. Keep Persi open and try again.")

  /// Turns a staged file into a video ready to send, and removes the staged file.
  /// A video the machine would refuse for its size is compressed until it fits.
  public static func prepare(_ staged: URL, index: Int = 1, now: Date = Date(), maximumBytes: Int = MediaLimits.maximumVideoBytes) async throws -> OutgoingMedia {
    defer { try? FileManager.default.removeItem(at: staged) }
    let asset = AVURLAsset(url: staged)
    guard let size = OutgoingMediaStore.size(of: staged), size > 0,
          (try? await asset.load(.isPlayable)) == true else { throw unreadable }
    let preview = await poster(of: asset) ?? Data()
    // The name is also the file's name here, so each one is its own.
    let stem = "video-\(Int(now.timeIntervalSince1970))-\(index)-\(UUID().uuidString.prefix(4).lowercased())"

    if size <= maximumBytes, let kind = passthrough[staged.pathExtension.lowercased()] {
      let file = OutgoingMediaStore.ensuredDirectory().appending(path: "\(stem).\(kind.ext)")
      try FileManager.default.moveItem(at: staged, to: file)
      return OutgoingMedia(id: UUID().uuidString, name: file.lastPathComponent, mimeType: kind.mimeType, file: file, sizeBytes: size, preview: preview)
    }

    let file = OutgoingMediaStore.ensuredDirectory().appending(path: "\(stem).mp4")
    // An export that failed says nothing about the video's length: only one that
    // was written, or estimated, over the limit moves on to a smaller size.
    var failed = false
    for preset in presets {
      try Task.checkCancellation()
      guard let export = AVAssetExportSession(asset: asset, presetName: preset) else { continue }
      export.shouldOptimizeForNetworkUse = true
      // An estimate of zero means the system cannot tell; only a known overshoot skips the work.
      if let estimate = try? await export.estimatedOutputFileLengthInBytes, estimate > Int64(maximumBytes) { continue }
      try? FileManager.default.removeItem(at: file)
      do { try await export.export(to: file, as: .mp4) } catch is CancellationError { throw CancellationError() } catch {
        // Leaving the app interrupts an export, and a full disk stops it; a smaller size would not help.
        failed = true
        break
      }
      if let written = OutgoingMediaStore.size(of: file), written > 0, written <= maximumBytes {
        return OutgoingMedia(id: UUID().uuidString, name: file.lastPathComponent, mimeType: "video/mp4", file: file, sizeBytes: written, preview: preview)
      }
    }
    try? FileManager.default.removeItem(at: file)
    throw failed ? notPrepared : tooLong
  }

  /// A small still from the start of a video, upright.
  public static func poster(of url: URL) async -> Data? {
    await poster(of: AVURLAsset(url: url))
  }

  static func poster(of asset: AVAsset) async -> Data? {
    let generator = AVAssetImageGenerator(asset: asset)
    generator.appliesPreferredTrackTransform = true
    generator.maximumSize = CGSize(width: 640, height: 640)
    guard let image = try? await generator.image(at: .zero).image else { return nil }
    let output = NSMutableData()
    guard let destination = CGImageDestinationCreateWithData(output, UTType.jpeg.identifier as CFString, 1, nil) else { return nil }
    CGImageDestinationAddImage(destination, image, [kCGImageDestinationLossyCompressionQuality: 0.7] as CFDictionary)
    return CGImageDestinationFinalize(destination) ? output as Data : nil
  }
}
