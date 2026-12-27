import Foundation

struct Jarvis2Rect: Equatable, Encodable {
    let x: Double
    let y: Double
    let width: Double
    let height: Double
}

struct Jarvis2RawElement: Equatable {
    let role: String
    let label: String
    let frame: Jarvis2Rect
}

enum Jarvis2LayoutZone: String, Equatable, Encodable {
    case menuBar = "menu_bar"
    case toolbar = "toolbar"
    case sidebar = "sidebar"
    case canvas = "canvas"
    case inspector = "inspector"
    case modal = "modal"
    case statusBar = "status_bar"
}

struct Jarvis2ClassifiedZone: Equatable, Encodable {
    let zone: Jarvis2LayoutZone
    let label: String
    let frame: Jarvis2Rect
}

enum Jarvis2LayoutSummarizer {
    static func classify(
        element: Jarvis2RawElement,
        viewportWidth: Double,
        viewportHeight: Double
    ) -> Jarvis2LayoutZone {
        let roleLower = element.role.lowercased()
        if roleLower.contains("sheet") || roleLower.contains("dialog") || roleLower.contains("modal") {
            return .modal
        }
        if roleLower.contains("menubar") || element.frame.y <= 32 {
            return .menuBar
        }
        if roleLower.contains("toolbar") || (element.frame.y <= 96 && element.frame.height <= 72) {
            return .toolbar
        }
        if viewportHeight > 0 && element.frame.y >= viewportHeight * 0.90 {
            return .statusBar
        }
        if viewportWidth > 0 && element.frame.x <= viewportWidth * 0.22 && element.frame.width <= viewportWidth * 0.30 {
            return .sidebar
        }
        if viewportWidth > 0 && element.frame.x >= viewportWidth * 0.72 {
            return .inspector
        }
        return .canvas
    }

    static func summarize(
        appName: String,
        elements: [Jarvis2RawElement],
        viewportWidth: Double,
        viewportHeight: Double
    ) -> (zones: [Jarvis2ClassifiedZone], summary: String) {
        let zones = elements.map { elem in
            Jarvis2ClassifiedZone(
                zone: classify(element: elem, viewportWidth: viewportWidth, viewportHeight: viewportHeight),
                label: elem.label,
                frame: elem.frame
            )
        }
        if zones.isEmpty {
            return (zones, "\(appName): sparse AX tree; use screenshot vision grounding.")
        }
        let grouped = zones.map { "\($0.zone.rawValue)(\($0.label))" }.joined(separator: ", ")
        return (zones, "\(appName) layout: \(grouped)")
    }
}
