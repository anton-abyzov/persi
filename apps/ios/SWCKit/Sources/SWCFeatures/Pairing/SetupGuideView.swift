import SwiftUI
import SWCSync
import Weave

/// First run: a welcome screen, then the guide that gets Persi onto a
/// computer, connects this phone and shows every computer it can use.
struct SetupGuideView: View {
  @Environment(AppModel.self) private var model
  @Environment(AppRouter.self) private var router
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  var body: some View {
    let step = router.setup.step(hasComputers: !model.machines.isEmpty)
    ZStack {
      switch step {
      case nil: SetupWelcomeView().transition(.asymmetric(insertion: .opacity, removal: leave))
      case .getPersi: GetPersiStep().transition(slide)
      case .connect: ConnectStep().transition(slide)
      case .computers: ComputersStep().transition(slide)
      }
    }
    .animation(reduceMotion ? .easeInOut(duration: 0.15) : .smooth(duration: 0.35), value: step)
    .screenBackground()
  }

  /// The old step is gone before the new one is readable, so their words
  /// never overlap.
  private var leave: AnyTransition { .opacity.animation(.easeOut(duration: 0.1)) }

  private var slide: AnyTransition {
    .asymmetric(insertion: reduceMotion ? .opacity : .opacity.combined(with: .offset(y: 16)), removal: leave)
  }
}

// MARK: Welcome

/// What this phone is for, and one way on.
private struct SetupWelcomeView: View {
  @Environment(AppRouter.self) private var router
  @Environment(AppModel.self) private var model
  @Environment(\.sampleData) private var sampleData
  @Environment(\.verticalSizeClass) private var verticalSizeClass

  @Environment(\.dynamicTypeSize) private var dynamicTypeSize

  /// Landscape phones and the largest text sizes leave no room for a pinned
  /// bar: it would cover the words, so the actions scroll with them instead.
  private var isShort: Bool { verticalSizeClass == .compact || dynamicTypeSize.isAccessibilitySize }

  var body: some View {
    ScrollView {
      VStack(spacing: WeaveSpacing.s6) {
        ComputersPicture()
          .padding(.top, isShort ? WeaveSpacing.s4 : WeaveSpacing.s8 + WeaveSpacing.s4)
        VStack(spacing: WeaveSpacing.s3) {
          Text("All your computers,\non your \(DeviceKind.current.generic)")
            .weaveFont(.display)
            .dynamicTypeSize(...DynamicTypeSize.xxxLarge)
            .foregroundStyle(Color.weave.ink)
            .accessibilityAddTraits(.isHeader)
          Text("Connect one computer or several. Then talk to Persi, follow your projects and answer approvals from here.")
            .weaveFont(.body)
            .foregroundStyle(Color.weave.muted)
        }
        if model.connect?.wasRemoved == true {
          Text(ConnectState.removedMessage)
            .weaveFont(.callout)
            .foregroundStyle(Color.weave.ink)
        }
        if isShort { actions }
        DeviceChatButton()
        VStack(spacing: WeaveSpacing.s1) {
          Text("One SI for all your work.")
          Text("SI is short for super intelligence: the models you already use, working as one.")
        }
        .weaveFont(.footnote)
        .foregroundStyle(Color.weave.muted)
      }
      .multilineTextAlignment(.center)
      .fixedSize(horizontal: false, vertical: true)
      .setupColumn()
    }
    .edgeBar(.bottom) {
      if !isShort { actions.setupBar() }
    }
  }

  private var actions: some View {
    VStack(spacing: WeaveSpacing.s1) {
      WeaveButton("Connect your computers", fullWidth: true) { router.setup.go(to: .connect) }
        .accessibilityIdentifier("setup.start")
      WeaveButton("Persi isn't on my computer yet", kind: .ghost, fullWidth: true) { router.setup.go(to: .getPersi) }
        .accessibilityIdentifier("setup.get-persi")
      if !sampleData.isActive {
        WeaveButton("Explore with sample data", kind: .ghost, fullWidth: true) { sampleData.enter() }
          .accessibilityHint("Shows the app with made-up computers and projects")
      }
    }
  }
}

/// One phone joined to three computers.
private struct ComputersPicture: View {
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @State private var drawn = false

  private static let size = CGSize(width: 264, height: 172)
  private static let tile: CGFloat = 60
  private static let symbols = ["laptopcomputer", "desktopcomputer", "server.rack"]

