import Foundation

// Shared wire primitives. Every other wire type builds on these.
//
// The server speaks Effect RPC over a WebSocket with the Schema JSON codec:
// one JSON value per UTF-8 text frame, `DateTimeUtc` as ISO strings with
// milliseconds, optional keys omitted (or null), extra keys ignored.

// MARK: - JSONValue

/// Any JSON value. Used for payloads the app does not model and for raw passthrough.
public enum JSONValue: Sendable, Hashable, Codable {
  case null
  case bool(Bool)
  case number(Double)
  case string(String)
  case array([JSONValue])
  case object([String: JSONValue])

  public init(from decoder: Decoder) throws {
    let c = try decoder.singleValueContainer()
    if c.decodeNil() { self = .null }
    else if let b = try? c.decode(Bool.self) { self = .bool(b) }
    else if let n = try? c.decode(Double.self) { self = .number(n) }
    else if let s = try? c.decode(String.self) { self = .string(s) }
    else if let a = try? c.decode([JSONValue].self) { self = .array(a) }
    else { self = .object(try c.decode([String: JSONValue].self)) }
  }

  public func encode(to encoder: Encoder) throws {
    var c = encoder.singleValueContainer()
    switch self {
    case .null: try c.encodeNil()
    case let .bool(b): try c.encode(b)
    case let .number(n):
      if n.rounded() == n, abs(n) < 1e15 { try c.encode(Int64(n)) } else { try c.encode(n) }
    case let .string(s): try c.encode(s)
    case let .array(a): try c.encode(a)
    case let .object(o): try c.encode(o)
    }
  }

  public subscript(key: String) -> JSONValue? {
    if case let .object(o) = self { return o[key] }
    return nil
  }

  public var stringValue: String? { if case let .string(s) = self { return s }; return nil }
  public var intValue: Int? { if case let .number(n) = self { return Int(n) }; return nil }
  public var boolValue: Bool? { if case let .bool(b) = self { return b }; return nil }
  public var isNull: Bool { if case .null = self { return true }; return false }

  /// Re-decode this value as a typed model.
  public func decode<T: Decodable>(_ type: T.Type = T.self) throws -> T {
    try WireCoding.decoder.decode(T.self, from: WireCoding.encoder.encode(self))
  }

  public static func from<T: Encodable>(_ value: T) throws -> JSONValue {
    try WireCoding.decoder.decode(JSONValue.self, from: WireCoding.encoder.encode(value))
  }
}

// MARK: - Open string enums

/// A string literal union the server may extend. Unknown values never fail a decode.
public protocol OpenStringEnum: RawRepresentable, Codable, Hashable, Sendable where RawValue == String {
  associatedtype Known: RawRepresentable & Sendable where Known.RawValue == String
}

public extension OpenStringEnum {
  var known: Known? { Known(rawValue: rawValue) }
  init(_ known: Known) { self.init(rawValue: known.rawValue)! }
  init(from decoder: Decoder) throws {
    self.init(rawValue: try decoder.singleValueContainer().decode(String.self))!
  }
  func encode(to encoder: Encoder) throws {
    var c = encoder.singleValueContainer()
    try c.encode(rawValue)
  }
}

// MARK: - Coding

public enum WireCoding {
  nonisolated(unsafe) static let isoFractional: ISO8601DateFormatter = {
    let f = ISO8601DateFormatter()
    f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    return f
  }()

  nonisolated(unsafe) static let isoPlain: ISO8601DateFormatter = {
    let f = ISO8601DateFormatter()
    f.formatOptions = [.withInternetDateTime]
    return f
  }()

  private static let lock = NSLock()

  /// Parses `DateTimeUtc` (always with milliseconds) and lenient `IsoDateTime` strings.
  /// Uses a lock-free pure-Swift RFC3339 fast path for common timestamps and falls back
  /// to `ISO8601DateFormatter` for unusual forms.
  public static func parseDate(_ s: String) -> Date? {
    if let fast = parseRFC3339Fast(s) { return fast }
    lock.lock(); defer { lock.unlock() }
    return isoFractional.date(from: s) ?? isoPlain.date(from: s)
  }

  /// Formats like JavaScript `Date.toISOString()`: UTC with milliseconds.
  public static func formatDate(_ d: Date) -> String {
    if let fast = formatUTCWithMillisecondsFast(d) { return fast }
    lock.lock(); defer { lock.unlock() }
    return isoFractional.string(from: d)
  }

