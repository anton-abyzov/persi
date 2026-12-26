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
