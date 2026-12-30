import Foundation
import SwiftUI
import Testing
import SWCVoice
import SWCTransport
import SWCWatchCore
@testable import SWCFeatures
@testable import SWCSync
import SWCWire

/// The phone's voice turns (1690 T-03): the hooks that drive the Live Activity
/// and the engine hold run once per turn, around it.
@MainActor @Suite struct VoiceTalkTests {
  func model() async -> AppModel {
    let engine = FixtureEngine(scenario: .default)
    engine.latency = .milliseconds(5)
    engine.streamDelay = .zero
    let model = AppModel(engine: engine, defaults: UserDefaults(suiteName: "voice-talk-\(UUID().uuidString)")!)
    for _ in 0..<200 where model.isLoading { try? await Task.sleep(for: .milliseconds(5)) }
    return model
  }

  @Test func aTurnBeginsAndEndsOnceAndHearsTheSampleWords() async {
    let talk = VoiceTalk()
    var events: [String] = []
    var hooks = VoiceTalk.Hooks()
    hooks.began = { events.append("began") }
    hooks.ended = { events.append("ended") }
    hooks.phase = { phase, _ in events.append(phase.label) }
    talk.hooks = hooks
    let words = await talk.talk(model: await model())
    #expect(words == VoiceTalk.fixtureWords)
    #expect(talk.isRunning)
    await talk.waitUntilDone()
    #expect(!talk.isRunning)
    #expect(events.first == "began")
    #expect(events.last == "ended")
    #expect(events.filter { $0 == "began" }.count == 1)
    #expect(events.filter { $0 == "ended" }.count == 1)
    #expect(events.contains(SessionPhase.listening.label))
    #expect(events.contains(SessionPhase.thinking.label))
  }

  @Test func askingNeedsNoMicrophone() async {
    let talk = VoiceTalk()
    var began = 0
    var hooks = VoiceTalk.Hooks()
    hooks.began = { began += 1 }
    hooks.phase = { phase, _ in #expect(phase != .listening) }
    talk.hooks = hooks
    await talk.ask(VoiceTalk.whatNeedsMe, model: await model())
    #expect(began == 1)
    for _ in 0..<1000 where talk.isRunning { try? await Task.sleep(for: .milliseconds(10)) }
    #expect(!talk.isRunning)
  }

  @Test func gptLiveFallsBackToBuiltInWithANotice() async {
    let talk = VoiceTalk()
    let store = UserDefaults(suiteName: "voice-talk-live-\(UUID().uuidString)")!
    talk.settings = VoiceSettings(defaults: store)
    talk.settings.engine = .gptLive
    talk.settings.liveConsent = true
    let words = await talk.talk(model: await model())
    #expect(words == VoiceTalk.fixtureWords)
    #expect(talk.lastPath == "built-in: no computer", "Allowed, so it is the missing computer that falls back")
    await talk.waitUntilDone()
  }

  @Test func aTurnStartedBeforeTheModelLoadsWaitsForIt() async {
    // Siri or CarPlay launched the app: no window, machines still loading.
    let model = await model()
    model.isLoading = true
    let talk = VoiceTalk()
    var began: ContinuousClock.Instant?
    var hooks = VoiceTalk.Hooks()
    hooks.phase = { phase, _ in if phase == .listening, began == nil { began = .now } }
    talk.hooks = hooks
    let start = ContinuousClock.now
    Task { try? await Task.sleep(for: .milliseconds(300)); model.isLoading = false }
    let words = await talk.talk(model: model)
    #expect(words == VoiceTalk.fixtureWords)
    #expect(began.map { start.duration(to: $0) >= .milliseconds(250) } == true, "Listening began before the model loaded")
    await talk.waitUntilDone()
  }

  @Test func aModelThatNeverLoadsIsWaitedForOnlySoLong() async {
    let model = await model()
    model.isLoading = true
    let talk = VoiceTalk()
    talk.loadWait = .milliseconds(200)
    let start = ContinuousClock.now
    _ = await talk.talk(model: model)
    #expect(start.duration(to: .now) < .seconds(5))
    talk.stop()
  }
}

/// A GPT-Live turn through Persi's machine (1690 AC-03, D-08).
@MainActor final class ScriptedVoiceRpc: VoiceRpc {
  var methods: [String] = []
  var live = true
  var streams: [AsyncThrowingStream<JSONValue, Error>.Continuation] = []
  var startedSurface: String?
  var duringStart: (() throws -> Void)?
  /// Runs while the computer reads its voice status.
  var duringStatus: (() -> Void)?
  /// While set, `voice.status` waits until `releaseStatus()`.
  var statusNeverAnswers = false
  private var waitingStatus: [CheckedContinuation<Void, Never>] = []
  func releaseStatus() {
    statusNeverAnswers = false
    let waiting = waitingStatus
    waitingStatus = []
    for continuation in waiting { continuation.resume() }
  }

  func call(_ method: String, _ payload: JSONValue) async throws -> JSONValue {
    methods.append(method)
    switch method {
    case VoiceMethod.status:
      if statusNeverAnswers { await withCheckedContinuation { waitingStatus.append($0) } }
      duringStatus?()
      return try .from(VoiceStatus(liveKeySaved: true, liveAvailable: live, monthlySpentUsd: 1, monthlyCapUsd: 10, sessionLimitMinutes: 20, lockedPhoneVoice: true))
    case VoiceMethod.liveStart:
      try duringStart?()
      startedSurface = payload["surface"]?.stringValue
      return try .from(LiveSessionInfo(sessionId: "live-1", secondsLeft: 1200))
    case VoiceMethod.liveSend: return .object(["nextSeq": .number(0)])
    default: return .object([:])
    }
  }

