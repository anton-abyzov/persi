import SwiftUI
import SWCSync
import Weave
#if os(iOS)
import UIKit
#endif

/// Saves a chat picture to Photos or hands it to the share sheet. One per
/// screen that shows pictures, so every surface says the same things.
@Observable
final class PictureExporter {
  enum Action: Equatable { case save, share }

  /// The action in flight; its button shows progress and both are off meanwhile.
  private(set) var busy: Action?
  var toast: WeaveToastMessage?
  /// The staged copy the share sheet is showing.
  var sharing: StagedPicture?
  var showingDenied = false

  @ObservationIgnored var downloader = PictureDownloader()
  @ObservationIgnored var saver: (StagedPicture) async -> PictureExport.SaveResult = PictureExporter.photos
  @ObservationIgnored private var task: Task<Void, Never>?

  private static let sweptOnce: Void = PictureExport.sweep()

  init() { _ = Self.sweptOnce }

  /// Fetches the picture `source` names and saves or shares it. `source`
  /// returns nil when the machine cannot serve the file right now.
  func run(_ action: Action, name: String, source: @escaping () async throws -> PictureSource?) {
    guard busy == nil else { return }
    busy = action
    task = Task {
      defer { busy = nil }
      do {
        guard let source = try await source() else { throw PictureExport.Failure.unavailable }
        let staged = try await downloader.stage(source, name: name)
        guard !Task.isCancelled else { return staged.remove() }
        switch action {
        case .share:
          sharing = staged
        case .save:
          let result = await saver(staged)
          staged.remove()
          finish(result)
        }
      } catch is CancellationError {
      } catch let failure as PictureExport.Failure {
        report(failure)
      } catch {
        report(.unavailable)
      }
    }
  }

  /// The share sheet closed: its copy is no longer needed.
  func finishSharing(_ picture: StagedPicture) { picture.remove() }

  func cancel() {
    task?.cancel()
    sharing?.remove()
  }

  private func finish(_ result: PictureExport.SaveResult) {
    switch result {
    case .saved: toast = WeaveToastMessage("Saved to Photos", kind: .pass, systemImage: "checkmark.circle")
    case .denied: showingDenied = true
    case let .failed(failure): report(failure)
    }
  }

  private func report(_ failure: PictureExport.Failure) {
    toast = WeaveToastMessage(PictureExport.message(for: failure), kind: .fail)
  }

  private static func photos(_ picture: StagedPicture) async -> PictureExport.SaveResult {
    #if os(iOS)
    await PhotoSaver.save(picture)
    #else
    .failed(.unsupported)
    #endif
  }

  // MARK: Sources

  /// The bytes behind a URL the engine handed out. Sample data serves local
  /// files from its own folder; no other local file is read.
  static func source(for url: URL) throws -> PictureSource {
    if url.isFileURL {
      guard HostFileViewer.isFixtureFile(url), let data = try? Data(contentsOf: url) else {
        throw PictureExport.Failure.unavailable
      }
      return .data(data, mime: nil)
    }
    var request = URLRequest(url: url)
    request.setValue(PhoneAgent.userAgent, forHTTPHeaderField: "User-Agent")
    return .remote(request)
  }

  /// A file on the conversation's machine, full size.
  func run(_ action: Action, hostPath path: String, engine: AppEngine, target: ChatTarget) {
    run(action, name: (path as NSString).lastPathComponent) {
      guard let url = try await engine.hostFileURL(path: path, thumbnail: false, for: target) else { return nil }
      return try Self.source(for: url)
    }
  }

  /// A picture in a reply: on the machine, or on the web.
  func run(_ action: Action, image: MarkdownImageSource, engine: AppEngine, target: ChatTarget) {
    switch image {
    case let .host(path):
      run(action, hostPath: path, engine: engine, target: target)
    case let .web(url):
      // A site gets no word about this app: the request carries no app header.
      run(action, name: url.lastPathComponent) { .remote(URLRequest(url: url)) }
    }
  }
}

extension View {
  /// Presents what `exporter` needs: the share sheet, the Photos-access alert
  /// and its messages. A screen inside a sheet or a cover draws the messages
  /// itself; a chat passes the app's toast.
  func pictureExport(_ exporter: PictureExporter, toast: Binding<WeaveToastMessage?>? = nil) -> some View {
    modifier(PictureExportPresentation(exporter: exporter, appToast: toast))
  }
}

