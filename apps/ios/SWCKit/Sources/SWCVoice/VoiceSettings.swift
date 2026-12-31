import Foundation
import Observation
import SWCSync
import SWCWire
import SWCWatchCore

/// Which engine runs a voice turn.
public enum VoiceEngineChoice: String, CaseIterable, Identifiable, Sendable {
  /// Apple speech on this phone; free.
  case builtIn
  /// OpenAI GPT-Live through the computer's voice bridge, on the owner's key.
  case gptLive

  public var id: String { rawValue }

  public var label: String {
    switch self {
    case .builtIn: "Built-in"
    case .gptLive: "GPT-Live"
    }
  }
}

/// Where the phone reads what the computer can do for voice and this
/// month's spend (1690 AC-08). The computer owns both; a computer without
/// the voice RPC reads as `VoiceStatus.unavailable`.
@MainActor
public protocol VoiceStatusSource: AnyObject {
  /// Nil when the computer could not be asked; the last answer then stands.
  func voiceStatus() async -> VoiceStatus?
  /// The same, saying whether the computer itself answered (1795 AC-02).
  func voiceAnswer() async -> VoiceStatusAnswer
}

/// What asking a computer for its voice status gave.
public enum VoiceStatusAnswer: Hashable, Sendable {
  /// The computer's own status.
  case answered(VoiceStatus)
  /// The call failed (no such call, refused, unreadable): it reads as
  /// unavailable, but says nothing about the owner's switches.
  case failed
  /// The computer could not be reached.
  case none
}

extension VoiceStatusSource {
  public func voiceAnswer() async -> VoiceStatusAnswer {
    guard let status = await voiceStatus() else { return .none }
    return .answered(status)
  }
}

/// The phone's voice settings (1690 AC-08). Kept in the App Group's defaults
/// when this build has the group, so the App Shortcuts and the Live Activity
/// read the same values; in this app's own defaults otherwise.
@MainActor
@Observable
public final class VoiceSettings {
  public nonisolated static let appGroup = "group.com.specwithcode.ios"
  nonisolated static let engineKey = "swc.voice.engine"
  nonisolated static let lockedKey = "swc.voice.lockedPhone"
  nonisolated static let liveVoiceKey = "swc.voice.liveVoice"
  nonisolated static let scribeKey = "swc.voice.scribe"
  nonisolated static let liveConsentKey = "swc.voice.openAIConsent"
  nonisolated static let elevenLabsRepliesKey = "swc.voice.elevenLabsReplies"

  public static var consentLine: String { consentLine(on: .current) }
  public static func consentLine(on kind: DeviceKind) -> String {
    "GPT-Live sends what you say to OpenAI, on your own OpenAI key saved on your computer. Built-in keeps speech on this \(kind.noun) when your language allows, unless Transcribe with ElevenLabs is on."
  }