  func stream(_ method: String, _ payload: JSONValue) async throws -> AsyncThrowingStream<JSONValue, Error> {
    methods.append(method)
    let (stream, continuation) = AsyncThrowingStream.makeStream(of: JSONValue.self)
    streams.append(continuation)
    return stream
  }
}

@MainActor final class SilentLiveAudio: LiveMicrophone, LivePlayback {
  /// Set by a test to stand for Persi's reply playing.
  var speaking = false
  var flushes = 0
  var isPlaying: Bool { speaking }
  var listening = false
  var starts = 0
  func start(_ onSamples: @escaping @MainActor ([Int16]) -> Void) throws { starts += 1; listening = true }
  func stop() { listening = false }
  func play(_ pcm: Data) {}
  func flush() { flushes += 1; speaking = false }
}

@MainActor @Suite struct VoiceTalkLiveTests {
  func model(_ scenario: FixtureScenario = .default) async -> AppModel {
    let engine = FixtureEngine(scenario: scenario)
    engine.latency = .milliseconds(5)
    engine.streamDelay = .zero
    let model = AppModel(engine: engine, defaults: UserDefaults(suiteName: "voice-live-\(UUID().uuidString)")!)
    for _ in 0..<200 where model.isLoading { try? await Task.sleep(for: .milliseconds(5)) }
    return model
  }

  /// GPT-Live saved and allowed, unless a test says otherwise.
  func talk(_ rpc: ScriptedVoiceRpc, audio: SilentLiveAudio, consent: Bool? = true) -> VoiceTalk {
    let talk = VoiceTalk()
    talk.settings = VoiceSettings(defaults: UserDefaults(suiteName: "voice-live-settings-\(UUID().uuidString)")!)
    talk.settings.engine = .gptLive
    talk.settings.liveConsent = consent
    talk.liveRoute = { _ in rpc }
    talk.liveAudio = { audio }
    return talk
  }

  @Test func stopDuringOpenCannotStartTheMicrophone() async {
    let rpc = ScriptedVoiceRpc()
    let audio = SilentLiveAudio()
    let talk = talk(rpc, audio: audio)
    rpc.duringStart = { [weak talk] in talk?.stop() }
    _ = await talk.talk(model: await model())
    // The microphone opens at the tap (1886 AC-11); a stop while the session
    // opens closes it again and it is never opened a second time.
    #expect(!talk.isRunning && !audio.listening)
    #expect(audio.starts <= 1)
    for _ in 0..<1000 where !rpc.methods.contains(VoiceMethod.liveSend) { await Task.yield() }
    #expect(rpc.methods.contains(VoiceMethod.liveSend))
  }

  @Test func aReadyMachineRunsTheTurnLiveUntilItEnds() async throws {
    let rpc = ScriptedVoiceRpc()
    let audio = SilentLiveAudio()
    let talk = talk(rpc, audio: audio)
    var ended = 0
    talk.hooks.ended = { ended += 1 }
    let words = await talk.talk(model: await model())
    #expect(words.isEmpty, "Live turns are heard on the machine")
    #expect(Array(rpc.methods.prefix(2)) == [VoiceMethod.status, VoiceMethod.liveStart])
    #expect(talk.isRunning && talk.phase == .listening && audio.listening)
    for _ in 0..<1000 where rpc.streams.isEmpty { await Task.yield() }
    rpc.streams[0].yield(try .from(LiveDownlink.ended(reason: nil)))
    for _ in 0..<1000 where talk.isRunning { await Task.yield() }
    #expect(!talk.isRunning && !audio.listening && ended == 1)
  }

  @Test func liveTurnsNameTheirEntrySurface() async {
    for surface in [VoiceSurface.siri, .carplay, .phone] {
      let rpc = ScriptedVoiceRpc()
      let talk = talk(rpc, audio: SilentLiveAudio())
      _ = await talk.talk(model: await model(), surface: surface)
      #expect(rpc.startedSurface == surface.rawValue)
      talk.stop()
    }
  }

  @Test func tappingAgainHangsUp() async throws {
    let rpc = ScriptedVoiceRpc()
    let audio = SilentLiveAudio()
    let talk = talk(rpc, audio: audio)
    let model = await model()
    _ = await talk.talk(model: model)
    #expect(talk.isRunning)
    _ = await talk.talk(model: model)
    #expect(!talk.isRunning && !audio.listening)
    for _ in 0..<1000 where !rpc.methods.contains(VoiceMethod.liveSend) { await Task.yield() }
    #expect(rpc.methods.contains(VoiceMethod.liveSend), "close goes up on the uplink")
  }

  @Test func aTapDuringALiveReplyStopsTheReplyAndKeepsTheSession() async throws {
    let rpc = ScriptedVoiceRpc()
    let audio = SilentLiveAudio()
    let talk = talk(rpc, audio: audio)
    let model = await model()
    _ = await talk.talk(model: model)
    audio.speaking = true
    _ = await talk.talk(model: model)
    #expect(audio.flushes == 1 && !audio.speaking, "the reply stops")
    #expect(talk.isRunning && audio.listening, "the conversation stays open")
    for _ in 0..<1000 where !rpc.methods.contains(VoiceMethod.liveSend) { await Task.yield() }
    #expect(rpc.methods.contains(VoiceMethod.liveSend), "the interrupt goes up")
    // Nothing plays now: the next tap hangs up, as before.
    _ = await talk.talk(model: model)
    #expect(!talk.isRunning && !audio.listening)
  }

  @Test func anEngineNeverChosenRunsLiveWhenTheMachineHasIt() async {
    let rpc = ScriptedVoiceRpc()
    let audio = SilentLiveAudio()
    let talk = talk(rpc, audio: audio)
    talk.settings = VoiceSettings(defaults: UserDefaults(suiteName: "voice-live-unset-\(UUID().uuidString)")!)
    talk.settings.liveConsent = true
    #expect(!talk.settings.engineChosen)
    _ = await talk.talk(model: await model())
    #expect(talk.lastPath == "live" && rpc.methods.contains(VoiceMethod.liveStart))
    #expect(talk.settings.engine == .gptLive && talk.settings.engineChosen, "saved, so Settings shows it")
    talk.stop()
  }

