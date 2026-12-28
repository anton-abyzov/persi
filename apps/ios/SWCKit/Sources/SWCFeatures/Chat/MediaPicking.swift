import CoreTransferable
import PhotosUI
import SwiftUI
import SWCSync
import UniformTypeIdentifiers
import Weave
#if canImport(UIKit)
import UIKit
#endif

/// What a picker hands over: a photo's bytes, or a video already copied to
/// `OutgoingMediaStore`, because a video is too large to pass around in memory.
nonisolated enum PickedMedia: Sendable, Equatable {
  case photo(Data)
  case video(URL)

  /// A Live Photo offers a movie beside its still; it is attached as the photo it looks like.
  static func isVideo(_ types: [UTType]) -> Bool {
    types.contains { $0.conforms(to: .movie) } && !types.contains { $0.conforms(to: .image) }
  }

  /// Reads a document from Files. Its type comes from the file, then from its name.
  static func load(document url: URL) -> PickedMedia? {
    let scoped = url.startAccessingSecurityScopedResource()
    defer { if scoped { url.stopAccessingSecurityScopedResource() } }
    let type = (try? url.resourceValues(forKeys: [.contentTypeKey]))?.contentType ?? UTType(filenameExtension: url.pathExtension)
    guard let type else { return nil }
    if isVideo([type]) { return (try? OutgoingMediaStore.stage(url)).map(PickedMedia.video) }
    guard type.conforms(to: .image), let data = try? Data(contentsOf: url) else { return nil }
    return .photo(data)
  }
}

/// A video from the Photos picker, copied out before the system takes its export back.
private nonisolated struct PickedMovie: Transferable {
  let url: URL

  static var transferRepresentation: some TransferRepresentation {
    FileRepresentation(importedContentType: .movie) { received in
      PickedMovie(url: try OutgoingMediaStore.stage(received.file))
    }
  }
}

extension View {
  /// The Attach button's choices: the system Photos picker, which runs out of
  /// process and needs no photo library permission, Files, and the camera where there is one.
  /// - Parameters:
  ///   - remaining: How many more photos or videos this message can take.
  ///   - onFull: Called instead of opening a picker when none fit.
  ///   - onPicked: What was read, how many could not be, and how many were left out for the limit.
  func attachmentPickers(isChoosing: Binding<Bool>, remaining: Int, memo: (() -> Void)? = nil, onFull: @escaping () -> Void, onLoading: @escaping (Bool) -> Void, onPicked: @escaping (_ media: [PickedMedia], _ failed: Int, _ leftOut: Int) -> Void) -> some View {
    modifier(AttachmentPickers(isChoosing: isChoosing, remaining: remaining, memo: memo, onFull: onFull, onLoading: onLoading, onPicked: onPicked))
  }
}

private struct AttachmentPickers: ViewModifier {
  @Binding var isChoosing: Bool
  let remaining: Int
  let memo: (() -> Void)?
  let onFull: () -> Void
  let onLoading: (Bool) -> Void
  let onPicked: ([PickedMedia], Int, Int) -> Void

  @State private var showingPhotos = false
  @State private var showingFiles = false
  @State private var showingCamera = false
  @State private var selection: [PhotosPickerItem] = []