  /// The question at the first Talk that could reach OpenAI (2128). It names
  /// who receives what, and promises nothing about which voice runs after a no.
  public static let consentTitle = "Send your voice to OpenAI?"
  public static func consentMessage(on kind: DeviceKind = .current) -> String {
    let covers = switch kind {
    case .phone: "Your choice covers every way you talk to Persi from this iPhone, including Siri and your Apple Watch."
    case .tablet: "Your choice covers every way you talk to Persi from this iPad, including Siri."
    }
    return "Live voice sends what you say, and Persi's answers, through your computer to OpenAI, on the OpenAI key saved there. With an ElevenLabs voice for Persi, those answers also go to ElevenLabs. \(covers)\n\nIf you say no, live voice stays off and Talk still works. You can change this in Settings."
  }
  /// Under the live voice switch, whose title is `WatchLiveCopy.liveSwitch`.
  public static func liveSwitchLine(on kind: DeviceKind = .current) -> String {
    let line = "Sends what you say, and Persi's answers, through your computer to OpenAI. With an ElevenLabs voice for Persi, the answers also go to ElevenLabs. Talking to Persi from this \(kind.noun), Siri included, uses it when Engine is GPT-Live."
    return switch kind {
    case .phone: line + " Live with Persi on your Apple Watch uses it whenever this is on."
    case .tablet: line
    }
  }
  public static let readingSwitchTitle = "Read replies with ElevenLabs"
  public static func readingSwitchLine(on kind: DeviceKind = .current) -> String {
    let covers = switch kind {
    case .phone: "Covers this iPhone and your Apple Watch, project chats included."
    case .tablet: "Covers this iPad."
    }
    return "When ElevenLabs is the reply voice on a computer, that computer sends the text read aloud to ElevenLabs. \(covers) When this is off, the built-in voice reads it. Live voice is separate."
  }
  /// On the reply voice screen, which edits the computer's setting.
  public static func replyVoiceFooter(on kind: DeviceKind = .current) -> String {
    "This \(kind.noun) reads replies with ElevenLabs only while \(readingSwitchTitle) is on in Settings. Live voice and Transcribe with ElevenLabs have their own switches."
  }
  public static let lockedSubtitle = "Anyone who can use Persi from your Lock Screen or paired Watch can ask about your work and request actions. Your usual approvals still require a tap."
  /// An iPad pairs with no Watch, so its line leaves the Watch out.
  static let lockedSubtitleOnTablet = "Anyone who can use Persi from your Lock Screen can ask about your work and request actions. Your usual approvals still require a tap."
  public static let watchPauseLine = "If your iPhone pauses a conversation in the background, start it again on your Apple Watch."
  /// What the "Talk while locked" switch says under its title.
  public static func lockedLines(on kind: DeviceKind = .current) -> [String] {
    switch kind {
    case .phone: [lockedSubtitle, watchPauseLine]
    case .tablet: [lockedSubtitleOnTablet]
    }
  }
  public static let noSpend = "Shown once your computer counts it"
  public static let scribeLine = "Built-in sends what you say to ElevenLabs once you stop talking, on the ElevenLabs account saved on your computer."
  public static let scribeMissingLine = "Add an ElevenLabs key in Persi's voice settings on your computer to use it."
  public enum LockedCheck: Equatable, Sendable {
    case allowed, needsPermission, unavailable

    public var guidance: String? {
      switch self {
      case .allowed: nil
      case .needsPermission: "On your Mac, open Persi → Settings → Persi and turn on “Talk while your iPhone is locked”. Then tap the switch here again."
      case .unavailable: "Couldn’t check permission. Open Persi on your Mac, then tap the switch again."
      }
    }
  }

  /// Only a fresh answer from the same voice host can enable this phone.
  /// A cached grant can outlive a revocation, a host change or a disconnect.
  public func enableLockedVoice(from source: (any VoiceStatusSource)?, stillCurrent: () -> Bool) async -> LockedCheck {
    guard let source, case let .answered(answer) = await source.voiceAnswer(),
          !Task.isCancelled, stillCurrent() else { return .unavailable }
    apply(answer)
    guard answer.lockedPhoneVoice else { return .needsPermission }
    worksWhenLocked = true
    return .allowed
  }

  /// What the computer last reported. GPT-Live and the locked-phone key need
  /// its voice RPCs (1690 T-04 to T-06); until it says they are ready, both
  /// controls stay visible and off. Not saved: read again on each visit.
  public private(set) var status: VoiceStatus = .unavailable

  public var gptLiveReady: Bool { status.gptLiveReady }
  public var lockedPhoneReady: Bool { status.lockedPhoneReady }
  public var spend: VoiceSpend? { status.spend }

  /// The voices the computer offers for live sessions (1705), GPT-Live's first.
  public var voices: [LiveVoice] { status.voices ?? [] }

  /// The chosen voice as the computer listed it; nil while it is not listed.
  public var liveVoice: LiveVoice? {
    let id = liveVoiceId ?? LiveVoice.defaultId
    return voices.first { $0.id == id }
  }

  /// "Marin", or "Default" before the computer has listed its voices.
  public var liveVoiceLabel: String { liveVoice?.name ?? "Default" }