  @Test func anEngineNeverChosenStaysBuiltInWithoutAWordWhenTheMachineLacksLive() async {
    let rpc = ScriptedVoiceRpc()
    rpc.live = false
    let talk = talk(rpc, audio: SilentLiveAudio())
    talk.settings = VoiceSettings(defaults: UserDefaults(suiteName: "voice-live-unset-\(UUID().uuidString)")!)
    talk.settings.liveConsent = true
    let said = spoken(talk)
    _ = await talk.talk(model: await model())
    #expect(talk.lastPath.hasPrefix("built-in") && !rpc.methods.contains(VoiceMethod.liveStart))
    #expect(!said().contains { $0.contains("GPT-Live") }, "no notice for a choice nobody made")
    #expect(!talk.settings.engineChosen)
    await talk.waitUntilDone()
  }

  @Test func aChosenBuiltInNeverAsksTheMachineForLive() async {
    let rpc = ScriptedVoiceRpc()
    let talk = talk(rpc, audio: SilentLiveAudio())
    talk.settings.engine = .builtIn
    _ = await talk.talk(model: await model())
    #expect(talk.lastPath == "built-in: chosen")
    #expect(!rpc.methods.contains(VoiceMethod.status) && !rpc.methods.contains(VoiceMethod.liveStart))
    await talk.waitUntilDone()
  }

  /// With "Transcribe with ElevenLabs" on, a chosen Built-in reads whether
  /// the computer can transcribe beside the turn, never before it (1886).
  @Test func aChosenBuiltInWithScribeReadsStatusWithoutWaiting() async {
    let rpc = ScriptedVoiceRpc()
    rpc.statusNeverAnswers = true
    let talk = talk(rpc, audio: SilentLiveAudio())
    talk.settings.engine = .builtIn
    talk.settings.transcribeWithElevenLabs = true
    _ = await talk.talk(model: await model())
    #expect(talk.lastPath == "built-in: chosen")
    for _ in 0..<1000 where !rpc.methods.contains(VoiceMethod.status) { await Task.yield() }
    #expect(rpc.methods.contains(VoiceMethod.status) && !rpc.methods.contains(VoiceMethod.liveStart))
    rpc.releaseStatus()
    await talk.waitUntilDone()
  }

  @Test func aStatusReadWithNoAnswerInTimeStillStartsLive() async {
    let rpc = ScriptedVoiceRpc()
    rpc.statusNeverAnswers = true
    let audio = SilentLiveAudio()
    let talk = talk(rpc, audio: audio)
    talk.statusWait = .milliseconds(30)
    _ = await talk.talk(model: await model())
    #expect(talk.lastPath == "live" && audio.listening, "the start went out without the status")
    #expect(rpc.methods.filter { $0 == VoiceMethod.status }.count == 1, "one wait, not a second read of the same computer")
    talk.stop()
    rpc.releaseStatus()
  }

  @Test func aSecondTurnSoonAfterSkipsTheStatusWait() async throws {
    let rpc = ScriptedVoiceRpc()
    let talk = talk(rpc, audio: SilentLiveAudio())
    let model = await model()
    _ = await talk.talk(model: model)
    talk.stop()
    rpc.methods = []
    rpc.statusNeverAnswers = true
    _ = await talk.talk(model: model)
    #expect(talk.lastPath == "live" && rpc.methods.contains(VoiceMethod.liveStart), "started on the status read a moment ago")
    talk.stop()
    rpc.releaseStatus()
  }

  @Test func aMachineWithoutLiveFallsBackToBuiltIn() async {
    let rpc = ScriptedVoiceRpc()
    rpc.live = false
    let talk = talk(rpc, audio: SilentLiveAudio())
    let words = await talk.talk(model: await model())
    #expect(words == VoiceTalk.fixtureWords)
    #expect(!rpc.methods.contains(VoiceMethod.liveStart))
    await talk.waitUntilDone()
  }

  func spoken(_ talk: VoiceTalk) -> () -> [String] {
    var said: [String] = []
    talk.hooks.phase = { _, words in if let words, said.last != words { said.append(words) } }
    return { said }
  }

  @Test func atATimeLimitThePhoneSaysSoItself() async throws {
    let rpc = ScriptedVoiceRpc()
    let talk = talk(rpc, audio: SilentLiveAudio())
    let said = spoken(talk)
    _ = await talk.talk(model: await model())
    for _ in 0..<1000 where rpc.streams.isEmpty { await Task.yield() }
    rpc.streams[0].yield(try .from(LiveDownlink.ended(reason: "timeLimit")))
    await talk.waitUntilDone()
    #expect(said().contains("This GPT-Live session reached its time limit."))
  }

  @Test func lockedWithoutTalkWhileLockedSaysToUnlock() async {
    let rpc = ScriptedVoiceRpc()
    let talk = talk(rpc, audio: SilentLiveAudio())
    talk.isLocked = { true }
    var routed = false
    talk.lockedRoute = { _ in routed = true; return rpc }
    let said = spoken(talk)
    _ = await talk.talk(model: await model())
    await talk.waitUntilDone()
    #expect(!routed && rpc.methods.isEmpty)
    #expect(said().contains(VoiceLockedPhone.offNotice))
  }

  @Test func stopDuringLockedOpenCancelsTransientRetries() async {
    let voice = ScriptedVoiceRpc()
    let talk = talk(voice, audio: SilentLiveAudio())
    talk.settings.worksWhenLocked = true
    talk.isLocked = { true }
    talk.lockedRoute = { _ in voice }
    var releases = 0
    talk.lockedEnded = { _, _ in releases += 1 }
    voice.duringStart = { [weak talk] in
      talk?.stop()
      #expect(Task.isCancelled)
      throw TransportError.closed
    }
    _ = await talk.talk(model: await model())
    #expect(voice.methods == [VoiceMethod.liveStart])
    #expect(releases == 1 && !talk.isRunning)
  }

