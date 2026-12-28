import AVFoundation
import Foundation
import Speech

enum Jarvis2SpeechProbeState: String {
    case builtInReady = "built_in_ready"
    case weightsPresent = "weights_present"
    case notInstalled = "not_installed"
    case unavailable = "unavailable"
    case unverifiedUnknown = "unverified_unknown"
}

/// Bounded exponential backoff policy for speech recognizer restarts so a persistent
/// recognizer error backs off and closes the mic cleanly instead of looping forever.
struct Jarvis2VoiceRestartPolicy {
    let baseDelaySec: Double
    let maxConsecutiveErrors: Int
    let steadySessionResetSec: Double
    private(set) var consecutiveErrors: Int = 0

    init(baseDelaySec: Double = 0.15, maxConsecutiveErrors: Int = 4, steadySessionResetSec: Double = 10.0) {
        self.baseDelaySec = baseDelaySec
        self.maxConsecutiveErrors = maxConsecutiveErrors
        self.steadySessionResetSec = steadySessionResetSec
    }

    mutating func reset() {
        consecutiveErrors = 0
    }

    mutating func nextDelay(hadError: Bool, sessionDurationSec: Double = 0.0) -> Double? {
        if !hadError {
            consecutiveErrors = 0
            return baseDelaySec
        }
        if sessionDurationSec >= steadySessionResetSec {
            consecutiveErrors = 0
        }
        consecutiveErrors += 1
        if consecutiveErrors > maxConsecutiveErrors {
            return nil
        }
        return baseDelaySec * pow(2.0, Double(consecutiveErrors - 1))
    }
}

/// Real macOS speech-in (SFSpeechRecognizer + AVAudioEngine) and speech-out (AVSpeechSynthesizer),
/// serialized on a dedicated queue with monotonic generation guards and pause-after-speech
/// endpointing so utterances finalize cleanly and stale callbacks cannot stop newer sessions.
final class Jarvis2VoiceRuntime: NSObject, AVSpeechSynthesizerDelegate, @unchecked Sendable {
    private let queue = DispatchQueue(label: "com.persi.jarvis2.voice")
    private let synthesizer = AVSpeechSynthesizer()
    private var audioEngine: AVAudioEngine?
    private var recognitionRequest: SFSpeechAudioBufferRecognitionRequest?
    private var recognitionTask: SFSpeechRecognitionTask?
    private var listenGeneration: UInt64 = 0
    private var silenceTimer: DispatchWorkItem?
    private var restartTimer: DispatchWorkItem?
    private var restartPolicy = Jarvis2VoiceRestartPolicy()
    private var sessionStartedAt: Date?
    private var utterances = Jarvis2UtteranceTracker()
    private var lastPartialText = ""
    private var isSpeaking = false
    private var keepListening = false
    private var resumeListeningAfterSpeech = false
    private var micOpen = false
    /// "apple-speech" (the default) or "parakeet-local". An explicit local choice never falls back
    /// to Apple's recognizer: when local speech cannot run, the mic stays off and the reason is reported.
    private var selectedEngine = "apple-speech"
    private var localDirectory: String?
    /// `Jarvis2LocalSpeechAvailability.fingerprint` of the folder whose weights last verified.
    private var localVerifiedFingerprint: String?
    private lazy var localGate = Jarvis2LocalStartGate(callbackQueue: queue)
    private var localSession: Jarvis2LocalListenSession?
    #if LIVE_LOCAL_SPEECH
    /// A LocalSpeechBackend (macOS 14 and newer); held untyped so the helper still loads on macOS 12 and 13.
    private var localBackend: AnyObject?
    #endif

    override init() {
        super.init()
        synthesizer.delegate = self
    }

