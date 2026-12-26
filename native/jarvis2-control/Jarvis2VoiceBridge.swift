import Foundation

enum Jarvis2SpeechProbeState: String {
    case builtInReady = "built_in_ready"
    case weightsPresent = "weights_present"
    case notInstalled = "not_installed"
    case unverifiedUnknown = "unverified_unknown"
}

/// Offline-safe engine probe for Jarvis 2 replaceable speech input and output voice slots.
/// Checks only local file presence; never downloads model weights or triggers microphone TCC prompts.
enum Jarvis2VoiceBridge {
    static func probeSpeechInputEngines(parakeetPath: String? = nil, whisperPath: String? = nil) -> [String: String] {
        let fm = FileManager.default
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
            "apple-speech": Jarvis2SpeechProbeState.builtInReady.rawValue,
            "parakeet-local": parakeetState.rawValue,
            "whisper-local": whisperState.rawValue,
            "openai-transcribe": "cloud_api_key_required",
        ]
    }

    static func probeVoiceOutputEngines(localNeuralPath: String? = nil) -> [String: String] {
        let fm = FileManager.default
        let localNeuralState: Jarvis2SpeechProbeState = {
            guard let path = localNeuralPath, !path.isEmpty, fm.fileExists(atPath: path) else {
                return .notInstalled
            }
            return .weightsPresent
        }()
        return [
            "macos-avspeech": Jarvis2SpeechProbeState.builtInReady.rawValue,
            "local-neural-tts": localNeuralState.rawValue,
            "elevenlabs-tts": "cloud_api_key_required",
            "openai-tts": "cloud_api_key_required",
        ]
    }
}
