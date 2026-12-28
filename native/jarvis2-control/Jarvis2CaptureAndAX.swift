import AppKit
import ApplicationServices
import CoreGraphics
import CryptoKit
import Foundation
import ImageIO
import ScreenCaptureKit
import UniformTypeIdentifiers

/// Real on-demand macOS screen perception: frontmost app, bounded AXUIElement hierarchy,
/// active-window display detection, single-shot screenshot capture (only when requested),
/// AX element-under-pointer lookup, and lightweight screen fingerprinting.
enum Jarvis2CaptureAndAX {
    struct DisplayInfo {
        let displayId: CGDirectDisplayID
        let originX: Double
        let originY: Double
        let width: Double
        let height: Double
    }

    struct FingerprintInfo {
        let bundleId: String
        let appName: String
        let windowTitle: String
        let display: DisplayInfo
        let hash: String
    }

    private static func displayInfoForWindowPoint(_ windowPoint: CGPoint?) -> DisplayInfo {
        let primaryId = CGMainDisplayID()
        let primaryBounds = CGDisplayBounds(primaryId)
        var targetId = primaryId
        var targetBounds = primaryBounds

        if let pt = windowPoint {
            var displayCount: UInt32 = 0
            var matchingId: CGDirectDisplayID = primaryId
            if CGGetDisplaysWithPoint(pt, 1, &matchingId, &displayCount) == .success, displayCount > 0 {
                targetId = matchingId
                targetBounds = CGDisplayBounds(matchingId)
            }
        }
        return DisplayInfo(
            displayId: targetId,
            originX: Double(targetBounds.origin.x),
            originY: Double(targetBounds.origin.y),
            width: max(1.0, Double(targetBounds.size.width)),
            height: max(1.0, Double(targetBounds.size.height))
        )
    }

    static func screenFingerprint() -> FingerprintInfo {
        let front = NSWorkspace.shared.frontmostApplication
        let bundleId = front?.bundleIdentifier ?? "unknown"
        let appName = front?.localizedName ?? "Unknown"
        var windowTitle = ""
        var windowCenter: CGPoint? = nil
        var windowSig = ""

        if let pid = front?.processIdentifier, AXIsProcessTrusted() {
            let appEl = AXUIElementCreateApplication(pid)
            var focusedRef: CFTypeRef?
            if AXUIElementCopyAttributeValue(appEl, kAXFocusedWindowAttribute as CFString, &focusedRef) == .success,
               let focusedWin = focusedRef {
                let winEl = focusedWin as! AXUIElement
                var titleRef: CFTypeRef?
                if AXUIElementCopyAttributeValue(winEl, kAXTitleAttribute as CFString, &titleRef) == .success,
                   let title = titleRef as? String {
                    windowTitle = title
                }
                var posRef: CFTypeRef?
                var sizeRef: CFTypeRef?
                var pos = CGPoint.zero
                var size = CGSize.zero
                if AXUIElementCopyAttributeValue(winEl, kAXPositionAttribute as CFString, &posRef) == .success,
                   let pVal = posRef {
                    AXValueGetValue(pVal as! AXValue, .cgPoint, &pos)
                }
                if AXUIElementCopyAttributeValue(winEl, kAXSizeAttribute as CFString, &sizeRef) == .success,
                   let sVal = sizeRef {
                    AXValueGetValue(sVal as! AXValue, .cgSize, &size)
                }
                if size.width > 0 && size.height > 0 {
                    windowCenter = CGPoint(x: pos.x + size.width / 2.0, y: pos.y + size.height / 2.0)
                }
                var childrenRef: CFTypeRef?
                var childCount = 0
                if AXUIElementCopyAttributeValue(winEl, kAXChildrenAttribute as CFString, &childrenRef) == .success,
                   let children = childrenRef as? [AXUIElement] {
                    childCount = children.count
                }
                var sheetRef: CFTypeRef?
                let hasSheet = AXUIElementCopyAttributeValue(winEl, "AXSheets" as CFString, &sheetRef) == .success &&
                    ((sheetRef as? [AXUIElement])?.isEmpty == false)
                windowSig = "\(Int(pos.x)),\(Int(pos.y)),\(Int(size.width))x\(Int(size.height)),c=\(childCount),s=\(hasSheet ? 1 : 0)"
            }
        }

        let display = displayInfoForWindowPoint(windowCenter)
        let raw = "\(bundleId)|\(appName)|\(windowTitle)|\(display.displayId)|\(Int(display.width))x\(Int(display.height))|\(windowSig)"
        let digest = SHA256.hash(data: Data(raw.utf8)).prefix(8).map { String(format: "%02x", $0) }.joined()
        return FingerprintInfo(
            bundleId: bundleId,
            appName: appName,
            windowTitle: windowTitle,
            display: display,
            hash: digest
        )
    }