  var body: some View {
    ZStack(alignment: .topLeading) {
      ForEach(Self.symbols.indices, id: \.self) { index in
        Wire(from: center(index), to: phone)
          .trim(from: 0, to: drawn ? 1 : 0)
          .stroke(Color.weave.iris.opacity(0.45), style: StrokeStyle(lineWidth: 2, lineCap: .round))
      }
      ForEach(Self.symbols.indices, id: \.self) { index in
        Image(systemName: Self.symbols[index])
          .font(.system(size: 26))
          .foregroundStyle(Color.weave.ink)
          .frame(width: Self.tile, height: Self.tile)
          .background(Color.weave.panel, in: RoundedRectangle(cornerRadius: WeaveRadius.lg, style: .continuous))
          .overlay(RoundedRectangle(cornerRadius: WeaveRadius.lg, style: .continuous).strokeBorder(Color.weave.line, lineWidth: 1))
          .position(center(index))
      }
      Image(systemName: "iphone")
        .font(.system(size: 30))
        .foregroundStyle(Color.weave.onIris)
        .frame(width: Self.tile, height: Self.tile)
        .background(Color.weave.iris, in: Circle())
        .position(phone)
    }
    .frame(width: Self.size.width, height: Self.size.height)
    .onAppear {
      if reduceMotion { drawn = true } else { withAnimation(.easeOut(duration: 0.7).delay(0.15)) { drawn = true } }
    }
    .accessibilityHidden(true)
  }

  private var phone: CGPoint { CGPoint(x: Self.size.width / 2, y: Self.size.height - Self.tile / 2) }

  private func center(_ index: Int) -> CGPoint {
    let first = Self.tile / 2 + 1
    return CGPoint(x: first + CGFloat(index) * (Self.size.width / 2 - first), y: first)
  }

  private nonisolated struct Wire: Shape {
    let from: CGPoint
    let to: CGPoint

    func path(in rect: CGRect) -> Path {
      var path = Path()
      path.move(to: to)
      let middle = (from.y + to.y) / 2
      path.addCurve(to: from, control1: CGPoint(x: to.x, y: middle), control2: CGPoint(x: from.x, y: middle))
      return path
    }
  }
}

// MARK: Step 1

/// Persi has to be on a computer first: where to get it, and a way to send
/// the link there.
private struct GetPersiStep: View {
  @Environment(AppRouter.self) private var router

  var body: some View {
    SetupScreen(step: .getPersi, title: "Get Persi on your computer", message: "Persi runs on your Mac, Windows PC or Linux machine. Do this on each computer you want to use from here.") {
      StepList(steps: [
        "On the computer, open persi.dev/download.",
        "Install Persi and open it.",
      ])
      ShareLink(item: AddDeviceView.url(.computer)) {
        Label("Send the link to my computer", systemImage: "square.and.arrow.up")
          .font(.weave(.headline, weight: .semibold))
          .foregroundStyle(Color.weave.ink)
          .multilineTextAlignment(.center)
          .padding(.horizontal, WeaveSpacing.s4)
          .frame(maxWidth: .infinity, minHeight: 50)
          .background(Color.weave.panel, in: Capsule())
          .overlay(Capsule().strokeBorder(Color.weave.control, lineWidth: 1))
          .contentShape(Capsule())
      }
      .buttonStyle(PressableStyle())
      .accessibilityIdentifier("setup.share")
    } bar: {
      WeaveButton("Persi is installed", fullWidth: true) { router.setup.go(to: .connect) }
        .accessibilityIdentifier("setup.installed")
    }
  }
}

// MARK: Step 2

/// The two ways to connect: the account, which brings every computer signed
/// in to it, or one computer's QR code.
private struct ConnectStep: View {
  @Environment(AppModel.self) private var model

  var body: some View {
    if let connect = model.connect {
      if let user = connect.user {
        waiting(connect, account: user.email ?? user.displayName)
      } else {
        SetupScreen(step: .connect, title: "Connect your computers", message: "Sign in with the account you use in Persi on your computers.") {
          ConnectWays(state: connect)
        } bar: {
          EmptyView()
        }
      }
    } else {
      SetupScreen(step: .connect, title: "Connect a computer", message: "Scan the QR code it shows. You can add more computers afterwards.") {
        QRConnectForm()
      } bar: {
        EmptyView()
      }
    }
  }

  private func waiting(_ connect: ConnectState, account: String?) -> some View {
    SetupScreen(step: .connect, title: "Looking for your computers", message: "Signed in\(account.map { " as \($0)" } ?? ""). Do this on each computer, and it appears here by itself.") {
      StepList(steps: [
        "Open Persi on the computer.",
        "Open the account button at the bottom of the sidebar and sign in\(account.map { " as \($0)" } ?? " with the same account").",
        "In Settings > Machines, turn on Persi remote access if it is off.",
      ])
      HStack(spacing: WeaveSpacing.s2) {
        ProgressView().controlSize(.small)
        Text(connect.lastError ?? "Waiting for your first computer")
          .weaveFont(.callout)
          .foregroundStyle(Color.weave.muted)
      }
      .frame(maxWidth: .infinity)
      .accessibilityElement(children: .combine)
      .accessibilityIdentifier("setup.waiting")
      ScanRow()
      WrongAccountButton()
    } bar: {
      EmptyView()
    }
    .modifier(LooksForComputers())
  }
}