  @Test func lockedTurnsUseTheVoiceLoginWithoutReadingStatus() async throws {
    let full = ScriptedVoiceRpc()
    let voice = ScriptedVoiceRpc()
    let talk = talk(full, audio: SilentLiveAudio())
    talk.settings.worksWhenLocked = true
    talk.isLocked = { true }
    talk.lockedRoute = { _ in voice }
    var ended: [LiveUnavailable?] = []
    talk.lockedEnded = { _, problem in ended.append(problem) }
    var prepared = 0
    talk.lockedPrepare = { _, _ in prepared += 1 }
    let said = spoken(talk)
    _ = await talk.talk(model: await model())
    #expect(full.methods.isEmpty, "The full session is unreadable while locked")
    #expect(voice.methods.first == VoiceMethod.liveStart)
    #expect(prepared == 0, "No mint while locked")
    for _ in 0..<1000 where voice.streams.isEmpty { await Task.yield() }
    voice.streams[0].yield(try .from(LiveDownlink.ended(reason: "lockedOff")))
    await talk.waitUntilDone()
    #expect(ended == [.lockedOff])
    #expect(said().contains(VoiceLockedPhone.switchedOffNotice))
  }

  @Test func unlockedTurnsKeepTheVoiceLoginReady() async {
    let talk = talk(ScriptedVoiceRpc(), audio: SilentLiveAudio())
    talk.settings.worksWhenLocked = true
    var wanted: [Bool] = []
    talk.lockedPrepare = { _, value in wanted.append(value) }
    _ = await talk.talk(model: await model())
    for _ in 0..<1000 where wanted.isEmpty { await Task.yield() }
    #expect(wanted == [true])
    talk.stop()
  }

  @Test func askingWhileLockedSaysToUnlock() async {
    let talk = talk(ScriptedVoiceRpc(), audio: SilentLiveAudio())
    talk.isLocked = { true }
    let said = spoken(talk)
    await talk.ask(VoiceTalk.whatNeedsMe, model: await model())
    #expect(said().contains(VoiceLockedPhone.offNotice))
    #expect(!talk.isRunning)
  }

  /// The switch off ends a voice-only session with `notSetUp`: say it is off, not "not set up".
  @Test func aLockedSessionEndedAsNotSetUpSaysTheSwitchIsOff() async throws {
    let voice = ScriptedVoiceRpc()
    let talk = talk(ScriptedVoiceRpc(), audio: SilentLiveAudio())
    talk.settings.worksWhenLocked = true
    talk.isLocked = { true }
    talk.lockedRoute = { _ in voice }
    var ended: [LiveUnavailable?] = []
    talk.lockedEnded = { _, problem in ended.append(problem) }
    let said = spoken(talk)
    _ = await talk.talk(model: await model())
    for _ in 0..<1000 where voice.streams.isEmpty { await Task.yield() }
    voice.streams[0].yield(try .from(LiveDownlink.ended(reason: "notSetUp")))
    await talk.waitUntilDone()
    #expect(ended == [.lockedOff])
    #expect(said().contains(VoiceLockedPhone.switchedOffNotice))
  }
}

/// 2128: the question before a person's voice first goes to OpenAI. It is asked
/// at the tap, before a turn exists, and only on the `providers` sample data
/// here, because the default sample data names no service.
extension VoiceTalkLiveTests {
  /// Stands for the view's own state behind the alert.
  @MainActor final class Question {
    var asking = false
    var binding: Binding<Bool> { Binding(get: { self.asking }, set: { self.asking = $0 }) }
  }

  /// A talk whose engine nobody chose and whose question nobody answered.
  func unchosen(_ rpc: ScriptedVoiceRpc, audio: SilentLiveAudio) -> VoiceTalk {
    let talk = talk(rpc, audio: audio, consent: nil)
    talk.settings = VoiceSettings(defaults: UserDefaults(suiteName: "voice-live-unasked-\(UUID().uuidString)")!)
    return talk
  }

  /// `tap` runs its turn in its own task; this waits for a sign of it.
  func until(_ condition: () -> Bool) async {
    let deadline = ContinuousClock.now + .seconds(5)
    while !condition(), ContinuousClock.now < deadline { try? await Task.sleep(for: .milliseconds(2)) }
  }

  @Test func aTapAsksBeforeAnyTurnBegins() async {
    let model = await model(.providers)
    let ready = VoiceStatus(liveKeySaved: true, liveAvailable: true, lockedPhoneVoice: false)
    for chosen in [true, false] {
      let rpc = ScriptedVoiceRpc()
      let audio = SilentLiveAudio()
      let talk = chosen ? talk(rpc, audio: audio, consent: nil) : unchosen(rpc, audio: audio)
      var began = 0
      talk.hooks.began = { began += 1 }
      if !chosen { talk.settings.apply(ready) }
      let question = Question()
      talk.tap(model: model, asking: question.binding)
      #expect(question.asking)
      try? await Task.sleep(for: .milliseconds(30))
      #expect(!talk.isRunning && began == 0, "No turn, Live Activity or engine hold")
      #expect(rpc.methods.isEmpty && audio.starts == 0, "No call and no microphone")
    }
  }

  @Test func aTapDoesNotAskWhereItCannotOrNeedNot() async {
    let model = await model(.providers)
    let locked = talk(ScriptedVoiceRpc(), audio: SilentLiveAudio(), consent: nil)
    #expect(locked.asksFirst(model))
    locked.isLocked = { true }
    #expect(!locked.asksFirst(model), "A locked phone cannot show it")

    let sample = talk(ScriptedVoiceRpc(), audio: SilentLiveAudio(), consent: nil)
    let sampleModel = await self.model()
    #expect(!sample.asksFirst(sampleModel), "Default sample data reaches no service")

    let builtIn = talk(ScriptedVoiceRpc(), audio: SilentLiveAudio(), consent: nil)
    builtIn.settings.engine = .builtIn
    #expect(!builtIn.asksFirst(model))

    for answer in [true, false] {
      #expect(!talk(ScriptedVoiceRpc(), audio: SilentLiveAudio(), consent: answer).asksFirst(model), "Asked once")
    }
  }

