import PhotosUI
import SwiftUI
import SWCSync
import Weave
#if canImport(UIKit)
import UIKit
#endif

/// Pictures, videos and files on a user message: the local preview while sending, then the machine's copy.
struct MessageAttachments: View {
  let attachments: [TranscriptAttachment]
  let environmentId: String

  private var media: [TranscriptAttachment] { attachments.filter { $0.isImage || $0.isVideo } }
  private var files: [TranscriptAttachment] { attachments.filter { !$0.isImage && !$0.isVideo } }

  var body: some View {
    VStack(alignment: .trailing, spacing: WeaveSpacing.s2) {
      let size = MediaTile.size(count: media.count)
      // Rows fill from the trailing edge, so a last odd tile sits under the bubble's corner.
      ForEach(MediaTile.rows(media), id: \.first?.id) { row in
        HStack(spacing: WeaveSpacing.s2) {
          ForEach(row) { attachment in
            if attachment.isVideo {
              MessageVideo(attachment: attachment, environmentId: environmentId, size: size)
            } else {
              MessageImage(attachment: attachment, environmentId: environmentId, size: size)
            }
          }
        }
      }
      ForEach(files) { MessageFile(attachment: $0, environmentId: environmentId) }
    }
    .frame(maxWidth: .infinity, alignment: .trailing)
    .padding(.leading, 56)
  }
}

/// How photos and videos sit on a message: one or two stand alone at full size,
/// more share rows of two, so a full message of ten stays about a screen tall.
enum MediaTile {
  static let full = CGSize(width: 220, height: 165)
  static let half = CGSize(width: 106, height: 106)

  static func size(count: Int) -> CGSize { count > 2 ? half : full }

  static func rows<Item>(_ items: [Item]) -> [[Item]] {
    let width = items.count > 2 ? 2 : 1
    return stride(from: 0, to: items.count, by: width).map { Array(items[$0..<min($0 + width, items.count)]) }
  }
}

private struct MessageImage: View {
  let attachment: TranscriptAttachment
  let environmentId: String
  var size = MediaTile.full

  @Environment(AppModel.self) private var model
  @State private var url: URL?
  @State private var failed = false
  @State private var loaded = false
  @State private var enlarged = false

  /// Only a picture that is on screen can open; a failed or loading one stays put.
  private var canEnlarge: Bool { attachment.preview != nil || loaded }

  var body: some View {
    Button { enlarged = true } label: {
      content
        .frame(width: size.width, height: size.height)
        .background(Color.weave.sunken)
        .clipShape(RoundedRectangle(cornerRadius: WeaveRadius.bubble, style: .continuous))
        // A picture that fills its tile overflows it; only the tile takes taps.
        .contentShape(Rectangle())
    }
      .buttonStyle(PressableStyle())
      .disabled(!canEnlarge)
      .accessibilityLabel("Photo, \(attachment.name)")
      .accessibilityHint(canEnlarge ? "Opens the photo" : "")
      .accessibilityIdentifier("message.attachment")
      .imageViewerCover(isPresented: $enlarged) {
        AttachmentImageViewer(name: attachment.name, preview: attachment.preview, url: url) {
          // The machine's copy is the full picture; the preview is a small one made for sending.
          if let url = try await model.engine.attachmentURL(attachment, on: environmentId) {
            return try PictureExporter.source(for: url)
          }
          return attachment.preview.map { .data($0, mime: attachment.mimeType) }
        }
      }
      // Keyed on the connection too, so a picture that failed loads after a reconnect.
      .task(id: "\(attachment.id)-\(model.machine(environmentId)?.status.isOnline == true)") {
        guard attachment.preview == nil, !loaded else { return }
        url = nil
        failed = false
        do {
          url = try await model.engine.attachmentURL(attachment, on: environmentId)
          failed = url == nil
        } catch { failed = true }
      }
  }

