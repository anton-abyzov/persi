import Foundation
import SWCWire

/// How the sample engine splits a reply into chunks, reads or settles rows and
/// names a paired machine.
extension FixtureEngine {
  static func chunks(of text: String) -> [String] {
    var words: [String] = []
    var current = ""
    for character in text {
      current.append(character)
      if character == " " || character == "\n" {
        words.append(current)
        current = ""
      }
    }
    if !current.isEmpty { words.append(current) }
    return stride(from: 0, to: words.count, by: 2).map { words[$0..<min($0 + 2, words.count)].joined() }
  }

  static func checklist(in rows: [TranscriptRow], running: Bool) -> [TodoStep] {
    for row in rows.reversed() {
      if case let .plan(steps) = row.kind, !steps.isEmpty {
        return running || steps.contains { $0.status != .completed } ? steps : []
      }
    }
    return []
  }

  static func finished(_ row: TranscriptRow) -> TranscriptRow {
    var row = row
    switch row.kind {
    case let .assistant(markdown, true): row.kind = .assistant(markdown: markdown, streaming: false)
    case let .reasoning(text, true, seconds): row.kind = .reasoning(text: text, streaming: false, seconds: seconds)
    case let .tool(title, detail, symbol, .running): row.kind = .tool(title: title, detail: detail, symbol: symbol, status: .failed)
    default: break
    }
    return row
  }

  /// Stop holds the queue: queued messages wait until it is resumed.
  static func held(_ row: TranscriptRow) -> TranscriptRow {
    var row = row
    if case let .user(text, .queued, attachments) = row.kind { row.kind = .user(text: text, state: .held, attachments: attachments) }
    return row
  }

  static func isRunningTool(_ row: TranscriptRow) -> Bool {
    if case .tool(_, _, _, .running) = row.kind { return true }
    return false
  }

  static func requestId(of row: TranscriptRow) -> String? {
    switch row.kind {
    case let .approval(id, _, _, _, _), let .question(id, _, _): id
    default: nil
    }
  }

  static func label(forHost host: String?) -> String {
    guard let host, !host.isEmpty else { return "New machine" }
    if host.allSatisfy({ $0.isNumber || $0 == "." || $0 == ":" }) { return "Machine at \(host)" }
    let name = (host.split(separator: ".").first.map(String.init) ?? host).replacingOccurrences(of: "-", with: " ")
    return name.prefix(1).uppercased() + name.dropFirst()
  }
}