  /// The computer said it can transcribe with ElevenLabs (1886).
  public var scribeAvailable: Bool { status.transcribeAvailable == true }

  /// A built-in turn sends its words through Scribe: the switch is on and
  /// the computer can. Never read on a GPT-Live turn, which hears for itself.
  public var scribeReady: Bool { transcribeWithElevenLabs && scribeAvailable }

  /// The engine a turn runs on: GPT-Live only while the person allows it and
  /// the computer has it ready.
  public var effectiveEngine: VoiceEngineChoice { gptLiveReady ? shownEngine : .builtIn }

  /// No live session opens, on any surface, unless this is true (2128).
  public var liveAllowed: Bool { liveConsent == true }

  /// What Settings and the drawer show: GPT-Live only while it may run.
  public var shownEngine: VoiceEngineChoice { liveAllowed ? engine : .builtIn }

  /// Takes the computer's status. Talk while locked turns itself off only
  /// when the computer itself says it no longer mints the voice-only key
  /// (`lockedPhoneVoice: false`); a status read from a failed call
  /// (`explicit: false`) never does (1795 AC-02).
  public func apply(_ status: VoiceStatus, explicit: Bool = true) {
    self.status = status
    adoptLive()
    if explicit, !status.lockedPhoneVoice, worksWhenLocked { worksWhenLocked = false }
  }

  /// Never chosen: GPT-Live once the person allows it and the computer has it
  /// ready (1886 AC-01). A person who picked Built-in keeps it.
  private func adoptLive() {
    if liveAllowed, !engineChosen, status.gptLiveReady { engine = .gptLive }
  }

  public func refresh(from source: (any VoiceStatusSource)?) async {
    guard let source else { return apply(.unavailable, explicit: false) }
    let answer = await source.voiceAnswer()
    guard !Task.isCancelled else { return }
    take(answer)
  }

  /// Takes one answer to a status read.
  public func take(_ answer: VoiceStatusAnswer) {
    switch answer {
    case let .answered(status): apply(status)
    // A failed call is not a "no" from the owner: keep the switch.
    case .failed: apply(.unavailable, explicit: false)
    // Offline for a moment is not a "no": keep the owner's settings.
    case .none: return
    }
  }

  @ObservationIgnored private let defaults: UserDefaults

  public var engine: VoiceEngineChoice {
    didSet {
      engineChosen = true
      defaults.set(engine.rawValue, forKey: Self.engineKey)
    }
  }

  /// False until an engine was saved, by the person or by the first ready
  /// answer with live voice allowed: an unset engine means "GPT-Live when the computer has it".
  public private(set) var engineChosen: Bool

  /// Off by default (1690 D-02).
  public var worksWhenLocked: Bool {
    didSet { defaults.set(worksWhenLocked, forKey: Self.lockedKey) }
  }

  /// The live voice for Persi from this iPhone and its Watch (1705); nil is the computer's default.
  public var liveVoiceId: String? {
    didSet { defaults.set(liveVoiceId, forKey: Self.liveVoiceKey) }
  }

  /// The person's answer to sending live voice to OpenAI; nil until asked.
  /// Kept apart from `engine`, so allowing again restores what they had.
  public var liveConsent: Bool? {
    didSet {
      defaults.set(liveConsent, forKey: Self.liveConsentKey)
      adoptLive()
    }
  }

  /// Text read aloud may go to ElevenLabs from this phone and its Watch. Off
  /// by default: the computer's reply voice may have been set by someone else.
  public var readsWithElevenLabs: Bool {
    didSet { defaults.set(readsWithElevenLabs, forKey: Self.elevenLabsRepliesKey) }
  }

  /// "Transcribe with ElevenLabs" for built-in turns (1886). Off by default:
  /// every utterance is billed to the owner's ElevenLabs account.
  public var transcribeWithElevenLabs: Bool {
    didSet { defaults.set(transcribeWithElevenLabs, forKey: Self.scribeKey) }
  }

