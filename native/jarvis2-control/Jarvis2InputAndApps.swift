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

    private static func isInsideAllowedAppDirectory(_ path: String) -> Bool {
        let std = URL(fileURLWithPath: path).standardizedFileURL.path
        let homeApps = URL(fileURLWithPath: NSHomeDirectory()).appendingPathComponent("Applications").standardizedFileURL.path + "/"
        let prefixes = [
            "/Applications/",
            "/System/Applications/",
            "/System/Library/CoreServices/",
            homeApps,
        ]
        return prefixes.contains { std.hasPrefix($0) }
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
        ].filter { !$0.isEmpty && isInsideAllowedAppDirectory($0) }

        if let path = candidates.first(where: { FileManager.default.fileExists(atPath: $0) }) {
            let url = URL(fileURLWithPath: path).standardizedFileURL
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
           let url = ws.urlForApplication(withBundleIdentifier: hint),
           isInsideAllowedAppDirectory(url.path) {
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
        guard let ev = CGEvent(
            scrollWheelEvent2Source: nil,
            units: .pixel,
            wheelCount: 2,
            wheel1: Int32(deltaY),
            wheel2: Int32(deltaX),
            wheel3: 0
        ) else {
            return (false, "cgevent_scroll_failed")
        }
        ev.setIntegerValueField(.eventSourceUserData, value: agentEventUserDataTag)
        ev.post(tap: .cghidEventTap)
        return (true, "scrolled:\(Int(deltaX)),\(Int(deltaY))")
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
        guard let keyCode = virtualKeyCode(for: keyName) else {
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

    private static func virtualKeyCode(for name: String) -> CGKeyCode? {
        let table: [String: CGKeyCode] = [
            "a": 0, "s": 1, "d": 2, "f": 3, "h": 4, "g": 5, "z": 6, "x": 7, "c": 8, "v": 9,
            "b": 11, "q": 12, "w": 13, "e": 14, "r": 15, "y": 16, "t": 17, "1": 18, "2": 19,
            "3": 20, "4": 21, "6": 22, "5": 23, "=": 24, "9": 25, "7": 26, "-": 27, "8": 28,
            "0": 29, "]": 30, "o": 31, "u": 32, "[": 33, "i": 34, "p": 35, "return": 36,
            "enter": 36, "l": 37, "j": 38, "k": 40, "n": 45, "m": 46, "tab": 48, "space": 49,
            "delete": 51, "backspace": 51, "escape": 53, "esc": 53, "left": 123, "right": 124,
            "down": 125, "up": 126,
        ]
        return table[name]
    }
}
