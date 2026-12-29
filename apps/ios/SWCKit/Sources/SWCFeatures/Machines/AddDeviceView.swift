import SwiftUI
import SWCSync
import Weave

/// "Add another computer": the account, which brings computers by itself, or
/// one computer's QR code. Below them, how another phone gets the same
/// computers. The new one shows up here without anything else to press.
struct AddDeviceView: View {
  enum Kind: Hashable { case phone, computer }

  @Environment(AppModel.self) private var model
  @Environment(AppRouter.self) private var router
  @Environment(StackNavigator.self) private var nav

  var body: some View {
    ScrollView {
      VStack(alignment: .leading, spacing: WeaveSpacing.s6) {
        if let account = Self.account(model.connect) {
          card(.computer, account: account)
        } else if let connect = model.connect {
          VStack(alignment: .leading, spacing: WeaveSpacing.s4) {
            Text("Sign in with the account you use in Persi on your computers.")
              .weaveFont(.body)
              .foregroundStyle(Color.weave.muted)
              .fixedSize(horizontal: false, vertical: true)
            ConnectWays(state: connect)
          }
        }
        if let account = Self.account(model.connect) {
          ScanRow()
          card(.phone, account: account)
        } else if model.connect == nil {
          ScanRow()
        }
      }
      .readableWidth(WeaveSize.readableForm)
      .padding(.horizontal, WeaveSpacing.gutter)
      .padding(.top, WeaveSpacing.s4)
      .padding(.bottom, WeaveSpacing.s8)
      .frame(maxWidth: 560)
      .frame(maxWidth: .infinity)
    }
    .modifier(LooksForComputers())
    // The new computer arrived: say which, and go back to the list it is on.
    // The QR screen above this one says so itself.
    .onChange(of: model.machines.map(\.id)) { before, now in
      guard nav.path.last == .addDevice, let id = now.first(where: { !before.contains($0) }), let machine = model.machine(id) else { return }
      router.toast = WeaveToastMessage("Added \(machine.displayName)", kind: .pass)
      nav.leaveConnecting()
    }
    .screenChrome {
      ScreenHeader {
        BackButton()
      } center: {
        HeaderTitle(title: ComputerWords.addTitle(hasComputers: !model.machines.isEmpty))
      } trailing: {
        EmptyView()
      }
    }
  }

  private func card(_ kind: Kind, account: String) -> some View {
    GroupedCard(label: Self.label(kind), footer: Self.footer(kind)) {
      ForEach(Array(Self.steps(kind, account: account).enumerated()), id: \.offset) { index, step in
        WeaveRow(step, symbol: "\(index + 1).circle")
      }
      ShareLink(item: Self.url(kind)) {
        WeaveRow("Send the link", subtitle: Self.shownLink(kind), symbol: "square.and.arrow.up")
      }
      .accessibilityIdentifier(kind == .computer ? "add-device.share" : "add-device.share-phone")
    }
  }

  /// The Persi account this phone is signed in to, if any.
  static func account(_ connect: ConnectState?) -> String? {
    guard let connect, connect.isSignedIn, let user = connect.user else { return nil }
    return user.email ?? user.displayName
  }

  static func url(_ kind: Kind) -> URL {
    switch kind {
    // Opens the right store on either phone; persi.dev has no such page yet.
    case .phone: URL(string: "https://specwithcode.com/get")!
    case .computer: URL(string: "https://persi.dev/download")!
    }
  }

  static func shownLink(_ kind: Kind) -> String {
    kind == .phone ? "A download link for the other phone" : "persi.dev/download"
  }

  static func label(_ kind: Kind) -> String {
    kind == .phone ? "Use another phone too" : "On the new computer"
  }

  static func steps(_ kind: Kind, account: String) -> [String] {
    switch kind {
    case .phone:
      ["Get Persi on the other phone from the link below.",
       "Sign in as \(account).",
       "The same computers appear there by themselves."]
    case .computer:
      ["Open persi.dev/download and install Persi.",
       "Sign in as \(account).",
       "In Settings > Machines there, turn on Persi remote access if it is off. It appears here by itself."]
    }
  }

  static func footer(_ kind: Kind) -> String {
    kind == .phone ? "The link opens the right store for that phone." : "Mac, Windows or Linux. A new computer may ask for a short approval code once."
  }
}