  @ViewBuilder private var content: some View {
    if let preview = attachment.preview, let image = PlatformImage(preview) {
      image.resizable().scaledToFill()
    } else if failed {
      Image(systemName: "photo").foregroundStyle(Color.weave.muted)
    } else {
      AsyncImage(url: url) { phase in
        switch phase {
        case let .success(image): image.resizable().scaledToFill().onAppear { loaded = true }
        case .failure: Image(systemName: "photo").foregroundStyle(Color.weave.muted)
        case .empty: ProgressView()
        @unknown default: ProgressView()
        }
      }
    }
  }
}

/// A non-image attachment on a user message. The machine serves it, and the system opens it.
private struct MessageFile: View {
  let attachment: TranscriptAttachment
  let environmentId: String

  @Environment(AppModel.self) private var model
  @Environment(AppRouter.self) private var router
  @Environment(\.openURL) private var openURL
  @State private var opening = false

  private struct Unavailable: LocalizedError {
    var errorDescription: String? { "This file is on a machine that isn't connected." }
  }

  var body: some View {
    Button(action: open) {
      Label(attachment.name, systemImage: "doc")
        .font(.weave(.callout))
        .foregroundStyle(Color.weave.muted)
        .frame(minHeight: WeaveSize.minTap)
        .contentShape(Rectangle())
    }
    .buttonStyle(PressableStyle())
    .disabled(opening)
    .accessibilityHint("Opens the file")
    .accessibilityIdentifier("message.file")
  }

  private func open() {
    opening = true
    Task {
      defer { opening = false }
      do {
        guard let url = try await model.engine.attachmentURL(attachment, on: environmentId) else { throw Unavailable() }
        openURL(url)
      } catch { router.showError(error) }
    }
  }
}

/// How far a picture opened from a message can zoom.
enum ImageZoom {
  static let range: ClosedRange<CGFloat> = 1...5

  static func clamped(_ scale: CGFloat) -> CGFloat {
    min(max(scale, range.lowerBound), range.upperBound)
  }

  /// A double tap zooms in, and zooms back out from any zoomed state.
  static func afterDoubleTap(from scale: CGFloat) -> CGFloat {
    scale > range.lowerBound ? range.lowerBound : 2.5
  }
}

/// A message's picture on its own: pinch or double tap to zoom, drag to move while zoomed.
private struct AttachmentImageViewer: View {
  let name: String
  let preview: Data?
  let url: URL?
  /// The picture's full bytes, for Save and Share. Nil when no machine can serve them.
  let source: () async throws -> PictureSource?

  @Environment(\.dismiss) private var dismiss
  @State private var exporter = PictureExporter()
  @State private var scale: CGFloat = 1
  @State private var offset: CGSize = .zero
  @GestureState private var pinch: CGFloat = 1
  @GestureState private var pan: CGSize = .zero

  var body: some View {
    ZStack(alignment: .topTrailing) {
      Color.black.ignoresSafeArea()
      picture
        .scaleEffect(ImageZoom.clamped(scale * pinch))
        .offset(x: offset.width + pan.width, y: offset.height + pan.height)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .contentShape(Rectangle())
        .accessibilityLabel("Photo, \(name)")
        .accessibilityIdentifier("message.attachment.viewer")
        .gesture(magnify)
        .simultaneousGesture(move)
        .onTapGesture(count: 2) {
          withAnimation(.snappy) {
            scale = ImageZoom.afterDoubleTap(from: scale)
            offset = .zero
          }
        }
      HStack(spacing: 0) {
        PictureActionButtons(exporter: exporter, canSave: PictureExport.canSaveToPhotos(name: name), identifierPrefix: "message.attachment") { action in
          exporter.run(action, name: name, source: source)
        }
        Button { dismiss() } label: {
          Image(systemName: "xmark")
            .font(.system(size: 17, weight: .semibold))
            .frame(width: WeaveSize.minTap, height: WeaveSize.minTap)
            .contentShape(Rectangle())
        }
        .buttonStyle(PressableStyle())
        .accessibilityLabel("Close")
        .accessibilityIdentifier("message.attachment.close")
      }
      .foregroundStyle(.white)
      .tint(.white)
      .padding(WeaveSpacing.s2)
    }
    .pictureExport(exporter)
  }