  /// Lock-free RFC3339 parser for `YYYY-MM-DD[T|t| ]HH:MM:SS[.frac](Z|z|[+|-]HH:MM)`.
  /// Returns `nil` to delegate edge cases (or invalid dates) to the fallback formatter.
  private static func parseRFC3339Fast(_ s: String) -> Date? {
    var result: Date?
    let handled = s.utf8.withContiguousStorageIfAvailable { bytes -> Bool in
      result = parseRFC3339Bytes(bytes)
      return true
    }
    if handled == true { return result }
    return Array(s.utf8).withUnsafeBufferPointer { parseRFC3339Bytes($0) }
  }

  @inline(__always)
  private static func digit(_ b: UInt8) -> Int? {
    let d = Int(b) - 48
    return (d >= 0 && d <= 9) ? d : nil
  }

  @inline(__always)
  private static func twoDigits(_ bytes: UnsafeBufferPointer<UInt8>, at i: Int) -> Int? {
    guard let a = digit(bytes[i]), let b = digit(bytes[i + 1]) else { return nil }
    return a * 10 + b
  }

  private static func isLeapYear(_ year: Int) -> Bool {
    (year % 4 == 0 && year % 100 != 0) || (year % 400 == 0)
  }

  private static func daysInMonth(year: Int, month: Int) -> Int {
    switch month {
    case 1, 3, 5, 7, 8, 10, 12: return 31
    case 4, 6, 9, 11: return 30
    case 2: return isLeapYear(year) ? 29 : 28
    default: return 0
    }
  }

  /// Howard Hinnant's civil-to-days algorithm (days since 1970-01-01).
  @inline(__always)
  private static func daysFromCivil(year: Int, month: Int, day: Int) -> Int64 {
    let y = Int64(month <= 2 ? year - 1 : year)
    let era = (y >= 0 ? y : y - 399) / 400
    let yoe = y - era * 400
    let m = Int64(month)
    let doy = (153 * (m + (m > 2 ? -3 : 9)) + 2) / 5 + Int64(day) - 1
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy
    return era * 146_097 + doe - 719_468
  }