  public init(defaults: UserDefaults = VoiceSettings.sharedDefaults()) {
    self.defaults = defaults
    engineChosen = defaults.string(forKey: Self.engineKey).flatMap(VoiceEngineChoice.init(rawValue:)) != nil
    engine = defaults.string(forKey: Self.engineKey).flatMap(VoiceEngineChoice.init(rawValue:)) ?? .builtIn
    worksWhenLocked = defaults.bool(forKey: Self.lockedKey)
    liveVoiceId = defaults.string(forKey: Self.liveVoiceKey)
    // `bool(forKey:)` would read "never asked" as "declined".
    liveConsent = defaults.object(forKey: Self.liveConsentKey) as? Bool
    readsWithElevenLabs = defaults.bool(forKey: Self.elevenLabsRepliesKey)
    transcribeWithElevenLabs = defaults.bool(forKey: Self.scribeKey)
  }

  public static let shared = VoiceSettings()

  /// The App Group's defaults when this build carries the group.
  public nonisolated static func sharedDefaults() -> UserDefaults {
    if FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: appGroup) != nil,
       let group = UserDefaults(suiteName: appGroup) {
      return group
    }
    return .standard
  }
}

extension WatchVoice {
  /// The watch's row for a live voice (1705 AC-05).
  public init(_ voice: LiveVoice) {
    self.init(id: voice.id, name: voice.name, provider: voice.provider == .elevenLabs ? "ElevenLabs" : "GPT-Live", detail: voice.description)
  }
}

extension VoiceSettings {
  /// The voices and the choice as the watch shows them, ElevenLabs first, within
  /// `WatchLimits.voices`: every GPT-Live voice and the chosen one always fit,
  /// ElevenLabs voices fill the rest.
  public var watchVoices: (choices: [WatchVoice], chosen: String?) {
    let chosen = liveVoiceId ?? (voices.isEmpty ? nil : LiveVoice.defaultId)
    let gpt = Array(voices.filter { $0.provider != .elevenLabs }.prefix(WatchLimits.voices))
    let room = WatchLimits.voices - gpt.count
    var eleven = voices.filter { $0.provider == .elevenLabs }
    if eleven.count > room {
      let picked = eleven.first { $0.id == chosen }
      eleven = Array(eleven.prefix(room))
      if let picked, room > 0, !eleven.contains(where: { $0.id == picked.id }) { eleven[room - 1] = picked }
    }
    return ((eleven + gpt).map(WatchVoice.init), chosen)
  }
}

/// Edits only one field on the machine bound to this RPC. In particular,
/// changing voice or provider must never send a previously entered key.
public enum ReplyVoiceEdit {
  case provider(String), key(String), voice(String)

  var fields: [String: JSONValue] {
    switch self {
    case let .provider(value): ["provider": .string(value)]
    case let .key(value): ["elevenLabsApiKey": .string(value)]
    case let .voice(value): ["elevenLabsVoiceId": .string(value)]
    }
  }
}

@MainActor
public enum ReplyVoicePreferences {
  public static func load(_ rpc: any VoiceRpc) async throws -> ReplyVoiceSettings {
    try await read(rpc, method: .serverGetSettings, payload: .object([:]))
  }

  public static func save(_ edit: ReplyVoiceEdit, on rpc: any VoiceRpc) async throws -> ReplyVoiceSettings {
    try await read(rpc, method: .serverUpdateSettings, payload: .object(["patch": .object(["voice": .object(edit.fields)])]))
  }

  private static func read(_ rpc: any VoiceRpc, method: RpcMethod, payload: JSONValue) async throws -> ReplyVoiceSettings {
    let result = try await rpc.call(method.rawValue, payload)
    guard let voice = try result.decode(ServerSettings.self).voice else { throw CocoaError(.featureUnsupported) }
    return voice
  }

  public static func accountVoiceId(_ voice: LiveVoice) -> String? {
    let prefix = "elevenlabs:"
    guard voice.provider == .elevenLabs, voice.id.hasPrefix(prefix), voice.id.count > prefix.count else { return nil }
    return String(voice.id.dropFirst(prefix.count))
  }
}
