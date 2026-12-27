import AppKit
import ApplicationServices
import CoreGraphics
import CryptoKit
import Foundation
import ImageIO
import ScreenCaptureKit
import UniformTypeIdentifiers

/// Real on-demand macOS screen perception: frontmost app, bounded AXUIElement hierarchy,
/// single-shot screenshot capture (only when requested), and lightweight screen fingerprinting
/// for mid-turn screen-change cancellation.
enum Jarvis2CaptureAndAX {
    static func screenFingerprint() -> (bundleId: String, appName: String, windowTitle: String, width: Double, height: Double, hash: String) {
        let front = NSWorkspace.shared.frontmostApplication
        let bundleId = front?.bundleIdentifier ?? "unknown"
        let appName = front?.localizedName ?? "Unknown"
        let screenFrame = NSScreen.main?.frame ?? CGRect(x: 0, y: 0, width: 1440, height: 900)
        var windowTitle = ""
        if let pid = front?.processIdentifier, AXIsProcessTrusted() {
            let appEl = AXUIElementCreateApplication(pid)
            var focusedRef: CFTypeRef?
            if AXUIElementCopyAttributeValue(appEl, kAXFocusedWindowAttribute as CFString, &focusedRef) == .success,
               let focusedWin = focusedRef {
                var titleRef: CFTypeRef?
                if AXUIElementCopyAttributeValue(focusedWin as! AXUIElement, kAXTitleAttribute as CFString, &titleRef) == .success,
                   let title = titleRef as? String {
                    windowTitle = title
                }
            }
        }
        let raw = "\(bundleId)|\(appName)|\(windowTitle)|\(Int(screenFrame.width))x\(Int(screenFrame.height))"
        let digest = SHA256.hash(data: Data(raw.utf8)).prefix(8).map { String(format: "%02x", $0) }.joined()
        return (bundleId, appName, windowTitle, Double(screenFrame.width), Double(screenFrame.height), digest)
    }

    static func captureLook(includeAx: Bool, includeScreenshot: Bool) -> Jarvis2LookPayload {
        let start = DispatchTime.now().uptimeNanoseconds
        let fp = screenFingerprint()
        var rawElements: [Jarvis2RawElement] = []
        if includeAx, AXIsProcessTrusted(), let pid = NSWorkspace.shared.frontmostApplication?.processIdentifier {
            let appEl = AXUIElementCreateApplication(pid)
            var focusedRef: CFTypeRef?
            let rootEl: AXUIElement
            if AXUIElementCopyAttributeValue(appEl, kAXFocusedWindowAttribute as CFString, &focusedRef) == .success,
               let focusedWin = focusedRef {
                rootEl = focusedWin as! AXUIElement
            } else {
                rootEl = appEl
            }
            collectAxElements(from: rootEl, depth: 0, maxDepth: 4, limit: 80, into: &rawElements)
        }

        let layout = Jarvis2LayoutSummarizer.summarize(
            appName: fp.appName,
            elements: rawElements,
            viewportWidth: fp.width,
            viewportHeight: fp.height
        )
        let axSummary = rawElements.prefix(28).map { elem in
            let lbl = elem.label.isEmpty ? "" : " \"\(elem.label.prefix(40))\""
            return "\(elem.role)\(lbl)@(\((Int(elem.frame.x))),\((Int(elem.frame.y))),\((Int(elem.frame.width)))x\((Int(elem.frame.height))))"
        }.joined(separator: "; ")

        var screenshotBase64: String? = nil
        var screenHash = fp.hash
        if includeScreenshot && CGPreflightScreenCaptureAccess() {
            if let jpegData = captureMainDisplayJpeg(maxWidth: 1280, quality: 0.65) {
                screenshotBase64 = jpegData.base64EncodedString()
                let imgDigest = SHA256.hash(data: jpegData).prefix(8).map { String(format: "%02x", $0) }.joined()
                screenHash = "\(fp.hash)-\(imgDigest)"
            }
        }

        let elapsedMs = Int((DispatchTime.now().uptimeNanoseconds - start) / 1_000_000)
        return Jarvis2LookPayload(
            bundleId: fp.bundleId,
            appName: fp.appName,
            windowTitle: fp.windowTitle,
            viewportWidth: fp.width,
            viewportHeight: fp.height,
            screenHash: screenHash,
            axSummary: axSummary,
            layoutSummary: layout.summary,
            zones: layout.zones,
            screenshotBase64: screenshotBase64,
            captureMs: elapsedMs
        )
    }

