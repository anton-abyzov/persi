import Foundation

// The parts of a thread shell the desktop's status engine reads that the list
// rows did not: the delivery receipt summary and the pull request watches.
// Every field is lenient, so a server older or newer than this build still
// decodes the thread; a summary that cannot be read is left out.

/// The bounded shell summary of a thread's latest delivery receipt
/// (`ThreadLifecycleSummary` in the contracts). Times stay strings: the
/// client checks them against its own clock.
public struct ThreadLifecycleSummary: Codable, Hashable, Sendable {
  public struct Obligation: Codable, Hashable, Sendable {
    /// `review`, `user_action`, `stopped`, `unknown` or a kind from a newer server.
    public var kind: String
    public var reason: String
    public var owner: String
    public var nextEvent: String
    public var needsUserOutput: Bool

    public init(kind: String, reason: String, owner: String, nextEvent: String, needsUserOutput: Bool = false) {
      self.kind = kind
      self.reason = reason
      self.owner = owner
      self.nextEvent = nextEvent
      self.needsUserOutput = needsUserOutput
    }

    enum CodingKeys: String, CodingKey { case kind, reason, owner, nextEvent, needsUserOutput }

    public init(from decoder: Decoder) throws {
      let c = try decoder.container(keyedBy: CodingKeys.self)
      kind = try c.decodeIfPresent(String.self, forKey: .kind) ?? "unknown"
      reason = try c.decodeIfPresent(String.self, forKey: .reason) ?? ""
      owner = try c.decodeIfPresent(String.self, forKey: .owner) ?? ""
      nextEvent = try c.decodeIfPresent(String.self, forKey: .nextEvent) ?? ""
      needsUserOutput = (try? c.decodeIfPresent(Bool.self, forKey: .needsUserOutput)) ?? false
    }
  }

  public struct PendingGate: Codable, Hashable, Sendable {
    /// `push`, `merge`, `deployment`, `deliverable` or `verification`.
    public var gate: String
    public var reason: String

    public init(gate: String, reason: String) {
      self.gate = gate
      self.reason = reason
    }
  }

  public var runId: String
  public var acceptanceRevision: String
  public var threadLifecycleRevision: String?
  public var requestedAt: String
  public var recordedAt: String
  public var validUntil: String
  public var scope: String
  public var reportedBy: String
  public var pendingGates: [PendingGate]
  public var obligations: [Obligation]
  public var obligationCount: Int
  public var goalObligations: [Obligation]
  public var goalObligationCount: Int
  public var scopedDeploymentExempt: Bool?

  enum CodingKeys: String, CodingKey {
    case runId, acceptanceRevision, threadLifecycleRevision, requestedAt, recordedAt, validUntil, scope, reportedBy
    case pendingGates, obligations, obligationCount, goalObligations, goalObligationCount, scopedDeploymentExempt
  }

  public init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    runId = try c.decode(String.self, forKey: .runId)
    acceptanceRevision = try c.decode(String.self, forKey: .acceptanceRevision)
    threadLifecycleRevision = try? c.decodeIfPresent(String.self, forKey: .threadLifecycleRevision)
    requestedAt = try c.decode(String.self, forKey: .requestedAt)
    recordedAt = try c.decode(String.self, forKey: .recordedAt)
    validUntil = try c.decode(String.self, forKey: .validUntil)
    scope = try c.decodeIfPresent(String.self, forKey: .scope) ?? ""
    reportedBy = try c.decodeIfPresent(String.self, forKey: .reportedBy) ?? ""
    pendingGates = try c.decodeLossyArray(PendingGate.self, forKey: .pendingGates)
    obligations = try c.decodeLossyArray(Obligation.self, forKey: .obligations)
    obligationCount = (try? c.decodeIfPresent(Int.self, forKey: .obligationCount)) ?? obligations.count
    goalObligations = try c.decodeLossyArray(Obligation.self, forKey: .goalObligations)
    goalObligationCount = (try? c.decodeIfPresent(Int.self, forKey: .goalObligationCount)) ?? goalObligations.count
    scopedDeploymentExempt = try? c.decodeIfPresent(Bool.self, forKey: .scopedDeploymentExempt)
  }
}

/// One pull request link on a thread, with only what status needs: its
/// number, whether its last snapshot is open, and whether Persi watches it.
public struct ThreadPullRequestLink: Hashable, Sendable {
  public var number: Int
  public var host: String?
  public var repository: String?
  public var url: String?
  /// False for a link never synced; the desktop then treats it as open.
  public var hasSnapshot: Bool
  /// `open`, `closed`, `merged`, or a state from a newer server; nil without a snapshot.
  public var snapshotState: String?
  /// Persi watches its checks and review.
  public var watched: Bool

  public init(number: Int, host: String? = nil, repository: String? = nil, url: String? = nil, hasSnapshot: Bool, snapshotState: String? = nil, watched: Bool) {
    self.number = number
    self.host = host
    self.repository = repository
    self.url = url
    self.hasSnapshot = hasSnapshot
    self.snapshotState = snapshotState
    self.watched = watched
  }

  /// Unsynced links count as open, as on the desktop.
  public var isOpen: Bool { !hasSnapshot || snapshotState == "open" }

  /// Reads one raw link; nil when it carries no number.
  public init?(_ raw: JSONValue) {
    guard case let .object(fields) = raw, let number = fields["number"]?.intValue else { return nil }
    self.number = number
    host = fields["host"]?.stringValue
    repository = fields["repository"]?.stringValue
    url = fields["url"]?.stringValue
    let snapshot = fields["snapshot"]
    hasSnapshot = snapshot.map { !$0.isNull } ?? false
    snapshotState = snapshot?["state"]?.stringValue
    watched = fields["watch"].map { !$0.isNull } ?? false
  }
}

extension ThreadShell {
  /// The thread's pull request links, read from the raw list. A link this
  /// build cannot read is skipped, never fails the thread.
  public var pullRequestLinks: [ThreadPullRequestLink] {
    (pullRequests ?? []).compactMap(ThreadPullRequestLink.init)
  }
}
