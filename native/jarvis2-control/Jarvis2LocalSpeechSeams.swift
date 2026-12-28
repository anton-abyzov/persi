// The seams native/live-control/LiveLocalSpeech.swift is written against, for the Jarvis 2
// helper. That file is compiled into both helpers unchanged, so the local Parakeet engine stays
// one implementation. These declarations match native/live-control/LiveAgentSpeech.swift and
// LiveAgent.swift; the Jarvis 2 helper does not include those files.
import AVFoundation
import Foundation

/// Every call and both callbacks run on the speech queue.
protocol SpeechSegment: AnyObject {
    func append(_ buffer: AVAudioPCMBuffer)
    func endAudio()
    func cancel()
}

struct SpeechSegmentEvents {
    let result: (_ text: String, _ isFinal: Bool) -> Void
    /// True: the backend itself is down, not "no speech".
    let failed: (_ unavailable: Bool) -> Void
}

protocol SpeechBackend: AnyObject {
    var id: String { get }
    var ready: Bool { get }
    var finalLimit: Double { get }
    var finalBound: Double { get }
    var answeredAt: Double? { get }
    func prepare()
    func segment(on queue: DispatchQueue, preroll: [AVAudioPCMBuffer], events: SpeechSegmentEvents) -> SpeechSegment?
}

extension SpeechBackend {
    var finalLimit: Double { 2 }
    var finalBound: Double { finalLimit }
    var answeredAt: Double? { nil }
    func prepare() {}
}

protocol LoadedSpeechBackend: SpeechBackend {
    var onFailed: (() -> Void)? { get set }
}

enum AgentWire {
    static let maxText = 2000
}

enum AgentText {
    static func prefix(_ text: String, units: Int) -> String {
        guard text.utf16.count > units else { return text }
        var count = 0
        var result = ""
        for character in text {
            let size = String(character).utf16.count
            if count + size > units { break }
            count += size
            result.append(character)
        }
        return result
    }

    /// One line: control, format and break characters become spaces, runs of spaces collapse.
    static func line(_ raw: String?, max: Int) -> String {
        guard let raw else { return "" }
        var scalars = String.UnicodeScalarView()
        var space = true
        for scalar in raw.unicodeScalars {
            let bad: Bool
            switch scalar.properties.generalCategory {
            case .control, .format, .lineSeparator, .paragraphSeparator, .surrogate, .privateUse, .unassigned: bad = true
            default: bad = false
            }
            if bad || scalar.properties.isWhitespace {
                if !space { scalars.append(" ") }
                space = true
                continue
            }
            scalars.append(scalar)
            space = false
        }
        return prefix(String(scalars).trimmingCharacters(in: .whitespaces), units: max)
            .trimmingCharacters(in: .whitespaces)
    }
}