    func speak(text: String, voiceName: String?) -> (ok: Bool, detail: String) {
        return queue.sync {
            let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty else { return (true, "empty_noop") }
            if keepListening {
                resumeListeningAfterSpeech = true
            }
            keepListening = false
            let wasOpen = micOpen
            teardownRecognitionLocked()
            if wasOpen {
                Jarvis2Json.emit(Jarvis2MicStateEvent(listening: false, reason: "muted_for_tts"))
            }
            if synthesizer.isSpeaking {
                synthesizer.stopSpeaking(at: .immediate)
            }
            let utterance = AVSpeechUtterance(string: trimmed)
            if let name = voiceName, !name.isEmpty,
               let matched = AVSpeechSynthesisVoice.speechVoices().first(where: { $0.name.caseInsensitiveCompare(name) == .orderedSame }) {
                utterance.voice = matched
            } else {
                utterance.voice = AVSpeechSynthesisVoice(language: Locale.current.identifier) ?? AVSpeechSynthesisVoice(language: "en-US")
            }
            utterance.rate = AVSpeechUtteranceDefaultSpeechRate
            utterances.started(utterance)
            isSpeaking = true
            synthesizer.speak(utterance)
            return (true, "speaking:\(utterance.voice?.name ?? "default")")
        }
    }

    func stopSpeaking() {
        queue.sync {
            resumeListeningAfterSpeech = false
            // The stop owes the speech_done itself: the synthesizer's didCancel for this utterance
            // no longer matches once it is cleared, and may not come at all if speech had not begun.
            let owed = utterances.stopped()
            if synthesizer.isSpeaking {
                synthesizer.stopSpeaking(at: .immediate)
            }
            isSpeaking = false
            if owed {
                Jarvis2Json.emit(Jarvis2SpeechDoneEvent(interrupted: true))
            }
        }
    }