  @Test func aRunningTurnIsNotInterruptedByTheQuestion() async {
    let model = await model(.providers)
    let talk = talk(ScriptedVoiceRpc(), audio: SilentLiveAudio(), consent: nil)
    _ = await talk.talk(model: model, surface: .siri)
    #expect(talk.isRunning && !talk.asksFirst(model), "The tap goes to that turn, as before")
    talk.stop()
    #expect(talk.asksFirst(model))
  }

  /// The alert could not be shown: the next tap runs a turn, so Talk is never dead.
  @Test func aTapWhileAskingRunsBuiltIn() async {
    let model = await model(.providers)
    let rpc = ScriptedVoiceRpc()
    let talk = talk(rpc, audio: SilentLiveAudio(), consent: nil)
    let question = Question()
    question.asking = true
    talk.tap(model: model, asking: question.binding)
    #expect(!question.asking)
    await until { talk.lastPath == "built-in: not allowed" }
    #expect(talk.lastPath == "built-in: not allowed" && !rpc.methods.contains(VoiceMethod.liveStart))
    #expect(talk.settings.liveConsent == nil, "Still unanswered")
    await talk.waitUntilDone()
  }

  @Test func theAnswerRunsTheTurnItWasAskedFor() async {
    let model = await model(.providers)
    let allowed = talk(ScriptedVoiceRpc(), audio: SilentLiveAudio(), consent: nil)
    await allowed.answerConsent(true, model: model)
    #expect(allowed.lastPath == "live" && allowed.settings.liveConsent == true)
    allowed.stop()

    let rpc = ScriptedVoiceRpc()
    let declined = talk(rpc, audio: SilentLiveAudio(), consent: nil)
    let said = spoken(declined)
    await declined.answerConsent(false, model: model)
    #expect(declined.lastPath == "built-in: not allowed" && declined.settings.liveConsent == false)
    #expect(!rpc.methods.contains(VoiceMethod.liveStart))
    await declined.waitUntilDone()
    #expect(!said().contains { $0.contains("GPT-Live") }, "Someone who said no hears nothing about it")
  }

  @Test func answeringWhileAnotherTurnRunsSavesTheAnswerAndLeavesTheTurn() async {
    let model = await model(.providers)
    let rpc = ScriptedVoiceRpc()
    let talk = talk(rpc, audio: SilentLiveAudio(), consent: nil)
    var ended = 0
    talk.hooks.ended = { ended += 1 }
    let question = Question()
    talk.tap(model: model, asking: question.binding)
    #expect(question.asking)
    // Siri or CarPlay starts its own turn while the question is open.
    _ = await talk.talk(model: model, surface: .siri)
    #expect(talk.isRunning)
    await talk.answerConsent(true, model: model)
    #expect(talk.isRunning && ended == 0 && talk.settings.liveConsent == true)
    #expect(!rpc.methods.contains(VoiceMethod.liveStart))
    await talk.waitUntilDone()
    #expect(ended == 1)
  }

  @Test func stoppingWhileTheQuestionIsOpenLeavesItOpen() async {
    let talk = talk(ScriptedVoiceRpc(), audio: SilentLiveAudio(), consent: nil)
    let question = Question()
    talk.tap(model: await model(.providers), asking: question.binding)
    talk.stop()
    #expect(question.asking && talk.settings.liveConsent == nil)
  }

  @Test func answeringOnAPhoneThatLockedMeanwhileTakesTheLockedPath() async {
    let full = ScriptedVoiceRpc()
    let voice = ScriptedVoiceRpc()
    let talk = talk(full, audio: SilentLiveAudio(), consent: nil)
    talk.settings.worksWhenLocked = true
    talk.lockedRoute = { _ in voice }
    talk.lockedEnded = { _, _ in }
    let model = await model(.providers)
    let question = Question()
    talk.tap(model: model, asking: question.binding)
    #expect(question.asking)
    talk.isLocked = { true }
    await talk.answerConsent(true, model: model)
    #expect(voice.methods.first == VoiceMethod.liveStart)
    #expect(full.methods.isEmpty, "The full session is unreadable while locked")
    talk.stop()
  }

  @Test func anUnknownComputerRunsBuiltInWithoutAWordAndTheNextTapAsks() async {
    let model = await model(.providers)
    let rpc = ScriptedVoiceRpc()
    let talk = unchosen(rpc, audio: SilentLiveAudio())
    let said = spoken(talk)
    let question = Question()
    talk.tap(model: model, asking: question.binding)
    #expect(!question.asking, "Whether the computer has GPT-Live is not known yet")
    await until { talk.lastPath == "built-in: not allowed" }
    await talk.waitUntilDone()
    #expect(!said().contains { $0.contains("GPT-Live") })
    #expect(!rpc.methods.contains(VoiceMethod.liveStart))
    // The turn itself read the status beside it, with no call from here.
    await until { talk.settings.gptLiveReady }
    #expect(rpc.methods.contains(VoiceMethod.status) && talk.settings.gptLiveReady)
    #expect(!talk.settings.engineChosen, "Ready alone turns nothing on")
    talk.tap(model: model, asking: question.binding)
    #expect(question.asking)
  }