  @ViewBuilder private var picture: some View {
    if let preview, let image = PlatformImage(preview) {
      image.resizable().scaledToFit()
    } else {
      AsyncImage(url: url) { phase in
        switch phase {
        case let .success(image): image.resizable().scaledToFit()
        case .failure: Image(systemName: "photo").foregroundStyle(.white)
        case .empty: ProgressView().tint(.white)
        @unknown default: ProgressView().tint(.white)
        }
      }
    }
  }

  private var magnify: some Gesture {
    MagnifyGesture()
      .updating($pinch) { value, state, _ in state = value.magnification }
      .onEnded { value in
        scale = ImageZoom.clamped(scale * value.magnification)
        if scale == ImageZoom.range.lowerBound { offset = .zero }
      }
  }

  /// Off until zoomed in, so a resting picture has nothing to drag.
  private var move: some Gesture {
    DragGesture(minimumDistance: scale > ImageZoom.range.lowerBound ? 0 : .infinity)
      .updating($pan) { value, state, _ in state = value.translation }
      .onEnded { value in
        offset.width += value.translation.width
        offset.height += value.translation.height
      }
  }
}

private extension View {
  /// Full screen on iOS. The Mac build this package also compiles for has only sheets.
  @ViewBuilder func imageViewerCover<Content: View>(isPresented: Binding<Bool>, @ViewBuilder content: @escaping () -> Content) -> some View {
    #if os(iOS)
    fullScreenCover(isPresented: isPresented, content: content)
    #else
    sheet(isPresented: isPresented, content: content)
    #endif
  }
}

/// The photos and videos waiting to be sent, above the composer.
struct ComposerAttachmentStrip: View {
  let images: [OutgoingMedia]
  let isLoading: Bool
  let onRemove: (OutgoingMedia) -> Void

  var body: some View {
    ScrollView(.horizontal, showsIndicators: false) {
      HStack(spacing: WeaveSpacing.s2) {
        ForEach(images) { image in
          ZStack(alignment: .topTrailing) {
            Group {
              if let picture = PlatformImage(image.preview) {
                picture.resizable().scaledToFill()
              } else {
                Color.weave.sunken
              }
            }
            .frame(width: 64, height: 64)
            .overlay {
              if image.isVideo {
                Image(systemName: "play.fill")
                  .font(.system(size: 14, weight: .semibold))
                  .foregroundStyle(.white)
                  .padding(7)
                  .background(.black.opacity(0.55), in: Circle())
              }
            }
            .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
            .accessibilityElement()
            .accessibilityLabel(image.isVideo ? "Video" : "Photo")
            .accessibilityIdentifier(image.isVideo ? "composer.attachment.video" : "composer.attachment.photo")
            Button { onRemove(image) } label: {
              Image(systemName: "xmark.circle.fill")
                .font(.system(size: 20))
                .symbolRenderingMode(.palette)
                .foregroundStyle(.white, .black.opacity(0.65))
                .frame(width: WeaveSize.minTap, height: WeaveSize.minTap, alignment: .topTrailing)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(image.isVideo ? "Remove video" : "Remove photo")
          }
          .frame(width: 64, height: 64)
        }
        if isLoading {
          ProgressView()
            .frame(width: 64, height: 64)
            .accessibilityLabel("Preparing attachment")
        }
      }
      .padding(.horizontal, WeaveSpacing.s2)
    }
    .accessibilityIdentifier("composer.attachments")
  }
}

/// A `SwiftUI.Image` from encoded bytes on either platform this package builds for.
func PlatformImage(_ data: Data) -> Image? {
  #if canImport(UIKit)
  UIImage(data: data).map(Image.init(uiImage:))
  #else
  NSImage(data: data).map(Image.init(nsImage:))
  #endif
}
