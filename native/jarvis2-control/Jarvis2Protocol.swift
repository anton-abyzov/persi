import Foundation

struct Jarvis2NativeRequest: Decodable {
    let id: String
    let op: String
    let appName: String?
    let includeAx: Bool?
    let text: String?
    let voiceName: String?
}

struct Jarvis2NativeResponse: Encodable {
    let event: String
    let id: String
    let ok: Bool
    let detail: String

    init(id: String, ok: Bool, detail: String) {
        self.event = "response"
        self.id = id
        self.ok = ok
        self.detail = detail
    }
}

struct Jarvis2CapabilitiesPayload: Encodable {
    let helper: String
    let version: String
    let platform: String
    let separateFromLiveControl: Bool
    let speechInputEngines: [String: String]
    let voiceOutputEngines: [String: String]
    let takeoverTriggers: [String]
}

enum Jarvis2Json {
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

    static func decodeRequest(_ line: String) -> Jarvis2NativeRequest? {
        guard let data = line.data(using: .utf8) else { return nil }
        return try? JSONDecoder().decode(Jarvis2NativeRequest.self, from: data)
    }
}
