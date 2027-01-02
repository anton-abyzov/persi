import Foundation
import SwiftUI
import Testing
@testable import Weave

@MainActor
@Suite("Markdown inline link detection, cache, and table length")
struct MarkdownRenderPerfTests {
  /// Differential test: `MarkdownInline.mightContainLink` + shared `NSDataDetector`
  /// must have ZERO false negatives compared to running a fresh `NSDataDetector(types: .link)`
  /// across bare domains, emails, schemes, non-ASCII URLs, inline code, and plain prose.
  @Test func bareLinkDetectionMatchesRawNSDataDetectorWithZeroFalseNegatives() throws {
    let detector = try NSDataDetector(types: NSTextCheckingResult.CheckingType.link.rawValue)
    let samples: [String] = [
      // Plain prose (fast-path skipped)
      "The release is blocked on one check.",
      "Step 1: check logs. Step 2: run tests.",
      "Updated FleetCache and ThreadSnapshotCache so the last conversation stays visible.",
      "Check — em-dash, curly ’quote’, ellipsis… and bullet • stay fast.",
      "Done: fixed the race condition in bootstrap.",
      "No links here at all, just plain words and numbers 12345.",
      // Bare domains
      "Visit example.com for details.",
      "Check docs.persi.dev/guide/startup?tab=ios#top right now.",
      "Go to sub.domain.co.uk/path/to/file.html",
      "Server at 192.168.1.20:8319 responded.",
      "Try localhost:3000/api/health",
      // Explicit schemes
      "Open https://github.com/anton-abyzov/persi/pull/2200",
      "Legacy http://example.org/test",
      "Email mailto:support@persi.dev",
      "Call tel:+1-555-0100",
      // Bare emails
      "Contact alice@example.com or bob+tag@sub.company.io.",
      "Send to a@b.co",
      // International / non-ASCII domains & paths
      "See https://münchen.de/über-uns",
      "Check münchen.de for info",
      "Unicode path https://example.com/café/résumé",
      // Mixed Markdown + inline code (code must NOT be linked, bare URL outside code MUST be linked)
      "Run `https://not-a-link.example` then open https://real-link.example.com/ok",
      "See [already linked](https://one.example.com) and bare two.example.com",
      // Fullwidth punctuation edge cases
      "Check example．com or user＠example.com",
    ]

    MarkdownInline.clearCache()
    for sample in samples {
      let rendered = MarkdownInline.render(sample, dynamicTypeSize: .large)
      let plain = String(rendered.characters)
      let expectedMatches = detector.matches(in: plain, range: NSRange(plain.startIndex..., in: plain))
        .compactMap { match -> URL? in
          guard let url = match.url, MarkdownInline.isOpenable(url),
                let range = Range(match.range, in: plain),
                let lower = AttributedString.Index(range.lowerBound, within: rendered),
                let upper = AttributedString.Index(range.upperBound, within: rendered),
                rendered[lower..<upper].runs.allSatisfy({ $0.inlinePresentationIntent?.contains(.code) != true })
          else { return nil }
          return url
        }

      if !expectedMatches.isEmpty {
        #expect(
          MarkdownInline.mightContainLink(plain),
          "Fast pre-filter missed openable link in: \(sample)"
        )
      }

      let renderedLinks = Set(rendered.runs.compactMap(\.link))
      for expected in expectedMatches {
        #expect(
          renderedLinks.contains(expected),
          "Missing detected link \(expected.absoluteString) in sample: \(sample)"
        )
      }
    }
  }

  @Test func tableVisibleLengthMatchesReferenceRegex() {
    let cells = [
      "",
      "Plain cell",
      "[Row 1 metric](https://example.com/1) with `code_1` and **bold** value",
      "[a](b)[c](d)",
      "[unclosed](https://example.com",
      "](a](b)",
      "[empty]()",
      "__under__ and *star* and `mono` and [label](https://a.b/c?x=1&y=2)",
      "Unicode 🚀 [link](https://example.com/🚀) café",
      "Trailing ] bracket and [open",
    ]
    for cell in cells {
      var reference = cell.replacingOccurrences(of: #"\]\([^)]*\)"#, with: "]", options: .regularExpression)
      reference.removeAll { "[]`*_".contains($0) }
      #expect(
        MarkdownTableView.visibleLength(cell) == reference.count,
        "Mismatch for cell: \(cell)"
      )
    }
  }

  @Test func inlineCacheReturnsConsistentOutputAcrossDynamicTypeSizes() {
    MarkdownInline.clearCache()
    let text = "Check `LiveEngine.swift` and https://persi.dev for **cold start** details."
    let small = MarkdownInline.render(text, dynamicTypeSize: .small)
    let large = MarkdownInline.render(text, dynamicTypeSize: .xxxLarge)
    let largeAgain = MarkdownInline.render(text, dynamicTypeSize: .xxxLarge)
    #expect(String(small.characters) == String(large.characters))
    #expect(large == largeAgain)
  }
}
