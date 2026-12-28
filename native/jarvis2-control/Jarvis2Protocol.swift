import Foundation

struct Jarvis2NativeRequest: Decodable {
    let id: String
    let op: String
    let appName: String?
    let includeAx: Bool?
    let includeScreenshot: Bool?
    let includeSpeech: Bool?
    let text: String?
    let voiceName: String?
    let x: Double?
    let y: Double?
    let deltaX: Double?
    let deltaY: Double?
    let hotkey: String?
    let statusText: String?
    let approvalId: String?
    let summary: String?
    let reason: String?
    /// start_listening: "apple-speech" (default) or "parakeet-local".
    let engine: String?
    /// start_listening with "parakeet-local": the model folder the server downloaded to.
    let modelDirectory: String?
    /// drag: where the button is released.
    let toX: Double?
    let toY: Double?
    /// draw: one polyline of 2 to `Jarvis2Gestures.maxPoints` points.
    let points: [Jarvis2GesturePoint]?
    /// open_url: an http, https or mailto address.
    let url: String?
    /// open_url: true only after a physical-click approval of this address; lets a private,
    /// shared (CGNAT) or unique-local address open. Loopback and link-local never open.
    let approvedLocal: Bool?
    /// open_path: an absolute path inside the user's home.
    let path: String?
}

struct Jarvis2GesturePoint: Decodable, Equatable {
    let x: Double
    let y: Double
}

struct Jarvis2PermissionSnapshot: Encodable {
    let accessibility: String
    let screenRecording: String
    let microphone: String
    let speechRecognition: String
}

struct Jarvis2LookPayload: Encodable {
    let bundleId: String
    let appName: String
    let windowTitle: String
    let viewportWidth: Double
    let viewportHeight: Double
    let displayOriginX: Double?
    let displayOriginY: Double?
    let imageWidth: Double?
    let imageHeight: Double?
    let screenHash: String
    let axSummary: String
    let layoutSummary: String
    let zones: [Jarvis2ClassifiedZone]
    let screenshotBase64: String?
    let captureMs: Int
}

struct Jarvis2ElementInfo: Encodable {
    let role: String?
    let title: String?
    let ownerAppName: String?
    let ownerBundleId: String?
}

struct Jarvis2NativeResponse: Encodable {
    let event: String
    let id: String
    let ok: Bool
    let detail: String
    let look: Jarvis2LookPayload?
    let permissions: Jarvis2PermissionSnapshot?
    let element: Jarvis2ElementInfo?

    init(
        id: String,
        ok: Bool,
        detail: String,
        look: Jarvis2LookPayload? = nil,
        permissions: Jarvis2PermissionSnapshot? = nil,
        element: Jarvis2ElementInfo? = nil
    ) {
        self.event = "response"
        self.id = id
        self.ok = ok
        self.detail = detail
        self.look = look
        self.permissions = permissions
        self.element = element
    }
}

struct Jarvis2TranscriptEvent: Encodable {
    let event: String
    let isFinal: Bool
    let text: String

    init(isFinal: Bool, text: String) {
        self.event = "transcript"
        self.isFinal = isFinal
        self.text = text
    }
}

struct Jarvis2TakeoverEvent: Encodable {
    let event: String
    let reason: String

    init(reason: Jarvis2TakeoverReason) {
        self.event = "takeover"
        self.reason = reason.rawValue
    }
}

struct Jarvis2SpeechDoneEvent: Encodable {
    let event: String
    let interrupted: Bool

    init(interrupted: Bool) {
        self.event = "speech_done"
        self.interrupted = interrupted
    }
}

struct Jarvis2ApprovalResponseEvent: Encodable {
    let event: String
    let approvalId: String
    let approved: Bool

    init(approvalId: String, approved: Bool) {
        self.event = "approval_response"
        self.approvalId = approvalId
        self.approved = approved
    }
}

struct Jarvis2MicStateEvent: Encodable {
    let event: String
    let listening: Bool
    let reason: String?

    init(listening: Bool, reason: String? = nil) {
        self.event = "mic_state"
        self.listening = listening
        self.reason = reason
    }
}

struct Jarvis2CapabilitiesPayload: Encodable {
    let helper: String
    let version: String
    let platform: String
    let separateFromLiveControl: Bool
    let speechInputEngines: [String: String]
    let voiceOutputEngines: [String: String]
    let availableVoices: [String]
    let takeoverTriggers: [String]
}

enum Jarvis2Json {
    private static let stdoutLock = NSLock()

    static func encodeLine<T: Encodable>(_ value: T) -> String {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys]
        guard let data = try? encoder.encode(value),
              let text = String(data: data, encoding: .utf8)
        else {
            return "{\"event\":\"response\",\"id\":\"encode-error\",\"ok\":false,\"detail\":\"json_encode_failed\"}"
        }
        return text
    }

    static func emit<T: Encodable>(_ value: T) {
        let line = encodeLine(value)
        stdoutLock.lock()
        print(line)
        fflush(stdout)
        stdoutLock.unlock()
    }

    static func decodeRequest(_ line: String) -> Jarvis2NativeRequest? {
        guard let data = line.data(using: .utf8) else { return nil }
        return try? JSONDecoder().decode(Jarvis2NativeRequest.self, from: data)
    }
}
