import Foundation

enum Jarvis2TakeoverReason: String, Equatable {
    case escDoubleTap = "esc_double_tap"
    case mouseMove = "mouse_move"
    case stopButton = "stop_button"
}

/// Hardware-priority user takeover detector matching Skydive's public stop controls:
/// Escape pressed twice within 1.0 s, intentional user mouse movement beyond jitter threshold,
/// or pressing the Stop button. Pure state machine; never injects input or opens TCC prompts.
final class Jarvis2TakeoverDetector {
    private let escWindowMs: Int64
    private let mouseThresholdPx: Double
    private var lastEscAtMs: Int64?
    private var anchorX: Double?
    private var anchorY: Double?

    init(escWindowMs: Int64 = 1_000, mouseThresholdPx: Double = 24.0) {
        self.escWindowMs = escWindowMs
        self.mouseThresholdPx = mouseThresholdPx
    }

    func reset() {
        lastEscAtMs = nil
        anchorX = nil
        anchorY = nil
    }

    func recordEscapePress(atMs: Int64) -> Jarvis2TakeoverReason? {
        if let prev = lastEscAtMs, atMs >= prev, (atMs - prev) <= escWindowMs {
            lastEscAtMs = nil
            return .escDoubleTap
        }
        lastEscAtMs = atMs
        return nil
    }

    func recordPointerPosition(x: Double, y: Double, generatedByAgent: Bool) -> Jarvis2TakeoverReason? {
        if generatedByAgent {
            anchorX = x
            anchorY = y
            return nil
        }
        guard let ax = anchorX, let ay = anchorY else {
            anchorX = x
            anchorY = y
            return nil
        }
        let dx = x - ax
        let dy = y - ay
        let distance = (dx * dx + dy * dy).squareRoot()
        if distance >= mouseThresholdPx {
            return .mouseMove
        }
        return nil
    }

    func recordStopButton() -> Jarvis2TakeoverReason {
        return .stopButton
    }
}
