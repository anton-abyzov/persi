import AVKit
import SwiftUI
import SWCSync
import SWCVoice
import Weave

/// Posters already made, so a video scrolled back into view does not ask its machine again.
private final class VideoPosterCache {
  static let shared = VideoPosterCache()
  private let cache = NSCache<NSString, NSData>()

  subscript(id: String) -> Data? {
    get { cache.object(forKey: id as NSString) as Data? }
    set { if let newValue { cache.setObject(newValue as NSData, forKey: id as NSString) } }
  }
}

/// A video on a user message. It plays inside the app: from this phone's copy when
/// it sent the video since launch, otherwise from the machine that keeps it.
struct MessageVideo: View {
  let attachment: TranscriptAttachment
  let environmentId: String
  var size = MediaTile.full

  @Environment(AppModel.self) private var model
  @Environment(AppRouter.self) private var router
  @State private var poster: Data?
  @State private var playing: PlayingVideo?
  @State private var opening = false

  private struct Unavailable: LocalizedError {
    var errorDescription: String? { "This video is on a machine that isn't connected." }
  }

  var body: some View {
    Button(action: play) {
      ZStack {
        if let poster, let image = PlatformImage(poster) {
          image.resizable().scaledToFill()
        } else {
          Color.weave.sunken
        }
        if opening {
          ProgressView().tint(.white)
        } else {
          Image(systemName: "play.fill")
            .font(.system(size: 22, weight: .semibold))
            .foregroundStyle(.white)
            .padding(14)
            .background(.black.opacity(0.55), in: Circle())
        }
      }
      .frame(width: size.width, height: size.height)
      .clipShape(RoundedRectangle(cornerRadius: WeaveRadius.bubble, style: .continuous))
      // A poster that fills its tile overflows it; only the tile takes taps.
      .contentShape(Rectangle())
    }
    .buttonStyle(PressableStyle())
    .disabled(opening)
    .accessibilityLabel("Video, \(attachment.name)")
    .accessibilityHint("Plays the video")
    .accessibilityIdentifier("message.video")
    .videoCover(item: $playing) { VideoPlayerScreen(url: $0.url) }
    // Keyed on the connection too, so a poster that failed loads after a reconnect.
    .task(id: "\(attachment.id)-\(model.machine(environmentId)?.status.isOnline == true)") { await loadPoster() }
  }

  private func loadPoster() async {
    if let known = attachment.preview ?? VideoPosterCache.shared[attachment.id] { poster = known; return }
    guard poster == nil else { return }
    let source: URL? = if let local = OutgoingMediaStore.localFile(named: attachment.name) { local } else {
      try? await model.engine.attachmentURL(attachment, on: environmentId)
    }
    guard let source, let made = await VideoAttachmentEncoder.poster(of: source), !Task.isCancelled else { return }
    VideoPosterCache.shared[attachment.id] = made
    poster = made
  }

  private func play() {
    if let local = OutgoingMediaStore.localFile(named: attachment.name) { playing = PlayingVideo(url: local); return }
    opening = true
    Task {
      defer { opening = false }
      do {
        guard let url = try await model.engine.attachmentURL(attachment, on: environmentId) else { throw Unavailable() }
        playing = PlayingVideo(url: url)
      } catch { router.showError(error) }
    }
  }
}

private struct PlayingVideo: Identifiable {
  let url: URL
  var id: URL { url }
}

/// A message's video on its own, with the system's playback controls.
private struct VideoPlayerScreen: View {
  let url: URL

  @Environment(\.dismiss) private var dismiss
  @State private var player: AVPlayer?
  @State private var ownsAudio = false

  /// Dictation leaves the app's audio set for recording, which plays a video
  /// silently, and the default follows the silent switch. A live voice
  /// conversation keeps the audio it has.
  private static func claimAudio() -> Bool {
    #if os(iOS)
    guard !VoiceTalk.shared.isRunning else { return false }
    let audio = AVAudioSession.sharedInstance()
    guard (try? audio.setCategory(.playback, mode: .moviePlayback)) != nil else { return false }
    return (try? audio.setActive(true)) != nil
    #else
    return false
    #endif
  }

  var body: some View {
    ZStack(alignment: .topTrailing) {
      Color.black.ignoresSafeArea()
      if let player {
        VideoPlayer(player: player)
          .ignoresSafeArea(edges: .bottom)
          .accessibilityIdentifier("message.video.player")
      }
      Button { dismiss() } label: {
        Image(systemName: "xmark")
          .font(.system(size: 17, weight: .semibold))
          .foregroundStyle(.white)
          .frame(width: WeaveSize.minTap, height: WeaveSize.minTap)
          .background(.black.opacity(0.45), in: Circle())
          .contentShape(Rectangle())
      }
      .buttonStyle(PressableStyle())
      .accessibilityLabel("Close")
      .accessibilityIdentifier("message.video.close")
      .padding(WeaveSpacing.s2)
    }
    .onAppear {
      let player = AVPlayer(url: url)
      self.player = player
      ownsAudio = Self.claimAudio()
      player.play()
    }
    .onDisappear {
      player?.pause()
      #if os(iOS)
      // A voice conversation that began meanwhile has the audio now.
      if ownsAudio, !VoiceTalk.shared.isRunning { try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation) }
      #endif
    }
  }
}

private extension View {
  /// Full screen on iOS. The Mac build this package also compiles for has only sheets.
  @ViewBuilder func videoCover<Item: Identifiable, Content: View>(item: Binding<Item?>, @ViewBuilder content: @escaping (Item) -> Content) -> some View {
    #if os(iOS)
    fullScreenCover(item: item, content: content)
    #else
    sheet(item: item, content: content)
    #endif
  }
}