  /// Howard Hinnant's days-to-civil algorithm (days since 1970-01-01).
  @inline(__always)
  private static func civilFromDays(_ z0: Int64) -> (year: Int, month: Int, day: Int) {
    let z = z0 + 719_468
    let era = (z >= 0 ? z : z - 146_096) / 146_097
    let doe = z - era * 146_097
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365
    let y = yoe + era * 400
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100)
    let mp = (5 * doy + 2) / 153
    let d = doy - (153 * mp + 2) / 5 + 1
    let m = mp + (mp < 10 ? 3 : -9)
    let year = y + (m <= 2 ? 1 : 0)
    return (Int(year), Int(m), Int(d))
  }

  private static func parseRFC3339Bytes(_ bytes: UnsafeBufferPointer<UInt8>) -> Date? {
    let n = bytes.count
    // Minimum length: "YYYY-MM-DDTHH:MM:SSZ" (20 bytes)
    guard n >= 20 else { return nil }
    // Validate separators: '-', '-', ('T'|'t'|' '), ':', ':'
    guard bytes[4] == 45, bytes[7] == 45,
          bytes[10] == 84 || bytes[10] == 116 || bytes[10] == 32,
          bytes[13] == 58, bytes[16] == 58 else { return nil }

    guard let y0 = twoDigits(bytes, at: 0),
          let y1 = twoDigits(bytes, at: 2),
          let month = twoDigits(bytes, at: 5),
          let day = twoDigits(bytes, at: 8),
          let hour = twoDigits(bytes, at: 11),
          let minute = twoDigits(bytes, at: 14),
          let second = twoDigits(bytes, at: 17) else { return nil }

    let year = y0 * 100 + y1
    guard year >= 1, month >= 1, month <= 12,
          day >= 1, day <= daysInMonth(year: year, month: month),
          hour <= 23, minute <= 59, second <= 59 else { return nil }

    var idx = 19
    var fractionalSeconds = 0.0
    if idx < n, bytes[idx] == 46 { // '.'
      idx += 1
      let fracStart = idx
      var scale = 0.1
      var frac = 0.0
      var digitsRead = 0
      while idx < n, let d = digit(bytes[idx]) {
        if digitsRead < 9 {
          frac += Double(d) * scale
          scale *= 0.1
          digitsRead += 1
        }
        idx += 1
      }
      guard idx > fracStart else { return nil }
      fractionalSeconds = frac
    }

    guard idx < n else { return nil }
    let tz = bytes[idx]
    var offsetSeconds: Int64 = 0
    if tz == 90 || tz == 122 { // 'Z' or 'z'
      guard idx + 1 == n else { return nil }
    } else if tz == 43 || tz == 45 { // '+' or '-'
      guard idx + 6 == n, bytes[idx + 3] == 58,
            let offH = twoDigits(bytes, at: idx + 1),
            let offM = twoDigits(bytes, at: idx + 4),
            offH <= 23, offM <= 59 else { return nil }
      let mag = Int64(offH * 3600 + offM * 60)
      offsetSeconds = tz == 43 ? mag : -mag
    } else {
      return nil
    }

    let days = daysFromCivil(year: year, month: month, day: day)
    let wholeSeconds = days * 86_400 + Int64(hour * 3600 + minute * 60 + second) - offsetSeconds
    return Date(timeIntervalSince1970: Double(wholeSeconds) + fractionalSeconds)
  }

  /// Formats UTC `YYYY-MM-DDTHH:MM:SS.mmmZ` without locks for years 1970...9999.
  private static func formatUTCWithMillisecondsFast(_ d: Date) -> String? {
    let ti = d.timeIntervalSince1970
    // Keep exact parity with ISO8601DateFormatter for negative or extreme timestamps via fallback.
    guard ti.isFinite, ti >= 0, ti < 253_402_300_799.0 else { return nil }
    // Round to nearest millisecond to match ISO8601DateFormatter on IEEE 754 values like 0.999.
    let totalMillis = Int64((ti * 1000.0).rounded())
    let totalSeconds = totalMillis / 1000
    let millis = Int(totalMillis % 1000)
    let days = totalSeconds / 86_400
    let rem = Int(totalSeconds % 86_400)
    let hour = rem / 3600
    let minute = (rem % 3600) / 60
    let second = rem % 60
    let (year, month, day) = civilFromDays(days)
    guard year >= 1970, year <= 9999 else { return nil }

    var buf = [UInt8](repeating: 0, count: 24)
    buf[0] = UInt8(48 + (year / 1000) % 10)
    buf[1] = UInt8(48 + (year / 100) % 10)
    buf[2] = UInt8(48 + (year / 10) % 10)
    buf[3] = UInt8(48 + year % 10)
    buf[4] = 45 // '-'
    buf[5] = UInt8(48 + month / 10)
    buf[6] = UInt8(48 + month % 10)
    buf[7] = 45 // '-'
    buf[8] = UInt8(48 + day / 10)
    buf[9] = UInt8(48 + day % 10)
    buf[10] = 84 // 'T'
    buf[11] = UInt8(48 + hour / 10)
    buf[12] = UInt8(48 + hour % 10)
    buf[13] = 58 // ':'
    buf[14] = UInt8(48 + minute / 10)
    buf[15] = UInt8(48 + minute % 10)
    buf[16] = 58 // ':'
    buf[17] = UInt8(48 + second / 10)
    buf[18] = UInt8(48 + second % 10)
    buf[19] = 46 // '.'
    buf[20] = UInt8(48 + (millis / 100) % 10)
    buf[21] = UInt8(48 + (millis / 10) % 10)
    buf[22] = UInt8(48 + millis % 10)
    buf[23] = 90 // 'Z'
    return String(decoding: buf, as: UTF8.self)
  }

  public static var decoder: JSONDecoder {
    let d = JSONDecoder()
    d.dateDecodingStrategy = .custom { dec in
      let s = try dec.singleValueContainer().decode(String.self)
      guard let date = parseDate(s) else {
        throw DecodingError.dataCorrupted(.init(codingPath: dec.codingPath, debugDescription: "Unparseable date \(s)"))
      }
      return date
    }
    return d
  }

  public static var encoder: JSONEncoder {
    let e = JSONEncoder()
    e.dateEncodingStrategy = .custom { date, enc in
      var c = enc.singleValueContainer()
      try c.encode(formatDate(date))
    }
    e.outputFormatting = [.withoutEscapingSlashes]
    return e
  }
}

// MARK: - RPC envelopes

/// Request id chosen by the client and echoed by the server.
public typealias RpcRequestID = Int

