import ClerkKit
import Foundation
import os
import SWCSync
import SWCTransport

/// The Persi account, kept by the Clerk SDK. Clerk stores its session
/// in the Keychain; this class never saves a token itself.
final class ClerkConnectAccount: ConnectAccount {
  private static let signposter = OSSignposter(subsystem: "com.specwithcode.ios", category: "startup")
  let config: ConnectConfig

  init(config: ConnectConfig) {
    self.config = config
    // The account allows one callback, the store app's. The system hands it back to whichever
    // build started the sign-in, so a dev build signs in the same way without its own entry.
    let scheme = "com.specwithcode.ios"
    Clerk.configure(
      publishableKey: config.publishableKey,
      options: .init(redirectConfig: .init(redirectUrl: "\(scheme)://callback", callbackUrlScheme: scheme))
    )
  }

  func load() async {
    // Clerk restores a saved session in the background after `configure`.
    // Return as soon as a cached session is available or Clerk finishes loading,
    // polling at tighter intervals initially to minimize cold-start delay.
    let state = Self.signposter.beginInterval("ClerkRestore")
    defer { Self.signposter.endInterval("ClerkRestore", state) }
    var elapsedMs = 0
    while !isRestored && elapsedMs < 10_000 {
      let stepMs = elapsedMs < 300 ? 15 : (elapsedMs < 1_300 ? 50 : 100)
      try? await Task.sleep(for: .milliseconds(stepMs))
      elapsedMs += stepMs
    }
  }

  var isRestored: Bool { Clerk.shared.session != nil || Clerk.shared.isLoaded }

  var currentUser: ConnectUser? {
    guard Clerk.shared.session != nil, let user = Clerk.shared.user else { return nil }
    let name = [user.firstName, user.lastName].compactMap { $0 }.joined(separator: " ")
    return ConnectUser(id: user.id, displayName: name.isEmpty ? nil : name, email: user.primaryEmailAddress?.emailAddress)
  }

  func signIn(with method: ConnectSignInMethod) async throws {
    switch method {
    case .apple: try await Clerk.shared.auth.signInWithApple()
    case .google: try await Clerk.shared.auth.signInWithOAuth(provider: .google)
    case .github: try await Clerk.shared.auth.signInWithOAuth(provider: .github)
    }
    if currentUser == nil { throw ClerkConnectError.incomplete }
  }

  func signOut() async throws {
    do {
      try await Clerk.shared.auth.signOut()
    } catch {
      // After the relay deleted the user, Clerk has already ended the
      // session; reloading the client drops it here as well.
      _ = try await Clerk.shared.refreshClient()
      if Clerk.shared.session != nil { throw error }
    }
  }

  func confirmSessionEnded() async -> Bool {
    // A local nil session or a relay refusal is only a guess: Clerk's own
    // servers decide. Unreachable means not confirmed.
    do {
      _ = try await Clerk.shared.refreshClient()
    } catch {
      return false
    }
    return Clerk.shared.session == nil
  }

  func sessionToken(refresh: Bool) async throws -> String? {
    guard let session = Clerk.shared.session else { return nil }
    let token = try await session.getToken(.init(template: config.jwtTemplate, skipCache: refresh))
    // Asked again: the session may have ended while Clerk answered.
    return try ConnectSessionToken.checked(token, holdsSession: Clerk.shared.session != nil)
  }
}

enum ClerkConnectError: LocalizedError {
  case incomplete

  var errorDescription: String? {
    "Sign-in didn't finish. Try again, or sign in with another method."
  }
}