private struct PictureExportPresentation: ViewModifier {
  @Bindable var exporter: PictureExporter
  let appToast: Binding<WeaveToastMessage?>?

  @Environment(\.openURL) private var openURL

  func body(content: Content) -> some View {
    content
      .weaveToast(appToast == nil ? $exporter.toast : .constant(nil))
      .onChange(of: exporter.toast) { _, message in
        guard let appToast, let message else { return }
        appToast.wrappedValue = message
        exporter.toast = nil
      }
      .sheet(item: $exporter.sharing, onDismiss: nil) { picture in
        PictureShareSheet(picture: picture)
          .presentationDetents([.medium, .large])
          .onDisappear { exporter.finishSharing(picture) }
      }
      .alert("Photos access is off", isPresented: $exporter.showingDenied) {
        Button("Open Settings") {
          #if os(iOS)
          if let url = URL(string: UIApplication.openSettingsURLString) { openURL(url) }
          #endif
        }
        Button("Not now", role: .cancel) {}
      } message: {
        Text("To save pictures, allow Persi to add photos in Settings.")
      }
      .onDisappear { exporter.cancel() }
  }
}

#if os(iOS)
/// The system share sheet for one staged file, so it carries the picture and its name, never a URL to it.
private struct PictureShareSheet: UIViewControllerRepresentable {
  let picture: StagedPicture
  @Environment(\.dismiss) private var dismiss

  func makeUIViewController(context: Context) -> UIActivityViewController {
    let controller = UIActivityViewController(activityItems: [picture.url], applicationActivities: nil)
    controller.completionWithItemsHandler = { _, _, _, _ in dismiss() }
    return controller
  }

  func updateUIViewController(_ controller: UIActivityViewController, context: Context) {}
}
#else
private struct PictureShareSheet: View {
  let picture: StagedPicture
  var body: some View { ShareLink(item: picture.url) }
}
#endif

/// Save and Share as two icon buttons, for a viewer's header.
struct PictureActionButtons: View {
  let exporter: PictureExporter
  /// False for a picture Photos cannot hold, such as an SVG.
  var canSave = true
  /// Identifiers are `<prefix>.save` and `<prefix>.share`.
  let identifierPrefix: String
  let run: (PictureExporter.Action) -> Void

  var body: some View {
    if canSave {
      button(.save, symbol: "square.and.arrow.down", label: "Save to Photos", identifier: "save")
    }
    button(.share, symbol: "square.and.arrow.up", label: "Share", identifier: "share")
  }

  private func button(_ action: PictureExporter.Action, symbol: String, label: String, identifier: String) -> some View {
    Button { run(action) } label: {
      ZStack {
        if exporter.busy == action {
          ProgressView()
        } else {
          Image(systemName: symbol)
        }
      }
      .frame(width: WeaveSize.minTap, height: WeaveSize.minTap)
      .contentShape(Rectangle())
    }
    .buttonStyle(PressableStyle())
    .disabled(exporter.busy != nil)
    .accessibilityLabel(label)
    .accessibilityIdentifier("\(identifierPrefix).\(identifier)")
  }
}

/// Gives a chat's replies their pictures: loading from the conversation's
/// machine, opening in the file viewer, and Save to Photos and Share on touch and hold.
struct ChatPictures: ViewModifier {
  let target: ChatTarget
  @Binding var hostFile: HostFileRoute?

  @Environment(AppModel.self) private var model
  @Environment(AppRouter.self) private var router
  @State private var exporter = PictureExporter()

  func body(content: Content) -> some View {
    @Bindable var router = router
    content
      .environment(\.markdownImageLoader, loader)
      .pictureExport(exporter, toast: $router.toast)
  }

  private var loader: MarkdownImageLoader {
    let engine = model.engine
    let target = target
    let exporter = exporter
    return MarkdownImageLoader(
      connection: "\(target.environmentId)-\(model.machine(target.environmentId)?.status.isOnline == true)",
      url: { path, thumbnail in try? await engine.hostFileURL(path: path, thumbnail: thumbnail, for: target) },
      open: { path in hostFile = HostFileRoute(path: path) },
      save: { image in exporter.run(.save, image: image, engine: engine, target: target) },
      share: { image in exporter.run(.share, image: image, engine: engine, target: target) }
    )
  }
}