/// Client to server frames.
public enum RpcClientMessage: Sendable, Encodable {
  case request(id: RpcRequestID, tag: String, payload: JSONValue)
  case ack(requestId: RpcRequestID)
  case interrupt(requestId: RpcRequestID)
  case ping

  enum K: String, CodingKey { case _tag, id, tag, payload, headers, requestId }

  public func encode(to encoder: Encoder) throws {
    var c = encoder.container(keyedBy: K.self)
    switch self {
    case let .request(id, tag, payload):
      try c.encode("Request", forKey: ._tag)
      try c.encode(id, forKey: .id)
      try c.encode(tag, forKey: .tag)
      try c.encode(payload, forKey: .payload)
      try c.encode([[String]](), forKey: .headers)
    case let .ack(requestId):
      try c.encode("Ack", forKey: ._tag)
      try c.encode(requestId, forKey: .requestId)
    case let .interrupt(requestId):
      try c.encode("Interrupt", forKey: ._tag)
      try c.encode(requestId, forKey: .requestId)
    case .ping:
      try c.encode("Ping", forKey: ._tag)
    }
  }
}

/// One entry of an Effect `Cause` in a failed exit.
public enum RpcCause: Sendable, Decodable {
  /// A typed error the handler declared (`_tag` names it, e.g. `ProjectWorkspaceError`).
  case fail(JSONValue)
  /// An unexpected defect, usually a message string.
  case die(JSONValue)
  case interrupt

  enum K: String, CodingKey { case _tag, error, defect }

  public init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: K.self)
    switch try c.decode(String.self, forKey: ._tag) {
    case "Fail": self = .fail(try c.decodeIfPresent(JSONValue.self, forKey: .error) ?? .null)
    case "Die": self = .die(try c.decodeIfPresent(JSONValue.self, forKey: .defect) ?? .null)
    default: self = .interrupt
    }
  }
}

public enum RpcExit: Sendable, Decodable {
  case success(JSONValue)
  case failure([RpcCause])

  enum K: String, CodingKey { case _tag, value, cause }

  public init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: K.self)
    if try c.decode(String.self, forKey: ._tag) == "Success" {
      self = .success(try c.decodeIfPresent(JSONValue.self, forKey: .value) ?? .null)
    } else {
      self = .failure(try c.decodeIfPresent([RpcCause].self, forKey: .cause) ?? [])
    }
  }
}

/// Server to client frames. Values stay raw JSON so the socket can route them
/// to the decoder registered for each request.
public enum RpcServerMessage: Sendable, Decodable {
  case chunk(requestId: RpcRequestID, values: [JSONValue])
  case exit(requestId: RpcRequestID, exit: RpcExit)
  case pong
  case defect(JSONValue)
  case unknown(String)

  enum K: String, CodingKey { case _tag, requestId, values, exit, defect }

  public init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: K.self)
    let tag = try c.decode(String.self, forKey: ._tag)
    switch tag {
    case "Chunk":
      self = .chunk(requestId: try Self.decodeId(c), values: try c.decode([JSONValue].self, forKey: .values))
    case "Exit":
      self = .exit(requestId: try Self.decodeId(c), exit: try c.decode(RpcExit.self, forKey: .exit))
    case "Pong": self = .pong
    case "Defect": self = .defect(try c.decodeIfPresent(JSONValue.self, forKey: .defect) ?? .null)
    default: self = .unknown(tag)
    }
  }

  private static func decodeId(_ c: KeyedDecodingContainer<K>) throws -> RpcRequestID {
    if let i = try? c.decode(Int.self, forKey: .requestId) { return i }
    // Effect may echo numeric ids as strings.
    let s = try c.decode(String.self, forKey: .requestId)
    guard let i = Int(s) else {
      throw DecodingError.dataCorruptedError(forKey: .requestId, in: c, debugDescription: "Non-numeric request id \(s)")
    }
    return i
  }
}

// MARK: - Typed server errors

/// A failure the UI can explain. Built from an `RpcCause` list.
public struct ServerError: Error, Sendable, Hashable, CustomStringConvertible {
  public enum Kind: Sendable, Hashable {
    /// Token lacks a scope, e.g. `orchestration:operate`.
    case authorization(requiredScope: String?)
    /// Command rejected by the orchestrator.
    case dispatch(commandType: String?)
    /// `ProjectWorkspaceError` with its `code` (paused, archived, model_required, busy, ...).
    case projectWorkspace(code: String)
    case projectMutation
    case serverSettings
    /// Some other typed error, identified by its `_tag`.
    case other(tag: String)
    case defect
    case interrupted
  }

