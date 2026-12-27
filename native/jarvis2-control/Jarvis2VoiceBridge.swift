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

/// Real macOS speech-in (SFSpeechRecognizer + AVAudioEngine) and speech-out (AVSpeechSynthesizer),
/// plus honest capability probing (never triggers TCC prompts automatically and never downloads weights).
final class Jarvis2VoiceRuntime: NSObject, AVSpeechSynthesizerDelegate, @unchecked Sendable {
    private let synthesizer = AVSpeechSynthesizer()
    private var audioEngine: AVAudioEngine?
    private var recognitionRequest: SFSpeechAudioBufferRecognitionRequest?
    private var recognitionTask: SFSpeechRecognitionTask?
    private var speakingInterrupted = false
    private var isSpeaking = false

    override init() {
        super.init()
        synthesizer.delegate = self
    }

    func speak(text: String, voiceName: String?) -> (ok: Bool, detail: String) {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return (true, "empty_noop") }
        // Echo-safe half-duplex: pause mic capture while speaking.
        stopListening()
        if synthesizer.isSpeaking {
            speakingInterrupted = true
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
        speakingInterrupted = false
        isSpeaking = true
        synthesizer.speak(utterance)
        return (true, "speaking:\(utterance.voice?.name ?? "default")")
    }

    func stopSpeaking() {
        if synthesizer.isSpeaking {
            speakingInterrupted = true
            synthesizer.stopSpeaking(at: .immediate)
        }
        isSpeaking = false
    }

    func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didFinish utterance: AVSpeechUtterance) {
        isSpeaking = false
        Jarvis2Json.emit(Jarvis2SpeechDoneEvent(interrupted: false))
    }

    func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didCancel utterance: AVSpeechUtterance) {
        isSpeaking = false
        Jarvis2Json.emit(Jarvis2SpeechDoneEvent(interrupted: true))
    }

    func startListening() -> (ok: Bool, detail: String) {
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

        stopListening()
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
        self.recognitionTask = recognizer.recognitionTask(with: request) { result, error in
            if let result {
                Jarvis2Json.emit(
                    Jarvis2TranscriptEvent(
                        isFinal: result.isFinal,
                        text: result.bestTranscription.formattedString
                    )
                )
            }
            if error != nil || (result?.isFinal ?? false) {
                self.stopListening()
            }
        }
        return (true, "listening:apple-speech")
    }

    func stopListening() {
        recognitionTask?.cancel()
        recognitionTask = nil
        recognitionRequest?.endAudio()
        recognitionRequest = nil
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
        let parakeetState: Jarvis2SpeechProbeState = {
            guard let path = parakeetPath, !path.isEmpty, fm.fileExists(atPath: path) else {
                return .notInstalled
            }
            return .weightsPresent
        }()
        let whisperState: Jarvis2SpeechProbeState = {
            guard let path = whisperPath, !path.isEmpty, fm.fileExists(atPath: path) else {
                return .notInstalled
            }
            return .weightsPresent
        }()
        return [
            "apple-speech": appleAvail,
            "parakeet-local": parakeetState.rawValue,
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
