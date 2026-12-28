import AppKit
import Foundation

struct Jarvis2ResolvedApp: Equatable {
    let canonicalName: String
    let bundleIdHint: String?
}

enum Jarvis2AppResolver {
    private static let aliasMap: [String: (String, String)] = [
        "chrome": ("Google Chrome", "com.google.Chrome"),
        "google chrome": ("Google Chrome", "com.google.Chrome"),
        "safari": ("Safari", "com.apple.Safari"),
        "finder": ("Finder", "com.apple.finder"),
        "notes": ("Notes", "com.apple.Notes"),
        "calculator": ("Calculator", "com.apple.calculator"),
        "calc": ("Calculator", "com.apple.calculator"),
        "textedit": ("TextEdit", "com.apple.TextEdit"),
        "text edit": ("TextEdit", "com.apple.TextEdit"),
        "keynote": ("Keynote", "com.apple.iWork.Keynote"),
        "numbers": ("Numbers", "com.apple.iWork.Numbers"),
        "pages": ("Pages", "com.apple.iWork.Pages"),
        "calendar": ("Calendar", "com.apple.iCal"),
        "mail": ("Mail", "com.apple.mail"),
        "messages": ("Messages", "com.apple.MobileSMS"),
        "spotify": ("Spotify", "com.spotify.client"),
        "blender": ("Blender", "org.blenderfoundation.blender"),
        "garageband": ("GarageBand", "com.apple.garageband10"),
        "garage band": ("GarageBand", "com.apple.garageband10"),
        "terminal": ("Terminal", "com.apple.Terminal"),
        "slack": ("Slack", "com.tinyspeck.slackmacgap"),
        "xcode": ("Xcode", "com.apple.dt.Xcode"),
        "preview": ("Preview", "com.apple.Preview"),
        "maps": ("Maps", "com.apple.Maps"),
        "music": ("Music", "com.apple.Music"),
    ]

    static func resolve(_ rawName: String) -> Jarvis2ResolvedApp {
        let collapsed = rawName
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .split(whereSeparator: { $0.isWhitespace })
            .map(String.init)
            .joined(separator: " ")
        let lower = collapsed.lowercased()
        if let hit = aliasMap[lower] {
            return Jarvis2ResolvedApp(canonicalName: hit.0, bundleIdHint: hit.1)
        }
        let titleCased = collapsed
            .split(separator: " ")
            .map { word -> String in
                guard let first = word.first else { return "" }
                return String(first).uppercased() + word.dropFirst()
            }
            .joined(separator: " ")
        return Jarvis2ResolvedApp(canonicalName: titleCased, bundleIdHint: nil)
    }

    static func applicationBundleExists(named canonicalName: String) -> Bool {
        let candidates = [
            "/Applications/\(canonicalName).app",
            "/System/Applications/\(canonicalName).app",
            "/System/Applications/Utilities/\(canonicalName).app",
            NSHomeDirectory() + "/Applications/\(canonicalName).app",
        ]
        let fm = FileManager.default
        return candidates.contains(where: { fm.fileExists(atPath: $0) })
    }
}

/// The installed Persi release, and only it. Jarvis 2 may find it and may launch or bring it
/// forward; it never acts inside it. The bundle must sit exactly at /Applications/Persi.app or
/// ~/Applications/Persi.app (no symlink) and carry Persi's release bundle id, so a development
/// copy, a renamed lookalike, a path or a link is never opened.
enum Jarvis2InstalledPersi {
    static let bundleId = "com.specweave.studio"

    /// Release and Nightly bundle names (scripts/desktop-naming.ts); both use the same bundle id.
    static let bundleNames = ["Persi.app", "Persi (Nightly).app"]

    static func candidatePaths(home: String = NSHomeDirectory()) -> [String] {
        let folders = ["/Applications", (home as NSString).appendingPathComponent("Applications")]
        return folders.flatMap { folder in bundleNames.map { (folder as NSString).appendingPathComponent($0) } }
    }

    /// The identity check, pure for tests: the path is a candidate, not a link, the bundle id
    /// matches and the code signature meets `signatureRequirement()` (checked by the caller).
    static func accepts(
        path: String,
        resolvedPath: String,
        bundleIdentifier: String?,
        signatureValid: Bool = true,
        home: String = NSHomeDirectory()
    ) -> Bool {
        candidatePaths(home: home).contains(path) && resolvedPath == path && bundleIdentifier == bundleId
            && signatureValid
    }

    /// Apple-issued certificate, Persi's bundle id and, when this helper is team-signed (it ships
    /// inside Persi), the same team. A lookalike bundle that only copies the id is refused.
    static func signatureRequirement() -> String {
        Jarvis2CodeIdentity.requirementText(bundleId: bundleId, teamId: Jarvis2CodeIdentity.ownTeamIdentifier())
    }

    static func installedURL() -> URL? {
        for path in candidatePaths() {
            let url = URL(fileURLWithPath: path)
            guard FileManager.default.fileExists(atPath: path) else { continue }
            let resolved = Jarvis2AppLocation.realPath(path) ?? ""
            let bundleIdentifier = Bundle(url: url)?.bundleIdentifier
            // The signature check is the costly one: run it only once the cheap checks pass.
            guard accepts(path: path, resolvedPath: resolved, bundleIdentifier: bundleIdentifier) else { continue }
            if Jarvis2CodeIdentity.satisfies(path: resolved, requirement: signatureRequirement()) {
                return url
            }
        }
        return nil
    }

    private static func runningInstance(at url: URL) -> NSRunningApplication? {
        NSWorkspace.shared.runningApplications.first { app in
            app.bundleIdentifier == bundleId && app.bundleURL?.standardizedFileURL.path == url.standardizedFileURL.path
        }
    }

    /// `installed|path=<path>|version=<version>|running=<bool>`. Opens nothing.
    static func locate() -> (ok: Bool, detail: String) {
        guard let url = installedURL() else { return (false, "persi_not_installed") }
        let version = (Bundle(url: url)?.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String) ?? ""
        let running = runningInstance(at: url) != nil
        return (true, "installed|path=\(url.path)|version=\(version)|running=\(running)")
    }

    static func open() -> (ok: Bool, detail: String) {
        guard let url = installedURL() else { return (false, "persi_not_installed") }
        if let running = runningInstance(at: url) {
            let activated = running.activate()
            return (activated, activated ? "focused:Persi" : "focus_failed:Persi")
        }
        let cfg = NSWorkspace.OpenConfiguration()
        cfg.activates = true
        let sem = DispatchSemaphore(value: 0)
        var launchOk = false
        var launchErr = ""
        NSWorkspace.shared.openApplication(at: url, configuration: cfg) { app, err in
            launchOk = err == nil && app?.bundleIdentifier == bundleId
            launchErr = err?.localizedDescription ?? ""
            sem.signal()
        }
        _ = sem.wait(timeout: .now() + .seconds(5))
        return launchOk ? (true, "opened:Persi") : (false, "open_failed:\(launchErr)")
    }
}