  public let kind: Kind
  public let message: String
  public let raw: JSONValue

  public init(kind: Kind, message: String, raw: JSONValue = .null) {
    self.kind = kind
    self.message = message
    self.raw = raw
  }

  public var description: String { message }

  public static func from(causes: [RpcCause]) -> ServerError {
    for cause in causes {
      switch cause {
      case let .fail(error):
        let tag = error["_tag"]?.stringValue ?? "UnknownError"
        // A tagged error's `message` is a getter, so it never crosses the wire:
        // a Team rules refusal travels in its own field.
        let message = error["teamRulesRefusal"]?["message"]?.stringValue ?? error["teamRulesMessage"]?.stringValue ?? error["message"]?.stringValue
        switch tag {
        case "EnvironmentAuthorizationError":
          let scope = error["requiredScope"]?.stringValue
          return ServerError(kind: .authorization(requiredScope: scope), message: message ?? "This machine did not grant the app permission for that.", raw: error)
        case "OrchestrationV2DispatchCommandError":
          return ServerError(kind: .dispatch(commandType: error["commandType"]?.stringValue), message: message ?? "The machine rejected the command.", raw: error)
        case "ProjectWorkspaceError":
          let code = error["code"]?.stringValue ?? "unknown"
          // `provider_unavailable` may name the provider and why; older servers send only the code.
          let text = error["detail"]?.stringValue ?? ProjectWorkspaceErrorText.message(for: code)
          return ServerError(kind: .projectWorkspace(code: code), message: text, raw: error)
        case "ProjectMutationError":
          return ServerError(kind: .projectMutation, message: message ?? "The project could not be saved.", raw: error)
        case "ServerSettingsError":
          return ServerError(kind: .serverSettings, message: message ?? "The setting could not be saved.", raw: error)
        case "AccessRequestError":
          return ServerError(kind: .other(tag: tag), message: AccessRequestErrorText.message(for: error["reason"]?.stringValue), raw: error)
        default:
          return ServerError(kind: .other(tag: tag), message: message ?? tag, raw: error)
        }
      case let .die(defect):
        let text = defect.stringValue ?? defect["message"]?.stringValue ?? "The machine hit an unexpected error."
        return ServerError(kind: .defect, message: text, raw: defect)
      case .interrupt:
        continue
      }
    }
    return ServerError(kind: .interrupted, message: "The request was cancelled.")
  }
}

/// User-facing text for `ProjectWorkspaceError.code`, used when the server sends no `detail`.
public enum ProjectWorkspaceErrorText {
  public static func message(for code: String) -> String {
    switch code {
    case "not_found": "This project no longer exists on that machine."
    case "conflict": "Someone else changed this project. Reload and try again."
    case "paused": "This project is paused. Resume it to send messages."
    case "archived": "This project is archived."
    case "model_required": "Choose a model for the coordinator first."
    case "unsupported_provider": "The coordinator's provider is not available on that machine."
    case "busy": "The coordinator is busy. Try again in a moment."
    case "transferred": "This project moved to another machine."
    case "update_in_progress": "That machine is updating. Try again shortly."
    case "invalid_coordinator": "The coordinator thread is in a bad state on that machine."
    case "invalid": "The project memory name or content is invalid, or the project is at its memory limit."
    case "empty_message": "Enter a message or attach a file first."
    case "invalid_attachments": "These attachments cannot be sent. Attach the files again and retry."
    case "attachment_unavailable": "These uploaded files have expired. Attach them again and retry."
    case "attachment_limit": "The attachments exceed the message limits. Send fewer or smaller files."
    case "invalid_source_thread": "The selected worker is no longer in this project. Choose a current thread."
    case "provider_unavailable": "The coordinator's model can't run on that machine. Choose another coordinator model, or set up its provider there in Settings > Providers."
    case "coordinator_tools_required": "This model can't call tools to coordinate work. Choose a coordinator model with tool support."
    case "operation_failed": "That didn't work on the machine. Reload and try again."
    case "moving": "This project is moving to another machine. Try again when the move finishes."
    default: "The project could not do that (\(code))."
    }
  }
}