  @Test func entriesThatCannotAskRunBuiltInAndExplainOnlyASavedGPTLive() async {
    let notice = VoiceTalk.notice(.needsConsent)
    #expect(notice != nil)
    let model = await model(.providers)
    for surface in [VoiceSurface.siri, .carplay, .phone] {
      for saved in [true, false] {
        let rpc = ScriptedVoiceRpc()
        let talk = saved ? talk(rpc, audio: SilentLiveAudio(), consent: nil) : unchosen(rpc, audio: SilentLiveAudio())
        let said = spoken(talk)
        _ = await talk.talk(model: model, surface: surface)
        await talk.waitUntilDone()
        #expect(!rpc.methods.contains(VoiceMethod.liveStart), "\(surface)")
        #expect(said().contains { $0 == notice } == saved, "\(surface)")
      }
    }
  }

  @Test func turningLiveVoiceOffWhileTheStatusIsReadStartsNothingLive() async {
    let rpc = ScriptedVoiceRpc()
    let talk = talk(rpc, audio: SilentLiveAudio())
    rpc.duringStatus = { [weak talk] in talk?.allowLive(false) }
    _ = await talk.talk(model: await model())
    #expect(talk.lastPath == "built-in: not allowed" && !rpc.methods.contains(VoiceMethod.liveStart))
    await talk.waitUntilDone()
  }

  @Test func turningLiveVoiceOffEndsALiveTurnOpenOrOpeningButNotABuiltInOne() async {
    let model = await model()
    let audio = SilentLiveAudio()
    let open = talk(ScriptedVoiceRpc(), audio: audio)
    _ = await open.talk(model: model)
    #expect(open.isRunning && audio.listening)
    open.allowLive(false)
    #expect(!open.isRunning && !audio.listening)
    #expect(open.settings.engine == .gptLive, "The engine is kept for when it is allowed again")

    let rpc = ScriptedVoiceRpc()
    let opening = talk(rpc, audio: SilentLiveAudio())
    rpc.duringStart = { [weak opening] in opening?.allowLive(false) }
    _ = await opening.talk(model: model)
    #expect(!opening.isRunning && opening.lastPath != "live")

    let builtIn = talk(ScriptedVoiceRpc(), audio: SilentLiveAudio())
    builtIn.settings.engine = .builtIn
    _ = await builtIn.talk(model: model)
    #expect(builtIn.isRunning)
    builtIn.allowLive(false)
    #expect(builtIn.isRunning)
    await builtIn.waitUntilDone()
  }

  /// The Watch's session is ended by its own relay, once the answer is saved.
  @Test func turningLiveVoiceOffIsPassedOnAndAllowingItIsNot() {
    let talk = talk(ScriptedVoiceRpc(), audio: SilentLiveAudio())
    var allowedThen: [Bool] = []
    talk.onLiveTurnedOff = { [weak talk] in allowedThen.append(talk?.settings.liveAllowed ?? true) }
    talk.allowLive(true)
    #expect(allowedThen.isEmpty)
    talk.allowLive(false)
    #expect(allowedThen == [false])
  }

  @Test func aDeclinedLiveVoiceStillReadsStatusForTranscribing() async {
    let rpc = ScriptedVoiceRpc()
    let talk = talk(rpc, audio: SilentLiveAudio(), consent: false)
    talk.settings.transcribeWithElevenLabs = true
    _ = await talk.talk(model: await model())
    await until { rpc.methods.contains(VoiceMethod.status) }
    #expect(rpc.methods.contains(VoiceMethod.status) && !rpc.methods.contains(VoiceMethod.liveStart))
    await talk.waitUntilDone()
  }
}

/// `voice.ask` and `voice.reply` as the machine answers them over the voice-only login.
@MainActor final class AskReplyRpc: VoiceRpc {
  var methods: [String] = []
  var asked: [VoiceAskInput] = []
  /// Answers to `voice.reply`, in order; the last one repeats.
  var replies: [Result<JSONValue, Error>] = [.success(AskReplyRpc.done("Best match: Fix iPhone notification badges, from last Tuesday."))]
  var askError: Error?
  var liveError: Error?

  static func done(_ spoken: String, more: Bool = false) -> JSONValue {
    .object(["state": .string("done"), "spoken": .string(spoken), "more": .bool(more)])
  }
  static let working: JSONValue = .object(["state": .string("working"), "spoken": .null, "more": .bool(false)])

  func call(_ method: String, _ payload: JSONValue) async throws -> JSONValue {
    methods.append(method)
    switch method {
    case VoiceMethod.ask:
      if let askError { throw askError }
      let input = try payload.decode(VoiceAskInput.self)
      asked.append(input)
      return .object(["requestId": .string("voice:phone:\(input.utteranceId)"), "delivery": .string("started")])
    case VoiceMethod.reply:
      let next = replies.count > 1 ? replies.removeFirst() : replies[0]
      return try next.get()
    case VoiceMethod.liveStart:
      throw liveError ?? ServerError(kind: .other(tag: "RpcMethodNotFound"), message: "No.")
    default: return .object([:])
    }
  }

  func stream(_ method: String, _ payload: JSONValue) async throws -> AsyncThrowingStream<JSONValue, Error> {
    methods.append(method)
    return AsyncThrowingStream { $0.finish() }
  }
}

@MainActor final class HeardWords: VoiceListening {
  let words: String
  init(_ words: String) { self.words = words }
  func listen(locale: Locale, hints: [String]) async throws -> String { words }
  func cancel() {}
}

/// A daily question or a find request through Siri on a locked phone, on the
/// built-in engine over the voice-only login (1702 AC-06).
@MainActor @Suite struct VoiceTalkLockedTests {
  static let findWords = "Find the thread where we fixed iPhone notifications last week"

  func model() async -> AppModel {
    let engine = FixtureEngine(scenario: .default)
    engine.latency = .milliseconds(5)
    engine.streamDelay = .zero
    let model = AppModel(engine: engine, defaults: UserDefaults(suiteName: "voice-locked-\(UUID().uuidString)")!)
    for _ in 0..<200 where model.isLoading { try? await Task.sleep(for: .milliseconds(5)) }
    return model
  }

