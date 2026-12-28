import AppKit
import CoreGraphics
import Foundation

enum Jarvis2TakeoverReason: String, Equatable {
    case escDoubleTap = "esc_double_tap"
    case mouseMove = "mouse_move"
    case stopButton = "stop_button"
}

/// Hardware-priority user takeover detector matching Skydive's public stop controls:
/// Escape pressed twice within 1.0 s, intentional user mouse movement beyond jitter threshold
/// (in top-left CoreGraphics display coordinates), or pressing the Stop button.
final class Jarvis2TakeoverDetector {
    private let escWindowMs: Int64
    private let mouseThresholdPx: Double
    private var lastEscAtMs: Int64?
    private var anchorX: Double?
    private var anchorY: Double?
    private var mouseTakeoverPaused = false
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
        mouseTakeoverPaused = false
        lock.unlock()
    }

    func setMouseTakeoverPaused(_ paused: Bool) {
        lock.lock()
        mouseTakeoverPaused = paused
        if !paused {
            anchorX = nil
            anchorY = nil
        }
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
        if mouseTakeoverPaused {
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

/// Live macOS takeover monitor (global Esc-Esc and top-left CG mouse move, ignoring Jarvis's
/// tagged synthetic CGEvents) plus a non-activating floating HUD panel that also renders
/// physical-click approval prompts without activating Persi or changing the frontmost app.
final class Jarvis2LiveTakeoverAndHud: NSObject {
    let detector = Jarvis2TakeoverDetector()
    private var keyMonitor: Any?
    private var mouseMonitor: Any?
    private var panel: NSPanel?
    private var statusLabel: NSTextField?
    private var stopButton: NSButton?
    private var approvalContainer: NSView?
    private var approvalScrollView: NSScrollView?
    private var approvalTextView: NSTextView?
    private var approvalOverflowLabel: NSTextField?
    private var approvalScrollObserver: NSObjectProtocol?
    private var approvalReasonLabel: NSTextField?
    private var pendingApprovalId: String?
    private var lastHudStatus: String = "Persi Jarvis Active"
    private var onTakeover: ((Jarvis2TakeoverReason) -> Void)?
    private var onStopButton: (() -> Void)?
    private var onApprovalDecision: ((String, Bool) -> Void)?

    func startMonitoring(onTakeover: @escaping (Jarvis2TakeoverReason) -> Void) {
        self.onTakeover = onTakeover
        detector.reset()
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            self.stopMonitoringSync()
            self.keyMonitor = NSEvent.addGlobalMonitorForEvents(matching: .keyDown) { [weak self] event in
                guard let self, event.keyCode == 53 else { return }
                if event.cgEvent?.getIntegerValueField(.eventSourceUserData) == Jarvis2InputAndApps.agentEventUserDataTag {
                    return
                }
                let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
                if let reason = self.detector.recordEscapePress(atMs: nowMs) {
                    self.onTakeover?(reason)
                }
            }
            self.mouseMonitor = NSEvent.addGlobalMonitorForEvents(matching: [.mouseMoved, .leftMouseDragged]) { [weak self] event in
                guard let self else { return }
                if event.cgEvent?.getIntegerValueField(.eventSourceUserData) == Jarvis2InputAndApps.agentEventUserDataTag {
                    return
                }
                // Use top-left CoreGraphics coordinate space so click anchors and pointer reads match.
                let cgLoc = event.cgEvent?.location ?? CGEvent(source: nil)?.location ?? CGPoint.zero
                if let reason = self.detector.recordPointerPosition(x: Double(cgLoc.x), y: Double(cgLoc.y), generatedByAgent: false) {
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

    private func ensurePanel(status: String) {
        if self.panel != nil { return }
        let width: CGFloat = 380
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
        p.backgroundColor = NSColor(calibratedWhite: 0.1, alpha: 0.94)
        p.hasShadow = true
        p.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
        p.contentView?.wantsLayer = true
        p.contentView?.layer?.cornerRadius = 12

        let label = NSTextField(labelWithString: status)
        label.frame = CGRect(x: 14, y: 12, width: 280, height: 20)
        label.textColor = .white
        label.font = NSFont.systemFont(ofSize: 13, weight: .medium)
        label.lineBreakMode = .byTruncatingTail

        let stopBtn = NSButton(title: "Stop", target: self, action: #selector(self.stopClicked))
        stopBtn.frame = CGRect(x: 304, y: 8, width: 64, height: 28)
        stopBtn.bezelStyle = .rounded
        stopBtn.contentTintColor = .systemRed

        let approvalView = NSView(frame: CGRect(x: 14, y: 12, width: 452, height: 192))
        approvalView.isHidden = true

        let (scrollView, textView) = Self.makeApprovalScrollView(
            frame: CGRect(x: 0, y: 86, width: 452, height: 106)
        )

        let overflowLbl = NSTextField(labelWithString: "")
        overflowLbl.frame = CGRect(x: 0, y: 66, width: 452, height: 16)
        overflowLbl.textColor = .systemOrange
        overflowLbl.font = NSFont.systemFont(ofSize: 11, weight: .semibold)
        overflowLbl.isHidden = true

        let reasonLbl = NSTextField(wrappingLabelWithString: "")
        reasonLbl.frame = CGRect(x: 0, y: 36, width: 452, height: 28)
        reasonLbl.textColor = NSColor(calibratedWhite: 0.85, alpha: 1.0)
        reasonLbl.font = NSFont.systemFont(ofSize: 11, weight: .regular)
        reasonLbl.lineBreakMode = .byWordWrapping
        reasonLbl.maximumNumberOfLines = 2

        let approveBtn = NSButton(title: "Approve (Click)", target: self, action: #selector(self.approveClicked))
        approveBtn.frame = CGRect(x: 0, y: 2, width: 140, height: 28)
        approveBtn.bezelStyle = .rounded
        approveBtn.contentTintColor = .systemGreen

        let cancelBtn = NSButton(title: "Cancel", target: self, action: #selector(self.cancelApprovalClicked))
        cancelBtn.frame = CGRect(x: 150, y: 2, width: 84, height: 28)
        cancelBtn.bezelStyle = .rounded

        approvalView.addSubview(scrollView)
        approvalView.addSubview(overflowLbl)
        approvalView.addSubview(reasonLbl)
        approvalView.addSubview(approveBtn)
        approvalView.addSubview(cancelBtn)

        p.contentView?.addSubview(label)
        p.contentView?.addSubview(stopBtn)
        p.contentView?.addSubview(approvalView)

        self.panel = p
        self.statusLabel = label
        self.stopButton = stopBtn
        self.approvalContainer = approvalView
        self.approvalScrollView = scrollView
        self.approvalTextView = textView
        self.approvalOverflowLabel = overflowLbl
        self.approvalReasonLabel = reasonLbl
        if let existing = self.approvalScrollObserver {
            NotificationCenter.default.removeObserver(existing)
        }
        self.approvalScrollObserver = NotificationCenter.default.addObserver(
            forName: NSView.boundsDidChangeNotification,
            object: scrollView.contentView,
            queue: .main
        ) { [weak self] _ in
            guard let self, let tv = self.approvalTextView else { return }
            Self.updateOverflowNotice(
                textView: tv,
                scrollView: self.approvalScrollView,
                overflowLabel: self.approvalOverflowLabel
            )
        }
    }

    /// Creates a wrapping, vertically scrollable read-only text view so long commands,
    /// shell payloads, or button titles are always shown verbatim without truncation.
    static func makeApprovalScrollView(frame: CGRect) -> (NSScrollView, NSTextView) {
        let scrollView = NSScrollView(frame: frame)
        scrollView.hasVerticalScroller = true
        scrollView.hasHorizontalScroller = false
        scrollView.scrollerStyle = .legacy
        scrollView.autohidesScrollers = false
        scrollView.borderType = .noBorder
        scrollView.drawsBackground = true
        scrollView.backgroundColor = NSColor(calibratedWhite: 0.16, alpha: 1.0)
        scrollView.wantsLayer = true
        scrollView.layer?.cornerRadius = 6

        let contentSize = scrollView.contentSize
        let textView = NSTextView(frame: CGRect(origin: .zero, size: contentSize))
        textView.minSize = NSSize(width: 0, height: contentSize.height)
        textView.maxSize = NSSize(width: CGFloat.greatestFiniteMagnitude, height: CGFloat.greatestFiniteMagnitude)
        textView.isVerticallyResizable = true
        textView.isHorizontallyResizable = false
        textView.autoresizingMask = [.width]
        textView.isEditable = false
        textView.isSelectable = true
        textView.drawsBackground = true
        textView.backgroundColor = NSColor(calibratedWhite: 0.16, alpha: 1.0)
        textView.textColor = .systemYellow
        textView.font = NSFont.monospacedSystemFont(ofSize: 12, weight: .medium)
        textView.textContainerInset = NSSize(width: 6, height: 6)
        textView.textContainer?.containerSize = NSSize(
            width: max(contentSize.width - 12, 120),
            height: CGFloat.greatestFiniteMagnitude
        )
        textView.textContainer?.widthTracksTextView = true
        textView.textContainer?.lineBreakMode = .byCharWrapping
        scrollView.contentView.postsBoundsChangedNotifications = true
        scrollView.documentView = textView
        return (scrollView, textView)
    }

    @discardableResult
    static func setApprovalText(
        _ text: String,
        on textView: NSTextView,
        in scrollView: NSScrollView? = nil,
        overflowLabel: NSTextField? = nil
    ) -> Int {
        textView.string = text
        var hiddenLines = 0
        if let tc = textView.textContainer, let lm = textView.layoutManager {
            lm.ensureLayout(for: tc)
            let used = lm.usedRect(for: tc)
            let targetHeight = max(textView.minSize.height, ceil(used.height + textView.textContainerInset.height * 2))
            if textView.frame.size.height != targetHeight {
                textView.setFrameSize(NSSize(width: textView.frame.size.width, height: targetHeight))
            }
            let viewportHeight = scrollView?.contentSize.height ?? textView.minSize.height
            let overflowHeight = targetHeight - viewportHeight
            if overflowHeight > 2.0 {
                let lineHeight = max(14.0, (textView.font?.boundingRectForFont.height ?? 15.0))
                hiddenLines = max(1, Int(ceil(overflowHeight / lineHeight)))
            }
        }
        textView.scrollToBeginningOfDocument(nil)
        updateOverflowNotice(textView: textView, scrollView: scrollView, overflowLabel: overflowLabel)
        return hiddenLines
    }

    @discardableResult
    static func updateOverflowNotice(
        textView: NSTextView,
        scrollView: NSScrollView?,
        overflowLabel: NSTextField?
    ) -> Int {
        guard let label = overflowLabel else { return 0 }
        let docHeight = textView.frame.size.height
        let visibleRect = scrollView?.documentVisibleRect ?? CGRect(origin: .zero, size: textView.minSize)
        let remainingHeight = docHeight - visibleRect.maxY
        if remainingHeight > 2.0 {
            let lineHeight = max(14.0, (textView.font?.boundingRectForFont.height ?? 15.0))
            let hiddenLines = max(1, Int(ceil(remainingHeight / lineHeight)))
            label.stringValue = "More text below (~\(hiddenLines) more line\(hiddenLines == 1 ? "" : "s")); scroll above to read full command"
            label.isHidden = false
            return hiddenLines
        } else {
            label.stringValue = ""
            label.isHidden = true
            return 0
        }
    }

    private func layoutPanel(expanded: Bool) {
        guard let p = self.panel else { return }
        let width: CGFloat = expanded ? 480 : 380
        let height: CGFloat = expanded ? 250 : 44
        let screen = NSScreen.main?.visibleFrame ?? CGRect(x: 0, y: 0, width: 1440, height: 900)
        let rect = CGRect(
            x: screen.midX - width / 2,
            y: screen.maxY - height - 12,
            width: width,
            height: height
        )
        p.setFrame(rect, display: true)
        self.statusLabel?.frame = CGRect(x: 14, y: height - 32, width: width - 100, height: 20)
        self.stopButton?.frame = CGRect(x: width - 76, y: height - 36, width: 64, height: 28)
        self.approvalContainer?.isHidden = !expanded
    }

    func showHud(status: String, onStop: @escaping () -> Void) {
        self.onStopButton = onStop
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            self.lastHudStatus = status
            self.ensurePanel(status: status)
            if self.pendingApprovalId == nil {
                self.statusLabel?.stringValue = status
            }
            self.layoutPanel(expanded: self.pendingApprovalId != nil)
            self.panel?.orderFrontRegardless()
        }
    }

    func showApproval(
        approvalId: String,
        summary: String,
        reason: String,
        onDecision: @escaping (String, Bool) -> Void
    ) {
        self.onApprovalDecision = onDecision
        self.detector.setMouseTakeoverPaused(true)
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            self.pendingApprovalId = approvalId
            self.ensurePanel(status: "Persi Jarvis — Physical Click Required")
            self.statusLabel?.stringValue = "Persi Jarvis — Physical Click Required"
            if let tv = self.approvalTextView {
                Self.setApprovalText("Approve: \(summary)", on: tv, in: self.approvalScrollView, overflowLabel: self.approvalOverflowLabel)
            }
            self.approvalReasonLabel?.stringValue = reason
            self.layoutPanel(expanded: true)
            self.panel?.orderFrontRegardless()
        }
    }

    func hideApproval() {
        self.detector.setMouseTakeoverPaused(false)
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            self.pendingApprovalId = nil
            self.statusLabel?.stringValue = self.lastHudStatus
            self.layoutPanel(expanded: false)
        }
    }

    deinit {
        if let observer = approvalScrollObserver {
            NotificationCenter.default.removeObserver(observer)
        }
    }

    func hideHud() {
        self.detector.setMouseTakeoverPaused(false)
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            self.pendingApprovalId = nil
            self.panel?.orderOut(nil)
        }
    }

    @objc private func stopClicked() {
        let reason = detector.recordStopButton()
        if let stopFn = onStopButton {
            stopFn()
        } else {
            onTakeover?(reason)
        }
    }

    @objc private func approveClicked() {
        guard let id = pendingApprovalId else { return }
        // Only a real left click approves: from the HID system state or from no process, never
        // from this helper or tagged as the agent's. A key press or an accessibility press is ignored.
        let cg = NSApp.currentEvent?.cgEvent
        guard Jarvis2PhysicalClick.isPhysicalApproval(
            eventType: cg?.type,
            userData: cg?.getIntegerValueField(.eventSourceUserData) ?? 0,
            sourceStateID: cg?.getIntegerValueField(.eventSourceStateID) ?? -1,
            sourcePID: cg?.getIntegerValueField(.eventSourceUnixProcessID) ?? -1,
            ownPID: Int64(getpid()),
            agentTag: Jarvis2InputAndApps.agentEventUserDataTag
        ) else { return }
        pendingApprovalId = nil
        detector.setMouseTakeoverPaused(false)
        statusLabel?.stringValue = lastHudStatus
        layoutPanel(expanded: false)
        onApprovalDecision?(id, true)
    }

    @objc private func cancelApprovalClicked() {
        guard let id = pendingApprovalId else { return }
        pendingApprovalId = nil
        detector.setMouseTakeoverPaused(false)
        statusLabel?.stringValue = lastHudStatus
        layoutPanel(expanded: false)
        onApprovalDecision?(id, false)
    }
}