    func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didFinish utterance: AVSpeechUtterance) {
        queue.async { [weak self] in
            guard let self, self.utterances.ended(utterance) else { return }
            self.isSpeaking = false
            Jarvis2Json.emit(Jarvis2SpeechDoneEvent(interrupted: false))
            if self.resumeListeningAfterSpeech {
                self.resumeListeningAfterSpeech = false
                self.restartPolicy.reset()
                self.keepListening = true
                let res = self.beginRecognitionLocked()
                if !res.ok {
                    self.keepListening = false
                    Jarvis2Json.emit(Jarvis2MicStateEvent(listening: false, reason: res.detail))
                } else {
                    Jarvis2Json.emit(Jarvis2MicStateEvent(listening: true, reason: "resumed_after_tts"))
                }
            }
        }
    }

    func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didCancel utterance: AVSpeechUtterance) {
        queue.async { [weak self] in
            guard let self, self.utterances.ended(utterance) else { return }
            self.isSpeaking = false
            self.resumeListeningAfterSpeech = false
            Jarvis2Json.emit(Jarvis2SpeechDoneEvent(interrupted: true))
        }
    }

    func startListening(engine: String? = nil, modelDirectory: String? = nil) -> (ok: Bool, detail: String) {
        return queue.sync {
            resumeListeningAfterSpeech = false
            restartPolicy.reset()
            let chosen = engine ?? "apple-speech"
            guard chosen == "apple-speech" || chosen == "parakeet-local" else {
                return (false, "speech_input_unavailable:\(chosen)")
            }
            selectedEngine = chosen
            if chosen == "parakeet-local" {
                return startLocalLocked(directory: modelDirectory)
            }
            localGate.cancel()
            keepListening = true
            let res = beginRecognitionLocked()
            if !res.ok {
                keepListening = false
                Jarvis2Json.emit(Jarvis2MicStateEvent(listening: false, reason: res.detail))
            } else {
                Jarvis2Json.emit(Jarvis2MicStateEvent(listening: true, reason: "started"))
            }
            return res
        }
    }

    /// Voice queue. Answers at once; the weights are verified on another queue and listening starts
    /// when they pass, unless a stop came first.
    private func startLocalLocked(directory: String?) -> (ok: Bool, detail: String) {
        guard Jarvis2LocalSpeechAvailability.engineLinked else {
            return (false, "parakeet_unavailable:engine_not_linked")
        }
        guard let directory, !directory.isEmpty else { return (false, "parakeet_unavailable:weights_path_missing") }
        guard AVCaptureDevice.authorizationStatus(for: .audio) == .authorized else {
            return (false, "permission_required:microphone")
        }
        keepListening = true
        if localDirectory == directory,
           Jarvis2LocalSpeechAvailability.stillVerified(localVerifiedFingerprint, directory: directory) {
            let res = beginRecognitionLocked()
            if !res.ok {
                keepListening = false
                Jarvis2Json.emit(Jarvis2MicStateEvent(listening: false, reason: res.detail))
            } else {
                Jarvis2Json.emit(Jarvis2MicStateEvent(listening: true, reason: "started"))
            }
            return res
        }
        localDirectory = directory
        localVerifiedFingerprint = nil
        // Taken before hashing: a file changed during verification no longer matches next time.
        let fingerprint = Jarvis2LocalSpeechAvailability.fingerprint(directory)
        localGate.begin(directory: directory) { [weak self] outcome in
            guard let self else { return }
            switch outcome {
            case .ready:
                guard self.localDirectory == directory else { return }
                self.localVerifiedFingerprint = fingerprint
                guard self.keepListening, !self.isSpeaking, self.selectedEngine == "parakeet-local" else { return }
                let res = self.beginRecognitionLocked()
                if !res.ok { self.keepListening = false }
                Jarvis2Json.emit(Jarvis2MicStateEvent(listening: res.ok, reason: res.ok ? "started" : res.detail))
            case .failed(let reason):
                self.keepListening = false
                self.resumeListeningAfterSpeech = false
                Jarvis2Json.emit(Jarvis2MicStateEvent(listening: false, reason: "parakeet_unavailable:\(reason)"))
            case .cancelled:
                return
            }
        }
        return (true, "verifying:parakeet-local")
    }

    func stopListening() {
        queue.sync {
            localGate.cancel()
            let wasActive = keepListening || micOpen || resumeListeningAfterSpeech
            keepListening = false
            resumeListeningAfterSpeech = false
            restartPolicy.reset()
            teardownRecognitionLocked()
            if wasActive {
                Jarvis2Json.emit(Jarvis2MicStateEvent(listening: false, reason: "stopped"))
            }
        }
    }

    private func beginRecognitionLocked() -> (ok: Bool, detail: String) {
        if selectedEngine == "parakeet-local" { return beginLocalRecognitionLocked() }
        return beginAppleRecognitionLocked()
    }

    /// Voice queue. Only after the weights for this folder were verified in this process.
    private func beginLocalRecognitionLocked() -> (ok: Bool, detail: String) {
        #if LIVE_LOCAL_SPEECH
        guard #available(macOS 14, *) else { return (false, "parakeet_unavailable:needs_macos_14") }
        guard let directory = localDirectory,
              Jarvis2LocalSpeechAvailability.stillVerified(localVerifiedFingerprint, directory: directory)
        else {
            return (false, "parakeet_unavailable:not_verified")
        }
        guard AVCaptureDevice.authorizationStatus(for: .audio) == .authorized else {
            return (false, "permission_required:microphone")
        }
        teardownRecognitionLocked()
        let generation = listenGeneration
        let backend: LocalSpeechBackend
        if let existing = localBackend as? LocalSpeechBackend, existing.directory == directory, existing.state != .failed {
            backend = existing
        } else {
            backend = LocalSpeechBackend(directory: directory)
            backend.onFailed = { [weak self] in
                self?.queue.async {
                    guard let self, self.selectedEngine == "parakeet-local" else { return }
                    self.keepListening = false
                    self.teardownRecognitionLocked()
                    Jarvis2Json.emit(Jarvis2MicStateEvent(listening: false, reason: "parakeet_unavailable:load_failed"))
                }
            }
            localBackend = backend
        }
        // Loading is main-thread only and returns at once; the model loads on its own queue.
        DispatchQueue.main.async { backend.prepare() }
        let session = Jarvis2LocalListenSession(
            backend: backend,
            queue: queue,
            output: .init(
                partial: { text in Jarvis2Json.emit(Jarvis2TranscriptEvent(isFinal: false, text: text)) },
                final: { text in Jarvis2Json.emit(Jarvis2TranscriptEvent(isFinal: true, text: text)) },
                failed: { [weak self] _ in
                    guard let self else { return }
                    self.keepListening = false
                    self.teardownRecognitionLocked()
                    Jarvis2Json.emit(Jarvis2MicStateEvent(listening: false, reason: "parakeet_unavailable:recognizer_failed"))
                }
            )
        )
        guard session.start() else { return (false, "parakeet_unavailable:segment_failed") }
        let engine = AVAudioEngine()
        let inputNode = engine.inputNode
        let format = inputNode.outputFormat(forBus: 0)
        inputNode.installTap(onBus: 0, bufferSize: 1024, format: format) { [weak self] buffer, _ in
            guard let copy = Jarvis2VoiceRuntime.copy(buffer) else { return }
            self?.queue.async {
                guard let self, self.listenGeneration == generation else { return }
                self.localSession?.append(copy)
            }
        }
        do {
            engine.prepare()
            try engine.start()
        } catch {
            inputNode.removeTap(onBus: 0)
            session.cancel()
            return (false, "audio_engine_start_failed:\(error.localizedDescription)")
        }
        audioEngine = engine
        localSession = session
        micOpen = true
        sessionStartedAt = Date()
        return (true, "listening:parakeet-local")
        #else
        return (false, "parakeet_unavailable:engine_not_linked")
        #endif
    }

    /// The tap reuses its buffer, so each one is copied before it leaves the audio thread.
    static func copy(_ buffer: AVAudioPCMBuffer) -> AVAudioPCMBuffer? {
        guard let out = AVAudioPCMBuffer(pcmFormat: buffer.format, frameCapacity: buffer.frameLength) else { return nil }
        out.frameLength = buffer.frameLength
        let channels = Int(buffer.format.channelCount)
        if let src = buffer.floatChannelData, let dst = out.floatChannelData {
            for channel in 0..<channels {
                dst[channel].update(from: src[channel], count: Int(buffer.frameLength))
            }
            return out
        }
        return nil
    }

    private func beginAppleRecognitionLocked() -> (ok: Bool, detail: String) {
        // Never trigger macOS TCC permission prompts automatically.
        let micStatus = AVCaptureDevice.authorizationStatus(for: .audio)
        guard micStatus == .authorized else {
            return (false, "permission_required:microphone")
        }
        let speechStatus = SFSpeechRecognizer.authorizationStatus()
        guard speechStatus == .authorized else {
            return (false, "permission_required:speech")
        }
        guard let recognizer = SFSpeechRecognizer(locale: Locale(identifier: "en-US")), recognizer.isAvailable else {
            return (false, "speech_recognizer_unavailable")
        }

        teardownRecognitionLocked()
        listenGeneration &+= 1
        let generation = listenGeneration
        lastPartialText = ""

        let engine = AVAudioEngine()
        let request = SFSpeechAudioBufferRecognitionRequest()
        request.shouldReportPartialResults = true
        if recognizer.supportsOnDeviceRecognition {
            request.requiresOnDeviceRecognition = true
        }

        let inputNode = engine.inputNode
        let format = inputNode.outputFormat(forBus: 0)
        inputNode.installTap(onBus: 0, bufferSize: 1024, format: format) { buffer, _ in
            request.append(buffer)
        }

        do {
            engine.prepare()
            try engine.start()
        } catch {
            inputNode.removeTap(onBus: 0)
            return (false, "audio_engine_start_failed:\(error.localizedDescription)")
        }

        self.audioEngine = engine
        self.recognitionRequest = request
        self.micOpen = true
        self.sessionStartedAt = Date()
        self.recognitionTask = recognizer.recognitionTask(with: request) { [weak self] result, error in
            guard let self else { return }
            self.queue.async {
                guard self.listenGeneration == generation else { return }
                if let result {
                    let text = result.bestTranscription.formattedString.trimmingCharacters(in: .whitespacesAndNewlines)
                    if !text.isEmpty {
                        self.restartPolicy.reset()
                        self.lastPartialText = text
                        Jarvis2Json.emit(
                            Jarvis2TranscriptEvent(
                                isFinal: result.isFinal,
                                text: text
                            )
                        )
                        if !result.isFinal {
                            self.scheduleSilenceEndpointLocked(generation: generation)
                        }
                    }
                }
                if error != nil || (result?.isFinal ?? false) {
                    let hadError = error != nil && !(result?.isFinal ?? false)
                    let sessionDurationSec = self.sessionStartedAt.map { Date().timeIntervalSince($0) } ?? 0.0
                    self.teardownRecognitionLocked()
                    if self.keepListening && !self.isSpeaking {
                        if let delaySec = self.restartPolicy.nextDelay(hadError: hadError, sessionDurationSec: sessionDurationSec) {
                            self.scheduleRestartLocked(generation: self.listenGeneration, delaySec: delaySec)
                        } else {
                            self.keepListening = false
                            Jarvis2Json.emit(Jarvis2MicStateEvent(listening: false, reason: "recognizer_error_limit"))
                        }
                    } else {
                        let reason = error != nil ? "recognizer_error" : "final_stopped"
                        Jarvis2Json.emit(Jarvis2MicStateEvent(listening: false, reason: reason))
                    }
                }
            }
        }
        return (true, "listening:apple-speech")
    }

    private func scheduleRestartLocked(generation: UInt64, delaySec: Double) {
        restartTimer?.cancel()
        let item = DispatchWorkItem { [weak self] in
            guard let self, self.listenGeneration == generation else { return }
            guard self.keepListening && !self.isSpeaking else {
                Jarvis2Json.emit(Jarvis2MicStateEvent(listening: false, reason: "restart_skipped"))
                return
            }
            let res = self.beginRecognitionLocked()
            if !res.ok {
                self.keepListening = false
                Jarvis2Json.emit(Jarvis2MicStateEvent(listening: false, reason: res.detail))
            }
        }
        restartTimer = item
        queue.asyncAfter(deadline: .now() + delaySec, execute: item)
    }

    private func scheduleSilenceEndpointLocked(generation: UInt64) {
        silenceTimer?.cancel()
        let item = DispatchWorkItem { [weak self] in
            guard let self, self.listenGeneration == generation else { return }
            self.recognitionRequest?.endAudio()
        }
        silenceTimer = item
        queue.asyncAfter(deadline: .now() + 1.4, execute: item)
    }

    private func teardownRecognitionLocked() {
        listenGeneration &+= 1
        localSession?.cancel()
        localSession = nil
        silenceTimer?.cancel()
        silenceTimer = nil
        restartTimer?.cancel()
        restartTimer = nil
        lastPartialText = ""
        micOpen = false
        sessionStartedAt = nil
        recognitionRequest?.endAudio()
        recognitionRequest = nil
        recognitionTask?.cancel()
        recognitionTask = nil
        if let engine = audioEngine {
            engine.inputNode.removeTap(onBus: 0)
            engine.stop()
            audioEngine = nil
        }
    }
}