    static func elementAtPoint(x: Double, y: Double) -> (ok: Bool, detail: String, element: Jarvis2ElementInfo?) {
        guard AXIsProcessTrusted() else { return (false, "permission_required:accessibility", nil) }
        guard Jarvis2InputLimits.validPoint(x: x, y: y) else { return (false, "invalid_coordinates", nil) }
        let systemWide = AXUIElementCreateSystemWide()
        var elementRef: AXUIElement?
        let err = AXUIElementCopyElementAtPosition(systemWide, Float(x), Float(y), &elementRef)
        guard err == .success, let el = elementRef else {
            return (true, "", nil)
        }
        var roleRef: CFTypeRef?
        var titleRef: CFTypeRef?
        var descRef: CFTypeRef?
        var valRef: CFTypeRef?
        let role = ((AXUIElementCopyAttributeValue(el, kAXRoleAttribute as CFString, &roleRef) == .success ? (roleRef as? String) : nil) ?? "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let title = ((AXUIElementCopyAttributeValue(el, kAXTitleAttribute as CFString, &titleRef) == .success ? (titleRef as? String) : nil) ?? "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let desc = ((AXUIElementCopyAttributeValue(el, kAXDescriptionAttribute as CFString, &descRef) == .success ? (descRef as? String) : nil) ?? "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let val = ((AXUIElementCopyAttributeValue(el, kAXValueAttribute as CFString, &valRef) == .success ? (valRef as? String) : nil) ?? "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let bestTitle = [title, desc, val].first { !$0.isEmpty }.map { $0.count > 80 ? String($0.prefix(77)) + "..." : $0 }

        var pid: pid_t = 0
        let ownerApp: NSRunningApplication? = (AXUIElementGetPid(el, &pid) == .success && pid > 0)
            ? NSRunningApplication(processIdentifier: pid)
            : nil
        let info = Jarvis2ElementInfo(
            role: role.isEmpty ? nil : role,
            title: bestTitle,
            ownerAppName: ownerApp?.localizedName,
            ownerBundleId: ownerApp?.bundleIdentifier
        )
        // Never return a bare AX role as a clickable label; detail carries title only when present.
        let detail: String
        if let bestTitle {
            detail = role.isEmpty ? bestTitle : "\(role):\(bestTitle)"
        } else {
            detail = ""
        }
        return (true, detail, info)
    }

    static func formatAxSummary(
        elements: [Jarvis2RawElement],
        display: DisplayInfo,
        imageWidth: Double?,
        imageHeight: Double?
    ) -> String {
        guard !elements.isEmpty else { return "" }
        let useScreenshotPixels = (imageWidth ?? 0) > 0 && (imageHeight ?? 0) > 0
        let sx = useScreenshotPixels ? (imageWidth! / max(1.0, display.width)) : 1.0
        let sy = useScreenshotPixels ? (imageHeight! / max(1.0, display.height)) : 1.0
        let header = useScreenshotPixels
            ? "[coords: screenshot pixels \(Int(imageWidth!))x\(Int(imageHeight!))] "
            : "[coords: display-local points \(Int(display.width))x\(Int(display.height))] "
        let items = elements.prefix(28).map { elem in
            let lbl = elem.label.isEmpty ? "" : " \"\(elem.label.prefix(40))\""
            let x = Int(((elem.frame.x - display.originX) * sx).rounded())
            let y = Int(((elem.frame.y - display.originY) * sy).rounded())
            let w = Int((elem.frame.width * sx).rounded())
            let h = Int((elem.frame.height * sy).rounded())
            return "\(elem.role)\(lbl)@(\(x),\(y),\(w)x\(h))"
        }.joined(separator: "; ")
        return header + items
    }

    static func captureLook(includeAx: Bool, includeScreenshot: Bool) -> Jarvis2LookPayload {
        let start = DispatchTime.now().uptimeNanoseconds
        let fp = screenFingerprint()

        var screenshotBase64: String? = nil
        var imageWidth: Double? = nil
        var imageHeight: Double? = nil
        var screenHash = fp.hash
        if includeScreenshot && CGPreflightScreenCaptureAccess() {
            if let captured = captureDisplayJpeg(displayId: fp.display.displayId, maxWidth: 1280, quality: 0.65) {
                screenshotBase64 = captured.data.base64EncodedString()
                imageWidth = Double(captured.width)
                imageHeight = Double(captured.height)
                let imgDigest = SHA256.hash(data: captured.data).prefix(8).map { String(format: "%02x", $0) }.joined()
                screenHash = "\(fp.hash)-\(imgDigest)"
            }
        }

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
            viewportWidth: fp.display.width,
            viewportHeight: fp.display.height
        )
        let axSummary = formatAxSummary(
            elements: rawElements,
            display: fp.display,
            imageWidth: imageWidth,
            imageHeight: imageHeight
        )

        let elapsedMs = Int((DispatchTime.now().uptimeNanoseconds - start) / 1_000_000)
        return Jarvis2LookPayload(
            bundleId: fp.bundleId,
            appName: fp.appName,
            windowTitle: fp.windowTitle,
            viewportWidth: fp.display.width,
            viewportHeight: fp.display.height,
            displayOriginX: fp.display.originX,
            displayOriginY: fp.display.originY,
            imageWidth: imageWidth,
            imageHeight: imageHeight,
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

    private static func captureDisplayJpeg(
        displayId: CGDirectDisplayID,
        maxWidth: Int,
        quality: Double
    ) -> (data: Data, width: Int, height: Int)? {
        if #available(macOS 14.0, *) {
            if let cgImage = captureViaScreenCaptureKit(displayId: displayId, maxWidth: maxWidth),
               let encoded = encodeJpeg(cgImage, quality: quality) {
                return (encoded, cgImage.width, cgImage.height)
            }
        }
        return captureViaScreencaptureCli()
    }

    @available(macOS 14.0, *)
    private static func captureViaScreenCaptureKit(displayId: CGDirectDisplayID, maxWidth: Int) -> CGImage? {
        let sem = DispatchSemaphore(value: 0)
        var captured: CGImage? = nil
        Task {
            defer { sem.signal() }
            do {
                let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
                let display = content.displays.first(where: { $0.displayID == displayId }) ?? content.displays.first
                guard let display else { return }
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

    private static func captureViaScreencaptureCli() -> (data: Data, width: Int, height: Int)? {
        let tmp = FileManager.default.temporaryDirectory.appendingPathComponent("jarvis2-look-\(UUID().uuidString).jpg")
        defer { try? FileManager.default.removeItem(at: tmp) }
        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: "/usr/sbin/screencapture")
        proc.arguments = ["-x", "-t", "jpg", tmp.path]
        do {
            try proc.run()
            proc.waitUntilExit()
            if proc.terminationStatus == 0, let data = try? Data(contentsOf: tmp) {
                if let src = CGImageSourceCreateWithData(data as CFData, nil),
                   let img = CGImageSourceCreateImageAtIndex(src, 0, nil) {
                    return (data, img.width, img.height)
                }
                return (data, 0, 0)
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
