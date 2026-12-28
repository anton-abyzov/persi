import AppKit
import ApplicationServices
import CoreGraphics
import Foundation

/// Real macOS application launching/focusing and CGEvent input injection.
/// Tags every synthetic CGEvent with `agentEventUserDataTag` and records top-left CG coordinates
/// on the takeover detector so agent motion never triggers false user mouse-move takeover.
enum Jarvis2InputAndApps {
    static let agentEventUserDataTag: Int64 = 0x4A32_5632

    static func isSafeAppName(_ name: String) -> Bool {
        let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, trimmed.count <= 80 else { return false }
        if trimmed.contains("/") || trimmed.contains("\\") || trimmed.contains("..") || trimmed.contains("~") || trimmed.contains("\0") {
            return false
        }
        return true
    }

    static func openOrFocusApp(named rawName: String) -> (ok: Bool, detail: String) {
        guard isSafeAppName(rawName) else {
            return (false, "invalid_app_name")
        }
        let resolved = Jarvis2AppResolver.resolve(rawName)
        let targetName = resolved.canonicalName
        guard isSafeAppName(targetName) else {
            return (false, "invalid_app_name")
        }
        let ws = NSWorkspace.shared

        if let running = ws.runningApplications.first(where: { app in
            if let hint = resolved.bundleIdHint, app.bundleIdentifier == hint { return true }
            return app.localizedName?.caseInsensitiveCompare(targetName) == .orderedSame
        }) {
            let activated = running.activate()
            return (activated, activated ? "focused:\(targetName)" : "focus_failed:\(targetName)")
        }

        let candidates = [
            "/Applications/\(targetName).app",
            "/System/Applications/\(targetName).app",
            "/System/Applications/Utilities/\(targetName).app",
            NSHomeDirectory() + "/Applications/\(targetName).app",
            targetName.caseInsensitiveCompare("Finder") == .orderedSame ? "/System/Library/CoreServices/Finder.app" : "",
        ].filter { !$0.isEmpty }

        // The real path, links resolved, must stay inside an allowed folder.
        if let path = candidates.lazy.compactMap({ Jarvis2AppLocation.allowedRealPath($0) }).first {
            let url = URL(fileURLWithPath: path)
            let cfg = NSWorkspace.OpenConfiguration()
            cfg.activates = true
            let sem = DispatchSemaphore(value: 0)
            var launchOk = false
            var launchErr = ""
            ws.openApplication(at: url, configuration: cfg) { app, err in
                launchOk = (err == nil && app != nil)
                launchErr = err?.localizedDescription ?? ""
                sem.signal()
            }
            _ = sem.wait(timeout: .now() + .seconds(5))
            return launchOk ? (true, "opened:\(targetName)") : (false, "open_failed:\(launchErr)")
        }

        if let hint = resolved.bundleIdHint,
           let found = ws.urlForApplication(withBundleIdentifier: hint),
           let realPath = Jarvis2AppLocation.allowedRealPath(found.path) {
            let url = URL(fileURLWithPath: realPath)
            let cfg = NSWorkspace.OpenConfiguration()
            cfg.activates = true
            let sem = DispatchSemaphore(value: 0)
            var launchOk = false
            ws.openApplication(at: url, configuration: cfg) { app, err in
                launchOk = (err == nil && app != nil)
                sem.signal()
            }
            _ = sem.wait(timeout: .now() + .seconds(5))
            return launchOk ? (true, "opened:\(targetName)") : (false, "open_failed:\(targetName)")
        }

        return (false, "app_not_found:\(targetName)")
    }