enum Jarvis2VoiceBridge {
    static func probeSpeechInputEngines(parakeetPath: String? = nil, whisperPath: String? = nil) -> [String: String] {
        let fm = FileManager.default
        let appleAvail = (SFSpeechRecognizer(locale: Locale(identifier: "en-US"))?.isAvailable ?? false)
            ? Jarvis2SpeechProbeState.builtInReady.rawValue
            : Jarvis2SpeechProbeState.unavailable.rawValue
        let parakeetState = Jarvis2LocalSpeechAvailability.probe(directory: parakeetPath)
        let whisperState: Jarvis2SpeechProbeState = {
            guard let path = whisperPath, !path.isEmpty, fm.fileExists(atPath: path) else {
                return .notInstalled
            }
            return .weightsPresent
        }()
        return [
            "apple-speech": appleAvail,
            "parakeet-local": parakeetState,
            "whisper-local": whisperState.rawValue,
            "openai-transcribe": "cloud_api_key_required",
        ]
    }

    static func probeVoiceOutputEngines(localNeuralPath: String? = nil) -> [String: String] {
        let fm = FileManager.default
        let voices = AVSpeechSynthesisVoice.speechVoices()
        let avState = voices.isEmpty
            ? Jarvis2SpeechProbeState.unavailable.rawValue
            : Jarvis2SpeechProbeState.builtInReady.rawValue
        let localNeuralState: Jarvis2SpeechProbeState = {
            guard let path = localNeuralPath, !path.isEmpty, fm.fileExists(atPath: path) else {
                return .notInstalled
            }
            return .weightsPresent
        }()
        return [
            "macos-avspeech": avState,
            "local-neural-tts": localNeuralState.rawValue,
            "elevenlabs-tts": "cloud_api_key_required",
            "openai-tts": "cloud_api_key_required",
        ]
    }

    static func availableMacVoices() -> [String] {
        return Array(
            Set(
                AVSpeechSynthesisVoice.speechVoices()
                    .filter { $0.language.hasPrefix("en") }
                    .map { $0.name }
            )
        ).sorted().prefix(12).map { $0 }
    }
}