/// Asks the account for new computers while this screen is up and the app is
/// in front, and less often while the account cannot be reached.
struct LooksForComputers: ViewModifier {
  @Environment(AppModel.self) private var model
  @Environment(\.scenePhase) private var scenePhase

  func body(content: Content) -> some View {
    // Signing in on this screen starts the checks, as coming back to the app does.
    let account = scenePhase == .active ? model.connect?.user : nil
    content.task(id: account) {
      guard account != nil else { return }
      var failures = 0
      while !Task.isCancelled {
        do { try await Task.sleep(for: .seconds(ComputerWatch.pause(afterFailures: failures))) } catch { return }
        await model.engine.connectRefresh()
        failures = model.connect?.lastError == nil ? 0 : failures + 1
      }
    }
  }
}

/// An account with no computers is often the wrong one, such as Apple's
/// hidden address instead of the Google account on the computer.
private struct WrongAccountButton: View {
  @Environment(AppModel.self) private var model
  @State private var leaving = false

  var body: some View {
    WeaveButton("Use another account", kind: .ghost, fullWidth: true, isLoading: leaving) {
      leaving = true
      Task {
        await model.engine.connectSignOut()
        leaving = false
      }
    }
  }
}

/// Sign-in first, the QR code second.
struct ConnectWays: View {
  let state: ConnectState

  var body: some View {
    VStack(alignment: .leading, spacing: WeaveSpacing.s3) {
      Label("Brings all your computers at once, from anywhere", systemImage: "checkmark.circle.fill")
        .weaveFont(.callout)
        .foregroundStyle(Color.weave.ink)
      if state.wasRemoved {
        Text(ConnectState.removedMessage).weaveFont(.callout).foregroundStyle(Color.weave.muted)
      }
      ConnectSignInButtons(state: state)
      if let error = state.lastError {
        Text(error).weaveFont(.caption).foregroundStyle(Color.weave.fail)
      }
    }
    .fixedSize(horizontal: false, vertical: true)
    ScanRow()
  }
}

/// The way without an account. It opens the camera at once.
struct ScanRow: View {
  @Environment(StackNavigator.self) private var nav
  @Environment(AppRouter.self) private var router
  @Environment(AppModel.self) private var model

  var body: some View {
    GroupedCard(label: model.connect?.user == nil ? "No account?" : "Without the account", footer: "Connects one computer, on the same Wi-Fi or Tailscale network.") {
      WeaveRow("Scan QR code", subtitle: "Shown by Persi on that computer", symbol: "qrcode.viewfinder", showsChevron: true) {
        router.scansOnArrival = true
        nav.push(.pair)
      }
      .accessibilityIdentifier("connect.scan")
    }
  }
}

// MARK: Step 3

/// Every computer this phone can use, how to add the next, and the way in.
private struct ComputersStep: View {
  @Environment(AppModel.self) private var model
  @Environment(AppRouter.self) private var router
  @Environment(StackNavigator.self) private var nav

  private var anyOnline: Bool { model.machines.contains { $0.status.isOnline } }

  var body: some View {
    SetupScreen(step: .computers, title: anyOnline ? "You're connected" : "Almost there", message: "Switch between your computers at any time. Add as many as you like.") {
      GroupedCard(label: ComputerWords.summary(of: model.machines), separatorInset: 56) {
        ForEach(model.machines) { ComputerRow(machine: $0) }
        WeaveRow(ComputerWords.addTitle(hasComputers: true), symbol: "plus", showsChevron: true) {
          nav.push(model.connect == nil ? .pair : .addDevice)
        }
        .accessibilityIdentifier("setup.add")
      }
    } bar: {
      WeaveButton(anyOnline ? "Start using Persi" : "Continue without waiting", kind: anyOnline ? .primary : .secondary, fullWidth: true) { router.setup.finish() }
        .accessibilityIdentifier("setup.finish")
    }
    .modifier(LooksForComputers())
  }
}

/// A computer in the guide: its state, and its approval code while it waits.
private struct ComputerRow: View {
  let machine: MachineSummary

  private var code: String? { machine.status.isOnline || machine.isDisconnected ? nil : machine.deviceApprovalCode }

  var body: some View {
    VStack(alignment: .leading, spacing: 0) {
      WeaveRow(machine.displayName, subtitle: machine.statusLabel) {
        MachineBadge(status: machine.displayStatus, size: 18).frame(width: 28).accessibilityHidden(true)
      } trailing: {
        if machine.status.isOnline {
          Image(systemName: "checkmark.circle.fill").foregroundStyle(Color.weave.pass).accessibilityHidden(true)
        }
      }
      if let code { approval(code) }
    }
  }

