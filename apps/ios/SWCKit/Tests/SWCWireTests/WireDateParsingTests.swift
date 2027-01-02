import Foundation
import Testing
@testable import SWCWire

@Suite("WireCoding fast RFC3339 date parsing and formatting")
struct WireDateParsingTests {
  private static func referenceParse(_ s: String) -> Date? {
    let frac = ISO8601DateFormatter()
    frac.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    if let d = frac.date(from: s) { return d }
    let plain = ISO8601DateFormatter()
    plain.formatOptions = [.withInternetDateTime]
    return plain.date(from: s)
  }

  private static func referenceFormat(_ d: Date) -> String {
    let frac = ISO8601DateFormatter()
    frac.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    return frac.string(from: d)
  }

  @Test func matchesISO8601DateFormatterAcrossValidFormats() {
    let samples = [
      "1970-01-01T00:00:00Z",
      "1970-01-01T00:00:00.000Z",
      "2000-02-29T12:34:56.789Z",
      "2024-02-29T23:59:59.999Z",
      "2026-07-04T09:15:30.5Z",
      "2026-07-04T09:15:30.12Z",
      "2026-07-04T09:15:30.123456Z",
      "2027-01-02T03:50:00.000z",
      "2027-01-02T03:50:00+05:30",
      "2027-01-02T03:50:00.250-04:00",
      "2099-12-31T23:59:59.001Z",
      "1969-12-31T23:59:59.500Z",
    ]
    for s in samples {
      let actual = WireCoding.parseDate(s)
      let expected = Self.referenceParse(s)
      #expect(actual != nil, "Expected valid date for \(s)")
      if let actual, let expected {
        #expect(abs(actual.timeIntervalSince1970 - expected.timeIntervalSince1970) < 0.001, "Mismatch for \(s)")
      }
    }
  }

  @Test func matchesISO8601DateFormatterOnInvalidAndEdgeDates() {
    let malformed = [
      "",
      "not-a-date",
      "2026-13-01T00:00:00Z",
      "2026-00-10T00:00:00Z",
      "2026-01-01T12:60:00Z",
      "2026-01-01T12:00:00.",
      "2026-01-01T12:00:00",
    ]
    for s in malformed {
      #expect(WireCoding.parseDate(s) == nil, "Expected nil for malformed date \(s)")
    }
    // Edge inputs delegated to ISO8601DateFormatter must stay behaviorally identical.
    let edgeCases = [
      "2025-02-29T00:00:00Z",
      "2100-02-29T00:00:00Z",
      "2026-04-31T00:00:00Z",
    ]
    for s in edgeCases {
      #expect(WireCoding.parseDate(s) == Self.referenceParse(s), "Fallback parity mismatch for \(s)")
    }
  }

  @Test func formatDateMatchesReferenceAndRoundTrips() {
    let timestamps: [TimeInterval] = [
      0,
      0.001,
      0.999,
      951_782_400.123, // 2000-02-29
      1_709_251_199.456, // 2024-02-29
      1_798_861_800.789, // 2027-01-02
      -1000.25, // pre-epoch fallback
    ]
    for ts in timestamps {
      let d = Date(timeIntervalSince1970: ts)
      let formatted = WireCoding.formatDate(d)
      let expected = Self.referenceFormat(d)
      #expect(formatted == expected, "Format mismatch for \(ts): \(formatted) vs \(expected)")
      let reparsed = WireCoding.parseDate(formatted)
      #expect(reparsed != nil)
      if let reparsed {
        #expect(abs(reparsed.timeIntervalSince1970 - d.timeIntervalSince1970) < 0.002)
      }
    }
  }
}
