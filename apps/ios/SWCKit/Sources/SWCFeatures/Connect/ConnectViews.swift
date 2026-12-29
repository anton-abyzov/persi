import SwiftUI
import SWCSync
import Weave

/// One button per sign-in method, Sign in with Apple first.
struct ConnectSignInButtons: View {
  let state: ConnectState
  @Environment(AppModel.self) private var model
  @Environment(AppRouter.self) private var router
  @State private var pending: ConnectSignInMethod?

  var body: some View {
    VStack(spacing: WeaveSpacing.s2) {
      ForEach(state.methods) { method in
        WeaveButton(method.title, systemImage: Self.symbol(method), kind: method == .apple ? .primary : .secondary, fullWidth: true, isLoading: pending == method) {
          signIn(method)
        }
        .disabled(pending != nil)
      }
    }
  }

  private func signIn(_ method: ConnectSignInMethod) {
    pending = method
    Task {
      do {
        try await model.engine.connectSignIn(with: method)
      } catch is CancellationError {
      } catch {
        router.showError(error)
      }
      pending = nil
    }
  }

  static func symbol(_ method: ConnectSignInMethod) -> String? {
    switch method {
    case .apple: "apple.logo"
    case .google, .github: "person.crop.circle"
    }
  }
}

/// The account card in Settings.
struct ConnectAccountCard: View {
  let state: ConnectState
  @Environment(AppModel.self) private var model
  @Environment(AppRouter.self) private var router
  @State private var confirmSignOut = false
  @State private var confirmDelete = false
  @State private var deleting = false

  var body: some View {
    Group {
      if let user = state.user {
        GroupedCard(label: "Account", footer: "Every computer signed in to this account appears on this \(DeviceKind.current.generic).", separatorInset: 56) {
          WeaveRow(user.displayName ?? user.email ?? "Signed in", subtitle: user.displayName == nil ? nil : user.email, symbol: "person.crop.circle")
          WeaveRow("Sign out", symbol: "rectangle.portrait.and.arrow.right") { confirmSignOut = true }
          WeaveRow("Delete account", symbol: "trash", isDestructive: true) { confirmDelete = true }
        }
      } else {
        VStack(alignment: .leading, spacing: WeaveSpacing.s2) {
          FieldLabel("Account")
          ConnectSignInButtons(state: state)
          Text(state.wasRemoved ? ConnectState.removedMessage : "Sign in with the same Persi account as on your computers to reach them from anywhere.")
            .font(.weave(.caption))
            .foregroundStyle(Color.weave.muted)
            .padding(.horizontal, WeaveSpacing.s4)
            .fixedSize(horizontal: false, vertical: true)
        }
      }
    }
    // Shown from Clerk's saved user at first; ask the relay now, so a session
    // that ended elsewhere turns into Sign in here instead of "signed in".
    .task(id: state.user?.id) {
      if state.user != nil { await model.engine.connectRefresh() }
    }
    .alert("Sign out?", isPresented: $confirmSignOut) {
      Button("Sign out", role: .destructive) { Task { await model.engine.connectSignOut() } }
      Button("Cancel", role: .cancel) {}
    } message: {
      Text("This \(DeviceKind.current.generic) forgets the computers it reached through your account. Computers you connected with a QR code stay.")
    }
    .alert("Delete your account?", isPresented: $confirmDelete) {
      Button("Delete account", role: .destructive) { deleteAccount() }
      Button("Cancel", role: .cancel) {}
    } message: {
      Text("This permanently deletes your Persi account, unlinks your computers from it and signs you out on every device. Persi keeps running on your computers, and computers you connected with a QR code stay. This can't be undone.")
    }
  }

  private func deleteAccount() {
    deleting = true
    Task {
      do {
        try await model.engine.connectDeleteAccount()
      } catch {
        router.showError(error)
      }
      deleting = false
    }
  }
}

struct StepRow: View {
  let number: Int
  let text: String

  var body: some View {
    HStack(alignment: .firstTextBaseline, spacing: WeaveSpacing.s4) {
      Text("\(number)")
        .font(.weave(.callout, weight: .semibold))
        .foregroundStyle(Color.weave.irisStrong)
        .frame(width: 28, height: 28)
        .background(Color.weave.irisTint, in: Circle())
        .alignmentGuide(.firstTextBaseline) { $0[VerticalAlignment.center] + 5 }
      Text(text)
        .weaveFont(.body)
        .foregroundStyle(Color.weave.ink)
        .fixedSize(horizontal: false, vertical: true)
        .frame(maxWidth: .infinity, alignment: .leading)
    }
    .padding(.horizontal, WeaveSpacing.s4)
    .padding(.vertical, WeaveSpacing.s3 + 2)
    .frame(minHeight: 56)
    .accessibilityElement(children: .ignore)
    .accessibilityLabel("Step \(number): \(text)")
  }
}

extension MachineSummary {
  /// "Offline · checked 5 min ago" for a computer reached through Connect.
  func connectStatusLabel(now: Date = .now) -> String? {
    if needsSignIn { return "Sign in again" }
    guard viaConnect, status == .offline, !isStale else { return nil }
    guard let checkedAt else { return "Offline" }
    return "Offline · checked \(Self.relative(checkedAt, now: now))"
  }

  static func relative(_ date: Date, now: Date = Date()) -> String {
    if now.timeIntervalSince(date) < 60 { return "just now" }
    let formatter = RelativeDateTimeFormatter()
    formatter.unitsStyle = .short
    return formatter.localizedString(for: date, relativeTo: now)
  }
}