  private func approval(_ code: String) -> some View {
    VStack(alignment: .leading, spacing: WeaveSpacing.s2) {
      Text(machine.approvalReachable ? "Type this approval code in Persi on \(machine.displayName):" : machine.approvalUnreachableNote)
        .weaveFont(.callout)
        .foregroundStyle(Color.weave.muted)
        .fixedSize(horizontal: false, vertical: true)
      Button { WeaveClipboard.copyAnnounced(code) } label: {
        HStack(spacing: WeaveSpacing.s2) {
          Text(code).font(Font.weave(.title).monospaced()).tracking(3)
          Image(systemName: "doc.on.doc").font(.weave(.callout)).foregroundStyle(Color.weave.muted)
        }
        .foregroundStyle(Color.weave.ink)
        .frame(minHeight: WeaveSize.minTap)
        .contentShape(Rectangle())
      }
      .buttonStyle(.plain)
      .accessibilityLabel("Approval code \(code.map(String.init).joined(separator: " ")). Copy")
      .accessibilityIdentifier("setup.code.\(machine.id)")
    }
    .padding(.leading, 56)
    .padding(.trailing, WeaveSpacing.s4)
    .padding(.bottom, WeaveSpacing.s3)
  }
}

// MARK: Frame

/// A step of the guide: Back, where the person is, a title, the step itself
/// and its one filled button.
private struct SetupScreen<Content: View, Bar: View>: View {
  let step: SetupStep
  let title: String
  let message: String
  @ViewBuilder let content: Content
  @ViewBuilder let bar: Bar
  @Environment(AppRouter.self) private var router

  var body: some View {
    ScrollView {
      VStack(alignment: .leading, spacing: WeaveSpacing.s6) {
        VStack(alignment: .leading, spacing: WeaveSpacing.s2) {
          Text(title)
            .weaveFont(.display)
            .dynamicTypeSize(...DynamicTypeSize.accessibility2)
            .foregroundStyle(Color.weave.ink)
            .accessibilityAddTraits(.isHeader)
          Text(message)
            .weaveFont(.body)
            .foregroundStyle(Color.weave.muted)
        }
        .fixedSize(horizontal: false, vertical: true)
        content
      }
      .padding(.top, WeaveSpacing.s4)
      .setupColumn()
    }
    .scrollDismissesKeyboard(.interactively)
    .edgeBar(.bottom) { if Bar.self != EmptyView.self { bar.setupBar() } }
    .screenChrome {
      ScreenHeader {
        // With a computer connected there is nothing to go back to.
        if step != .computers {
          WeaveIconButton("chevron.left", label: "Back") { router.setup.back() }
        }
      } center: {
        SetupProgress(step: step)
      } trailing: {
        EmptyView()
      }
    }
  }
}

/// Three bars, filled up to the current step, over its name.
private struct SetupProgress: View {
  let step: SetupStep

  var body: some View {
    VStack(spacing: WeaveSpacing.s2) {
      HStack(spacing: WeaveSpacing.s1) {
        ForEach(SetupStep.allCases, id: \.self) { each in
          Capsule()
            .fill(each.rawValue <= step.rawValue ? Color.weave.iris : Color.weave.line)
            .frame(width: 28, height: 4)
        }
      }
      Text(step.name)
        .font(.weave(.footnote, weight: .semibold))
        .foregroundStyle(Color.weave.muted)
        .lineLimit(1)
    }
    .accessibilityElement(children: .ignore)
    .accessibilityLabel("Step \(step.rawValue) of \(SetupStep.allCases.count): \(step.name)")
  }
}

/// Numbered steps in one card.
struct StepList: View {
  let steps: [String]

  var body: some View {
    VStack(alignment: .leading, spacing: 0) {
      ForEach(Array(steps.enumerated()), id: \.offset) { index, step in
        if index > 0 { WeaveDivider(leadingInset: 60) }
        StepRow(number: index + 1, text: step)
      }
    }
    .weavePanel(in: RoundedRectangle(cornerRadius: WeaveRadius.card, style: .continuous))
  }
}

extension View {
  /// The guide's readable column, centred on wide screens.
  fileprivate func setupColumn() -> some View {
    padding(.horizontal, WeaveSpacing.gutter)
      .padding(.bottom, WeaveSpacing.s8)
      .frame(maxWidth: 560)
      .frame(maxWidth: .infinity)
  }

  fileprivate func setupBar() -> some View {
    padding(.horizontal, WeaveSpacing.gutter)
      .padding(.vertical, WeaveSpacing.s3)
      .frame(maxWidth: 560)
      .frame(maxWidth: .infinity)
  }
}
