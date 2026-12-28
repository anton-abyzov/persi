import AVFoundation
import CoreVideo
import Foundation
import SWCTransport
import SWCWire
import Testing
@testable import SWCSync

@MainActor
@Suite struct VideoAttachmentTests {
  /// A one second H.264 movie, written to a private folder.
  nonisolated static func movie(_ ext: String = "mov", width: Int = 320, height: Int = 240, noisy: Bool = false) async throws -> URL {
    let folder = FileManager.default.temporaryDirectory.appending(path: "video-tests-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    let url = folder.appending(path: "IMG_0042.\(ext.uppercased())")
    let writer = try AVAssetWriter(outputURL: url, fileType: ext == "mp4" ? .mp4 : .mov)
    let input = AVAssetWriterInput(mediaType: .video, outputSettings: [
      AVVideoCodecKey: AVVideoCodecType.h264, AVVideoWidthKey: width, AVVideoHeightKey: height,
      // Noise at a camera's bitrate: a file an export preset makes smaller.
      AVVideoCompressionPropertiesKey: [AVVideoAverageBitRateKey: noisy ? 40_000_000 : 400_000],
    ])
    let adaptor = AVAssetWriterInputPixelBufferAdaptor(assetWriterInput: input, sourcePixelBufferAttributes: [
      kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA, kCVPixelBufferWidthKey as String: width, kCVPixelBufferHeightKey as String: height,
    ])
    writer.add(input)
    #expect(writer.startWriting())
    writer.startSession(atSourceTime: .zero)
    for frame in 0..<10 {
      var buffer: CVPixelBuffer?
      CVPixelBufferCreate(nil, width, height, kCVPixelFormatType_32BGRA, nil, &buffer)
      let pixels = try #require(buffer)
      CVPixelBufferLockBaseAddress(pixels, [])
      if noisy, let base = CVPixelBufferGetBaseAddress(pixels) {
        arc4random_buf(base, CVPixelBufferGetDataSize(pixels))
      } else {
        memset(CVPixelBufferGetBaseAddress(pixels), Int32(frame * 20), CVPixelBufferGetDataSize(pixels))
      }
      CVPixelBufferUnlockBaseAddress(pixels, [])
      while !input.isReadyForMoreMediaData { try await Task.sleep(for: .milliseconds(5)) }
      #expect(adaptor.append(pixels, withPresentationTime: CMTime(value: CMTimeValue(frame), timescale: 10)))
    }
    input.markAsFinished()
    await writer.finishWriting()
    #expect(writer.status == .completed)
    return url
  }

  @Test func aVideoThatFitsIsSentAsRecordedUnderANeutralName() async throws {
    let staged = try OutgoingMediaStore.stage(try await Self.movie())
    let size = try #require(OutgoingMediaStore.size(of: staged))
    let video = try await VideoAttachmentEncoder.prepare(staged, index: 3)
    #expect(video.isVideo)
    #expect(video.mimeType == "video/quicktime")
    #expect(video.name.hasPrefix("video-") && video.name.hasSuffix("-3-\(video.name.split(separator: "-").last ?? "")"))
    #expect(video.name.hasSuffix(".mov") && !video.name.contains("IMG_0042"))
    #expect(video.sizeBytes == size && video.data.isEmpty)
    #expect(!video.preview.isEmpty)
    // The staged copy moved to its name, where a sent video is found again to play.
    #expect(!FileManager.default.fileExists(atPath: staged.path))
    #expect(OutgoingMediaStore.localFile(named: video.name) == video.file)
    #expect(video.transcriptAttachment.isVideo && !video.transcriptAttachment.isImage)
    // A container the system cannot play stays a file, opened outside the app.
    #expect(!TranscriptAttachment(id: "w", name: "screen.webm", mimeType: "video/webm", isImage: false).isVideo)
  }

  @Test func aVideoOverTheLimitIsCompressedToMp4OrRefused() async throws {
    let source = try await Self.movie("mp4", width: 1920, height: 1080, noisy: true)
    let size = try #require(OutgoingMediaStore.size(of: source))
    // Half the file forces the export down the presets until one fits.
    let video = try await VideoAttachmentEncoder.prepare(try OutgoingMediaStore.stage(source), maximumBytes: size / 2)
    #expect(video.mimeType == "video/mp4" && video.name.hasSuffix(".mp4"))
    #expect(video.sizeBytes > 0 && video.sizeBytes < size)
    #expect(video.sizeBytes == OutgoingMediaStore.size(of: try #require(video.file)))

    let staged = try OutgoingMediaStore.stage(source)
    await #expect(throws: VideoAttachmentEncoder.tooLong) { try await VideoAttachmentEncoder.prepare(staged, maximumBytes: 64) }
    #expect(!FileManager.default.fileExists(atPath: staged.path))
  }

  @Test func whatIsNotAVideoSaysSo() async throws {
    let file = OutgoingMediaStore.directory.appending(path: "\(UUID().uuidString).mov")
    try Data("not a movie".utf8).write(to: file)
    await #expect(throws: VideoAttachmentEncoder.unreadable) { try await VideoAttachmentEncoder.prepare(file) }
  }

  @Test func onlyABareNameFindsALocalCopy() throws {
    let file = OutgoingMediaStore.directory.appending(path: "video-1-1-abcd.mov")
    try Data([1]).write(to: file)
    defer { try? FileManager.default.removeItem(at: file) }
    #expect(OutgoingMediaStore.localFile(named: "video-1-1-abcd.mov") == file)
    #expect(OutgoingMediaStore.localFile(named: "../outgoing-media/video-1-1-abcd.mov") == nil)
    #expect(OutgoingMediaStore.localFile(named: "") == nil)
    #expect(OutgoingMediaStore.localFile(named: "/") == nil)
    #expect(OutgoingMediaStore.localFile(named: "missing.mov") == nil)
  }

  @Test func tenPhotosAlwaysFitTheMessageTotal() {
    #expect(MediaLimits.maximumPerMessage == 10)
    #expect(PhotoAttachmentEncoder.photoBudget * MediaLimits.maximumPerMessage <= PhotoAttachmentEncoder.maximumTotalBytes)
    #expect(MediaLimits.remaining(after: 7) == 3)
    #expect(MediaLimits.remaining(after: 12) == 0)
  }

  @Test func aLargerFileGetsMoreTimeToUpload() {
    #expect(MachineHTTP.uploadTimeout(bytes: 0) == .seconds(120))
    #expect(MachineHTTP.uploadTimeout(bytes: 50 * 1024 * 1024) == .seconds(520))
  }

  @Test func aVideoUploadsAsAFileFromDiskAndAnEleventhItemIsRefused() async throws {
    let tests = LiveEngineTests()
    let h = try await tests.harness()
    defer { h.engine.setActive(false) }
    #expect(await tests.loaded(h))
    h.machine.answer("attachments.createUploadUrl", with: #"{"attachmentId":"pending-vid-mov","relativeUrl":"/api/attachments/upload/tok.sig","expiresAt":1}"#)
    let video = try await VideoAttachmentEncoder.prepare(try OutgoingMediaStore.stage(try await Self.movie()))
    let thread = ChatTarget.thread(ThreadRef(environmentId: tests.env, threadId: "thr_1"))
    try await h.engine.send("", images: [video], to: thread)
    let ask = try #require(h.machine.payloads("attachments.createUploadUrl").first)
    #expect(ask["type"]?.stringValue == "file")
    #expect(ask["mimeType"]?.stringValue == "video/quicktime")
    #expect(ask["name"]?.stringValue == video.name)
    #expect(ask["sizeBytes"] == .number(Double(video.sizeBytes)))
    let upload = try #require(h.machine.uploads.values.first)
    #expect(upload.httpBody?.count == video.sizeBytes)
    #expect(upload.value(forHTTPHeaderField: "Content-Type") == "video/quicktime")
    let command = try #require(h.machine.payloads("orchestration.dispatchCommand").last)
    guard case let .array(sent)? = command["attachments"], let attachment = sent.first else { Issue.record("no attachment"); return }
    #expect(attachment["type"]?.stringValue == "file")
    #expect(attachment["id"]?.stringValue == "pending-vid-mov")
    #expect(attachment["mimeType"]?.stringValue == "video/quicktime")

    // A staged file the system cleared is reported before anything is asked of the machine.
    let lost = OutgoingMedia(id: "lost", name: "video-lost.mov", mimeType: "video/quicktime", file: OutgoingMediaStore.directory.appending(path: "video-lost.mov"), sizeBytes: 9, preview: Data())
    await #expect(throws: (any Error).self) { try await h.engine.send("", images: [lost], to: thread) }
    #expect(h.machine.payloads("attachments.createUploadUrl").count == 1)

    let asked = h.machine.payloads("attachments.createUploadUrl").count
    await #expect(throws: (any Error).self) {
      try await h.engine.send("", images: Array(repeating: video, count: 11), to: thread)
    }
    #expect(h.machine.payloads("attachments.createUploadUrl").count == asked)
  }
}