    private static func collectAxElements(
        from element: AXUIElement,
        depth: Int,
        maxDepth: Int,
        limit: Int,
        into out: inout [Jarvis2RawElement]
    ) {
        if out.count >= limit || depth > maxDepth { return }
        var roleRef: CFTypeRef?
        let role = (AXUIElementCopyAttributeValue(element, kAXRoleAttribute as CFString, &roleRef) == .success ? (roleRef as? String) : nil) ?? ""

        var titleRef: CFTypeRef?
        var descRef: CFTypeRef?
        let title = (AXUIElementCopyAttributeValue(element, kAXTitleAttribute as CFString, &titleRef) == .success ? (titleRef as? String) : nil) ?? ""
        let desc = (AXUIElementCopyAttributeValue(element, kAXDescriptionAttribute as CFString, &descRef) == .success ? (descRef as? String) : nil) ?? ""
        let label = !title.isEmpty ? title : desc

        var posRef: CFTypeRef?
        var sizeRef: CFTypeRef?
        var point = CGPoint.zero
        var size = CGSize.zero
        if AXUIElementCopyAttributeValue(element, kAXPositionAttribute as CFString, &posRef) == .success,
           let pVal = posRef {
            AXValueGetValue(pVal as! AXValue, .cgPoint, &point)
        }
        if AXUIElementCopyAttributeValue(element, kAXSizeAttribute as CFString, &sizeRef) == .success,
           let sVal = sizeRef {
            AXValueGetValue(sVal as! AXValue, .cgSize, &size)
        }

        if !role.isEmpty && size.width > 0 && size.height > 0 {
            out.append(Jarvis2RawElement(
                role: role,
                label: label,
                frame: Jarvis2Rect(x: Double(point.x), y: Double(point.y), width: Double(size.width), height: Double(size.height))
            ))
        }

        if depth < maxDepth && out.count < limit {
            var childrenRef: CFTypeRef?
            if AXUIElementCopyAttributeValue(element, kAXChildrenAttribute as CFString, &childrenRef) == .success,
               let children = childrenRef as? [AXUIElement] {
                for child in children.prefix(24) {
                    if out.count >= limit { break }
                    collectAxElements(from: child, depth: depth + 1, maxDepth: maxDepth, limit: limit, into: &out)
                }
            }
        }
    }

    private static func captureMainDisplayJpeg(maxWidth: Int, quality: Double) -> Data? {
        if #available(macOS 14.0, *) {
            if let cgImage = captureViaScreenCaptureKit(maxWidth: maxWidth) {
                return encodeJpeg(cgImage, quality: quality)
            }
        }
        return captureViaScreencaptureCli()
    }

    @available(macOS 14.0, *)
    private static func captureViaScreenCaptureKit(maxWidth: Int) -> CGImage? {
        let sem = DispatchSemaphore(value: 0)
        var captured: CGImage? = nil
        Task {
            defer { sem.signal() }
            do {
                let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
                guard let display = content.displays.first else { return }
                let filter = SCContentFilter(display: display, excludingWindows: [])
                let cfg = SCStreamConfiguration()
                let scale = min(1.0, Double(maxWidth) / max(1.0, Double(display.width)))
                cfg.width = max(1, Int(Double(display.width) * scale))
                cfg.height = max(1, Int(Double(display.height) * scale))
                cfg.showsCursor = true
                captured = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: cfg)
            } catch {
                captured = nil
            }
        }
        _ = sem.wait(timeout: .now() + .seconds(3))
        return captured
    }

    private static func captureViaScreencaptureCli() -> Data? {
        let tmp = FileManager.default.temporaryDirectory.appendingPathComponent("jarvis2-look-\(UUID().uuidString).jpg")
        defer { try? FileManager.default.removeItem(at: tmp) }
        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: "/usr/sbin/screencapture")
        proc.arguments = ["-x", "-t", "jpg", tmp.path]
        do {
            try proc.run()
            proc.waitUntilExit()
            if proc.terminationStatus == 0 {
                return try? Data(contentsOf: tmp)
            }
        } catch {
            return nil
        }
        return nil
    }

    private static func encodeJpeg(_ image: CGImage, quality: Double) -> Data? {
        let out = NSMutableData()
        guard let dest = CGImageDestinationCreateWithData(out as CFMutableData, UTType.jpeg.identifier as CFString, 1, nil) else {
            return nil
        }
        let opts: [CFString: Any] = [kCGImageDestinationLossyCompressionQuality: quality]
        CGImageDestinationAddImage(dest, image, opts as CFDictionary)
        guard CGImageDestinationFinalize(dest) else { return nil }
        return out as Data
    }
}