    static func click(x: Double, y: Double, takeover: Jarvis2TakeoverDetector) -> (ok: Bool, detail: String) {
        guard AXIsProcessTrusted() else { return (false, "permission_required:accessibility") }
        guard Jarvis2InputLimits.validPoint(x: x, y: y) else { return (false, "invalid_coordinates") }
        let pt = CGPoint(x: x, y: y)
        _ = takeover.recordPointerPosition(x: x, y: y, generatedByAgent: true)
        guard let move = CGEvent(mouseEventSource: nil, mouseType: .mouseMoved, mouseCursorPosition: pt, mouseButton: .left),
              let down = CGEvent(mouseEventSource: nil, mouseType: .leftMouseDown, mouseCursorPosition: pt, mouseButton: .left),
              let up = CGEvent(mouseEventSource: nil, mouseType: .leftMouseUp, mouseCursorPosition: pt, mouseButton: .left)
        else {
            return (false, "cgevent_create_failed")
        }
        move.setIntegerValueField(.eventSourceUserData, value: agentEventUserDataTag)
        down.setIntegerValueField(.eventSourceUserData, value: agentEventUserDataTag)
        up.setIntegerValueField(.eventSourceUserData, value: agentEventUserDataTag)
        move.post(tap: .cghidEventTap)
        usleep(12_000)
        down.post(tap: .cghidEventTap)
        usleep(15_000)
        up.post(tap: .cghidEventTap)
        return (true, "clicked:\(Int(x)),\(Int(y))")
    }

    static func scroll(deltaX: Double, deltaY: Double) -> (ok: Bool, detail: String) {
        guard AXIsProcessTrusted() else { return (false, "permission_required:accessibility") }
        guard let wheelY = Jarvis2InputLimits.scrollWheel(deltaY),
              let wheelX = Jarvis2InputLimits.scrollWheel(deltaX)
        else {
            return (false, "invalid_scroll_delta")
        }
        guard let ev = CGEvent(
            scrollWheelEvent2Source: nil,
            units: .pixel,
            wheelCount: 2,
            wheel1: wheelY,
            wheel2: wheelX,
            wheel3: 0
        ) else {
            return (false, "cgevent_scroll_failed")
        }
        ev.setIntegerValueField(.eventSourceUserData, value: agentEventUserDataTag)
        ev.post(tap: .cghidEventTap)
        return (true, "scrolled:\(wheelX),\(wheelY)")
    }

    static func typeText(_ text: String) -> (ok: Bool, detail: String) {
        guard AXIsProcessTrusted() else { return (false, "permission_required:accessibility") }
        let utf16 = Array(text.utf16)
        guard let down = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: true),
              let up = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: false)
        else {
            return (false, "cgevent_type_failed")
        }
        down.setIntegerValueField(.eventSourceUserData, value: agentEventUserDataTag)
        up.setIntegerValueField(.eventSourceUserData, value: agentEventUserDataTag)
        down.keyboardSetUnicodeString(stringLength: utf16.count, unicodeString: utf16)
        up.keyboardSetUnicodeString(stringLength: utf16.count, unicodeString: utf16)
        down.post(tap: .cghidEventTap)
        usleep(10_000)
        up.post(tap: .cghidEventTap)
        return (true, "typed:\(text.count)_chars")
    }

    static func pressHotkey(_ chord: String) -> (ok: Bool, detail: String) {
        guard AXIsProcessTrusted() else { return (false, "permission_required:accessibility") }
        let parts = chord.lowercased().split(separator: "+").map { $0.trimmingCharacters(in: .whitespaces) }
        var flags: CGEventFlags = []
        var keyName = ""
        for part in parts {
            switch part {
            case "cmd", "command", "meta": flags.insert(.maskCommand)
            case "shift": flags.insert(.maskShift)
            case "alt", "opt", "option": flags.insert(.maskAlternate)
            case "ctrl", "control": flags.insert(.maskControl)
            default: keyName = part
            }
        }
        guard let keyCode = Jarvis2KeyMap.virtualKeyCode(for: keyName) else {
            return (false, "unknown_key:\(keyName)")
        }
        guard let down = CGEvent(keyboardEventSource: nil, virtualKey: keyCode, keyDown: true),
              let up = CGEvent(keyboardEventSource: nil, virtualKey: keyCode, keyDown: false)
        else {
            return (false, "cgevent_hotkey_failed")
        }
        down.setIntegerValueField(.eventSourceUserData, value: agentEventUserDataTag)
        up.setIntegerValueField(.eventSourceUserData, value: agentEventUserDataTag)
        down.flags = flags
        up.flags = flags
        down.post(tap: .cghidEventTap)
        usleep(15_000)
        up.post(tap: .cghidEventTap)
        return (true, "hotkey:\(chord)")
    }
}