  /// A locked phone with Talk while locked on and the given login.
  func talk(_ voice: AskReplyRpc?, engine: VoiceEngineChoice = .builtIn, consent: Bool? = true, words: String = findWords) -> (VoiceTalk, () -> [String], () -> [LiveUnavailable?]) {
    let talk = VoiceTalk()
    talk.settings = VoiceSettings(defaults: UserDefaults(suiteName: "voice-locked-settings-\(UUID().uuidString)")!)
    talk.settings.engine = engine
    talk.settings.liveConsent = consent
    talk.settings.worksWhenLocked = true
    talk.isLocked = { true }
    talk.liveRoute = { _ in Issue.record("The full session is unreadable while locked"); return nil }
    talk.liveAudio = { SilentLiveAudio() }
    talk.lockedRoute = { _ in voice }
    talk.lockedPrepare = { _, _ in Issue.record("No mint while locked") }
    talk.listener = { HeardWords(words) }
    var ended: [LiveUnavailable?] = []
    talk.lockedEnded = { _, problem in ended.append(problem) }
    var said: [String] = []
    talk.hooks.phase = { _, words in if let words, said.last != words { said.append(words) } }
    return (talk, { said }, { ended })
  }

  @Test func aFindRequestGoesOverTheVoiceLoginAndTheBestMatchIsSpoken() async {
    let voice = AskReplyRpc()
    voice.replies = [.success(AskReplyRpc.working), .success(AskReplyRpc.done("Best match: Fix iPhone notification badges, from last Tuesday."))]
    let (talk, said, ended) = talk(voice)
    let words = await talk.talk(model: await model())
    await talk.waitUntilDone()
    #expect(words == Self.findWords)
    #expect(voice.methods == [VoiceMethod.ask, VoiceMethod.reply, VoiceMethod.reply])
    #expect(voice.asked.first?.text == Self.findWords, "The machine adds its own note; the words go as heard")
    #expect(voice.asked.first?.surface == .phone, "Called with no entry named: the Talk button")
    #expect(said().contains("Best match: Fix iPhone notification badges, from last Tuesday."))
    #expect(ended() == [nil], "The voice connection is let go once")
    #expect(!talk.isRunning)
  }

  @Test func aClarifyingQuestionIsSpokenAsTheAnswer() async {
    let voice = AskReplyRpc()
    voice.replies = [.success(AskReplyRpc.done("Two threads fit: badges or the lock screen sound. Which one?"))]
    let (talk, said, _) = talk(voice)
    _ = await talk.talk(model: await model())
    await talk.waitUntilDone()
    #expect(said().contains("Two threads fit: badges or the lock screen sound. Which one?"))
  }

  @Test func aLongAnswerSaysTheRestWaitsForTheAsking() async {
    let voice = AskReplyRpc()
    voice.replies = [.success(AskReplyRpc.done("Best match: Fix iPhone notification badges. The rest is on your phone.", more: true))]
    let (talk, said, _) = talk(voice)
    _ = await talk.talk(model: await model())
    await talk.waitUntilDone()
    #expect(said().last?.hasSuffix("The rest is on your phone.") == true)
  }