  func body(content: Content) -> some View {
    content
      .confirmationDialog("Attach", isPresented: showingChoice, titleVisibility: .hidden) {
        if let memo { Button("Voice or Video Memo", action: memo) }
        Button("Photo Library") { open { showingPhotos = true } }
        Button("Choose Files") { open { showingFiles = true } }
        Button("Take Photo or Video") { open { showingCamera = true } }.disabled(!Self.hasCamera)
        Button("Cancel", role: .cancel) {}
      }
      .photosPicker(isPresented: $showingPhotos, selection: $selection, maxSelectionCount: max(1, remaining), matching: .any(of: [.images, .videos]), preferredItemEncoding: .current)
      .onChange(of: selection) { _, items in
        guard !items.isEmpty else { return }
        selection = []
        onLoading(true)
        Task {
          defer { onLoading(false) }
          var loaded: [PickedMedia] = []
          for item in items {
            // A photo or video kept only in iCloud can fail to download here.
            if PickedMedia.isVideo(item.supportedContentTypes) {
              if let movie = try? await item.loadTransferable(type: PickedMovie.self) { loaded.append(.video(movie.url)) }
            } else if let data = try? await item.loadTransferable(type: Data.self) {
              loaded.append(.photo(data))
            }
          }
          onPicked(loaded, items.count - loaded.count, 0)
        }
      }
      .fileImporter(isPresented: $showingFiles, allowedContentTypes: [.image, .movie], allowsMultipleSelection: true) { result in
        guard case let .success(urls) = result else {
          // Closing Files without choosing is not a failure.
          if case let .failure(error) = result, (error as? CocoaError)?.code != .userCancelled { onPicked([], 1, 0) }
          return
        }
        guard !urls.isEmpty else { return }
        let taken = Array(urls.prefix(remaining))
        onLoading(true)
        Task {
          defer { onLoading(false) }
          let loaded = await Task.detached(priority: .userInitiated) { taken.compactMap(PickedMedia.load(document:)) }.value
          onPicked(loaded, taken.count - loaded.count, urls.count - taken.count)
        }
      }
      #if canImport(UIKit)
      .fullScreenCover(isPresented: $showingCamera) {
        CameraPicker { media in onPicked(media.map { [$0] } ?? [], media == nil ? 1 : 0, 0) }
          .ignoresSafeArea()
      }
      #endif
  }

  /// The dialog is on screen when a button runs, so the picker opens once it has closed.
  private func open(_ show: () -> Void) {
    if remaining > 0 { show() } else { onFull() }
  }

  /// Files is always there, so Attach always asks which source to use.
  private var showingChoice: Binding<Bool> {
    Binding(get: { isChoosing }, set: { isChoosing = $0 })
  }

  private static var hasCamera: Bool {
    #if canImport(UIKit)
    UIImagePickerController.isSourceTypeAvailable(.camera)
    #else
    false
    #endif
  }
}

#if canImport(UIKit)
private struct CameraPicker: UIViewControllerRepresentable {
  /// The photo or the staged video, or nil when the capture could not be kept.
  let onCapture: (PickedMedia?) -> Void
  @Environment(\.dismiss) private var dismiss

  func makeUIViewController(context: Context) -> UIImagePickerController {
    let picker = UIImagePickerController()
    picker.sourceType = .camera
    let offered = UIImagePickerController.availableMediaTypes(for: .camera) ?? []
    picker.mediaTypes = [UTType.image.identifier, UTType.movie.identifier].filter(offered.contains)
    picker.videoQuality = .typeHigh
    picker.delegate = context.coordinator
    return picker
  }

  func updateUIViewController(_ controller: UIImagePickerController, context: Context) {}

  func makeCoordinator() -> Coordinator { Coordinator(self) }

  final class Coordinator: NSObject, UIImagePickerControllerDelegate, UINavigationControllerDelegate {
    private let parent: CameraPicker
    init(_ parent: CameraPicker) { self.parent = parent }

    func imagePickerController(_ picker: UIImagePickerController, didFinishPickingMediaWithInfo info: [UIImagePickerController.InfoKey: Any]) {
      if let movie = info[.mediaURL] as? URL {
        parent.onCapture((try? OutgoingMediaStore.stage(movie)).map(PickedMedia.video))
      } else if let image = info[.originalImage] as? UIImage, let data = image.jpegData(compressionQuality: 0.9) {
        parent.onCapture(.photo(data))
      } else {
        parent.onCapture(nil)
      }
      parent.dismiss()
    }

    func imagePickerControllerDidCancel(_ picker: UIImagePickerController) { parent.dismiss() }
  }
}
#endif
