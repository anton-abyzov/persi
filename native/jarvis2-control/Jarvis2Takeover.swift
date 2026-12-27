import AppKit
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
    private let lock = NSLock()

    init(escWindowMs: Int64 = 1_000, mouseThresholdPx: Double = 24.0) {
        self.escWindowMs = escWindowMs
        self.mouseThresholdPx = mouseThresholdPx
    }

    func reset() {
        lock.lock()
        lastEscAtMs = nil
        anchorX = nil
        anchorY = nil
        lock.unlock()
    }

    func recordEscapePress(atMs: Int64) -> Jarvis2TakeoverReason? {
        lock.lock()
        defer { lock.unlock() }
        if let prev = lastEscAtMs, atMs >= prev, (atMs - prev) <= escWindowMs {
            lastEscAtMs = nil
            return .escDoubleTap
        }
        lastEscAtMs = atMs
        return nil
    }

    func recordPointerPosition(x: Double, y: Double, generatedByAgent: Bool) -> Jarvis2TakeoverReason? {
        lock.lock()
        defer { lock.unlock() }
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

/// Live macOS takeover monitor (global Esc-Esc and mouse move) plus a lightweight non-activating
/// floating Stop HUD so a live Jarvis 2 session is always visible and stoppable in 1 click.
final class Jarvis2LiveTakeoverAndHud: NSObject {
    let detector = Jarvis2TakeoverDetector()
    private var keyMonitor: Any?
    private var mouseMonitor: Any?
    private var panel: NSPanel?
    private var statusLabel: NSTextField?
    private var onTakeover: ((Jarvis2TakeoverReason) -> Void)?

    func startMonitoring(onTakeover: @escaping (Jarvis2TakeoverReason) -> Void) {
        self.onTakeover = onTakeover
        detector.reset()
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            self.stopMonitoringSync()
            self.keyMonitor = NSEvent.addGlobalMonitorForEvents(matching: .keyDown) { [weak self] event in
                guard let self, event.keyCode == 53 else { return }
                let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
                if let reason = self.detector.recordEscapePress(atMs: nowMs) {
                    self.onTakeover?(reason)
                }
            }
            self.mouseMonitor = NSEvent.addGlobalMonitorForEvents(matching: [.mouseMoved, .leftMouseDragged]) { [weak self] _ in
                guard let self else { return }
                let loc = NSEvent.mouseLocation
                if let reason = self.detector.recordPointerPosition(x: Double(loc.x), y: Double(loc.y), generatedByAgent: false) {
                    self.onTakeover?(reason)
                }
            }
        }
    }

    func stopMonitoring() {
        DispatchQueue.main.async { [weak self] in
            self?.stopMonitoringSync()
        }
    }

    private func stopMonitoringSync() {
        if let km = keyMonitor { NSEvent.removeMonitor(km); keyMonitor = nil }
        if let mm = mouseMonitor { NSEvent.removeMonitor(mm); mouseMonitor = nil }
    }

    func showHud(status: String, onStop: @escaping () -> Void) {
        self.onTakeover = { _ in onStop() }
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            if self.panel == nil {
                let width: CGFloat = 340
                let height: CGFloat = 44
                let screen = NSScreen.main?.visibleFrame ?? CGRect(x: 0, y: 0, width: 1440, height: 900)
                let rect = CGRect(
                    x: screen.midX - width / 2,
                    y: screen.maxY - height - 12,
                    width: width,
                    height: height
                )
                let p = NSPanel(
                    contentRect: rect,
                    styleMask: [.nonactivatingPanel, .borderless],
                    backing: .buffered,
                    defer: false
                )
                p.level = .floating
                p.isOpaque = false
                p.backgroundColor = NSColor(calibratedWhite: 0.1, alpha: 0.92)
                p.hasShadow = true
                p.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
                p.contentView?.wantsLayer = true
                p.contentView?.layer?.cornerRadius = 12

                let label = NSTextField(labelWithString: status)
                label.frame = CGRect(x: 14, y: 12, width: 235, height: 20)
                label.textColor = .white
                label.font = NSFont.systemFont(ofSize: 13, weight: .medium)
                label.lineBreakMode = .byTruncatingTail

                let stopBtn = NSButton(title: "Stop", target: self, action: #selector(self.stopClicked))
                stopBtn.frame = CGRect(x: 262, y: 8, width: 64, height: 28)
                stopBtn.bezelStyle = .rounded
                stopBtn.contentTintColor = .systemRed

                p.contentView?.addSubview(label)
                p.contentView?.addSubview(stopBtn)
                self.panel = p
                self.statusLabel = label
            }
            self.statusLabel?.stringValue = status
            self.panel?.orderFrontRegardless()
        }
    }

    func hideHud() {
        DispatchQueue.main.async { [weak self] in
            self?.panel?.orderOut(nil)
        }
    }

    @objc private func stopClicked() {
        let reason = detector.recordStopButton()
        onTakeover?(reason)
    }
}