  @Test func whatNeedsMeRunsLockedWithoutAMicrophone() async {
    let voice = AskReplyRpc()
    voice.replies = [.success(AskReplyRpc.done("Two threads need you."))]
    let (talk, said, ended) = talk(voice)
    talk.hooks.phase = { phase, words in #expect(phase != .listening) ; _ = words }
    await talk.ask(VoiceTalk.whatNeedsMe, model: await model())
    await talk.waitUntilDone()
    #expect(voice.asked.map(\.text) == [VoiceTalk.whatNeedsMe])
    #expect(ended() == [nil])
    _ = said
  }

  @Test func noSavedLoginSaysHowToRenewIt() async {
    let (talk, said, _) = talk(nil)
    _ = await talk.talk(model: await model())
    await talk.waitUntilDone()
    #expect(said().contains(VoiceLockedPhone.renewNotice))
    #expect(!talk.isRunning)
  }

  @Test func aRefusedLoginSaysHowToRenewAndIsDropped() async {
    let voice = AskReplyRpc()
    voice.askError = ServerError(kind: .authorization(requiredScope: "voice:converse"), message: "No.")
    let (talk, said, ended) = talk(voice)
    _ = await talk.talk(model: await model())
    await talk.waitUntilDone()
    #expect(said().contains(VoiceLockedPhone.renewNotice))
    #expect(ended() == [.needsUnlock])
  }

  @Test func theSwitchOffOnTheMachineSaysSo() async {
    let voice = AskReplyRpc()
    voice.replies = [.failure(ServerError(kind: .authorization(requiredScope: nil), message: VoiceLockedPhone.switchedOffNotice))]
    let (talk, said, ended) = talk(voice)
    _ = await talk.talk(model: await model())
    await talk.waitUntilDone()
    #expect(said().contains(VoiceLockedPhone.switchedOffNotice))
    #expect(ended() == [.lockedOff])
  }

  @Test func aLostConnectionSaysToAskAgainAndKeepsTheLogin() async {
    let voice = AskReplyRpc()
    voice.askError = TransportError.unreachable("No voice connection")
    let (talk, said, ended) = talk(voice)
    _ = await talk.talk(model: await model())
    await talk.waitUntilDone()
    #expect(said().contains(VoiceLockedPhone.retryNotice))
    #expect(ended() == [.unreachable], "Only a refused login is dropped")
  }

  @Test func persiOffOnTheMachineSaysTheMachinesOwnWords() async {
    let voice = AskReplyRpc()
    let message = "Persi is turned off on this machine. Turn it on in Settings."
    voice.askError = ServerError(kind: .other(tag: "VoiceConverseError"), message: message, raw: .object(["reason": .string("percy-off"), "message": .string(message)]))
    let (talk, said, _) = talk(voice)
    _ = await talk.talk(model: await model())
    await talk.waitUntilDone()
    #expect(said().contains(message))
  }

  @Test func gptLiveWithoutAKeyCarriesOnBuiltInOverTheSameLogin() async {
    let voice = AskReplyRpc()
    voice.liveError = ServerError(kind: .other(tag: "VoiceConverseError"), message: "Live voice needs an OpenAI key saved on this machine.", raw: .object(["reason": .string("no-live-key"), "message": .string("Live voice needs an OpenAI key saved on this machine."), "fallback": .string("builtin")]))
    let (talk, said, _) = talk(voice, engine: .gptLive)
    _ = await talk.talk(model: await model())
    await talk.waitUntilDone()
    #expect(voice.methods.first == VoiceMethod.liveStart)
    #expect(voice.methods.contains(VoiceMethod.ask))
    #expect(said().contains("Best match: Fix iPhone notification badges, from last Tuesday."))
  }

  /// 2128: a locked phone cannot ask, so without a yes it runs built-in over
  /// the same login, and explains the voice only to someone never asked.
  @Test func gptLiveNotAllowedRunsBuiltInOverTheVoiceLogin() async {
    let notice = VoiceTalk.notice(.needsConsent)
    for consent in [nil, false] as [Bool?] {
      let voice = AskReplyRpc()
      let (talk, said, _) = talk(voice, engine: .gptLive, consent: consent)
      _ = await talk.talk(model: await model())
      await talk.waitUntilDone()
      #expect(!voice.methods.contains(VoiceMethod.liveStart) && voice.methods.contains(VoiceMethod.ask))
      #expect(said().contains { $0 == notice } == (consent == nil))
      #expect(said().contains("Best match: Fix iPhone notification badges, from last Tuesday."))
    }
  }

  @Test func aSiriQuestionIsAskedOnceWithoutTheMicrophone() async {
    let voice = AskReplyRpc()
    let (talk, said, ended) = talk(voice)
    var listened = false
    talk.hooks.phase = { phase, _ in if phase == .listening { listened = true } }
    await talk.ask(Self.findWords, model: await model())
    await talk.waitUntilDone()
    #expect(!listened)
    #expect(voice.asked.map(\.text) == [Self.findWords])
    #expect(ended() == [nil])
    _ = said
  }

  @Test func aLockedTurnDoesNotWakeTheFullSession() {
    let talk = VoiceTalk()
    talk.isLocked = { true }
    #expect(!talk.holdsEngine)
    talk.isLocked = { false }
    #expect(talk.holdsEngine)
  }

  @Test func eachEntryNamesItsOwnSurface() async {
    for surface in [VoiceSurface.siri, .carplay, .phone] {
      let voice = AskReplyRpc()
      let (talk, _, _) = talk(voice)
      _ = await talk.talk(model: await model(), surface: surface)
      await talk.waitUntilDone()
      #expect(voice.asked.first?.surface == surface)
    }
  }

  /// Siri started the app cold: machines still loading. With the voice login
  /// ready the turn does not wait for the rest of the model.
  @Test func aColdLockedStartDoesNotWaitForTheWholeModel() async {
    let model = await model()
    model.isLoading = true
    let voice = AskReplyRpc()
    let (talk, said, _) = talk(voice)
    talk.loadWait = .seconds(5)
    let start = ContinuousClock.now
    var asked: ContinuousClock.Instant?
    talk.hooks.phase = { phase, _ in if phase == .thinking, asked == nil { asked = .now } }
    _ = await talk.talk(model: model)
    await talk.waitUntilDone()
    let toAsk = asked.map { start.duration(to: $0) }
    print("1702 cold locked start: words sent after \(toAsk.map { "\($0)" } ?? "never")")
    #expect(toAsk.map { $0 < .seconds(1) } == true)
    _ = said
  }

  /// 1719: Persi's own machine wins when ready; a slow machine is waited for
  /// only while the pick is unclear, and passed over once time is up.
  @Test func theVoiceMachinePickPrefersPersisOwnAndPassesOverSilentOnes() {
    let answers = VoiceMachineAnswers()
    let ids = ["own", "m4", "m3"]
    #expect(answers.decide(ids, waiting: true) == nil)
    answers.ready["m4"] = true
    #expect(answers.decide(ids, waiting: true) == nil)
    #expect(answers.decide(ids, waiting: false) == .machine("m4"))
    answers.ready["own"] = false
    #expect(answers.decide(ids, waiting: true) == .machine("m4"))
    answers.ready["own"] = true
    #expect(answers.decide(ids, waiting: true) == .machine("own"))
    // A chosen voice: a ready machine without it waits for one that has it.
    let voiced = VoiceMachineAnswers()
    voiced.ready["own"] = true; voiced.voiced["own"] = false
    #expect(voiced.decide(ids, waiting: true) == nil, "the others may have the voice")
    #expect(voiced.decide(ids, waiting: false) == .machine("own"), "out of time: ready beats nothing")
    voiced.ready["m4"] = true; voiced.voiced["m4"] = true
    #expect(voiced.decide(ids, waiting: true) == .machine("m4"), "the one with the voice wins over the first ready")
    // A faster peer never takes Persi's own place before it has answered.
    let fast = VoiceMachineAnswers()
    fast.ready["m4"] = true; fast.voiced["m4"] = true
    #expect(fast.decide(ids, waiting: true) == nil, "Persi's own machine has not answered yet")
    fast.ready["own"] = true; fast.voiced["own"] = true
    #expect(fast.decide(ids, waiting: true) == .machine("own"))
    let none = VoiceMachineAnswers()
    none.ready = ["own": false, "m4": false, "m3": false]
    #expect(none.decide(ids, waiting: true) == .noneReady)
    #expect(none.decide(ids, waiting: false) == nil)
  }
}
