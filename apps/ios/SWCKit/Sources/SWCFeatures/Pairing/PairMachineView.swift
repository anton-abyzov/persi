import Combine
import SwiftUI
import SWCSync
import Weave

/// Connects a computer from its QR code or the link behind it.
struct PairMachineView: View {
  /// Set for "Connect again": the link must belong to this machine.
  var expectedMachineId: String?

  @Environment(AppModel.self) private var model

  private var message: String {
    if let id = expectedMachineId, let machine = model.machine(id) {
      return "Use a new QR code from \(machine.displayName). This \(DeviceKind.current.generic) must be on the same Wi-Fi or Tailscale network."
    }
    return "This \(DeviceKind.current.generic) must be on the same Wi-Fi or Tailscale network as the computer."
  }

  var body: some View {
    ScrollView {
      VStack(alignment: .leading, spacing: WeaveSpacing.s6) {
        Text(message)
          .weaveFont(.callout)
          .foregroundStyle(Color.weave.muted)
          .fixedSize(horizontal: false, vertical: true)
          .padding(.horizontal, WeaveSpacing.s4)
        QRConnectForm(expectedMachineId: expectedMachineId)
      }
      .readableWidth(WeaveSize.readableForm)
      .padding(.horizontal, WeaveSpacing.gutter)
      .padding(.top, WeaveSpacing.s4)
      .padding(.bottom, WeaveSpacing.s8)
      .frame(maxWidth: 560)
      .frame(maxWidth: .infinity)
    }
    .scrollDismissesKeyboard(.interactively)
    .screenChrome {
      ScreenHeader {
        BackButton()
      } center: {
        HeaderTitle(title: expectedMachineId == nil ? ComputerWords.addTitle(hasComputers: !model.machines.isEmpty) : "Connect again")
      } trailing: {
        EmptyView()
      }
    }
  }
}

/// Where the QR code is, the camera, and a field for the same thing as a link.
struct QRConnectForm: View {
  var expectedMachineId: String?

  @Environment(AppModel.self) private var model
  @Environment(AppRouter.self) private var router
  @Environment(StackNavigator.self) private var nav
  @Environment(\.sampleData) private var sampleData
  @Environment(\.openURL) private var openURL

  @State private var link = ""
  @State private var connecting = false
  @State private var error: String?
  @State private var scanning = false
  @State private var cameraOff = false
  @State private var canPaste = WeaveClipboard.hasText

  private var trimmed: String { link.trimmingCharacters(in: .whitespacesAndNewlines) }

  /// The desktop app's own labels, in the order the person meets them.
  static var steps: [String] { [
    "On the computer, open Persi and go to Settings > Machines.",
    "Press Add a device or machine, choose A phone, then Show QR code.",
    "Scan the QR code with this \(DeviceKind.current.generic).",
  ] }

  var body: some View {
    VStack(alignment: .leading, spacing: WeaveSpacing.s6) {
      if sampleData.isActive {
        Banner("Exit sample data to connect your own computer.", title: "This is sample data", kind: .info, actionTitle: "Exit sample data") {
          sampleData.exit()
        }
      }

      StepList(steps: Self.steps)

      if QRScanner.isSupported {
        WeaveButton("Scan QR code", systemImage: "qrcode.viewfinder", kind: trimmed.isEmpty ? .primary : .secondary, fullWidth: true, action: scan)
          .disabled(connecting || sampleData.isActive)
      }
      if cameraOff {
        Banner("Persi can't use the camera. Allow it in Settings, or paste the connection link below.", title: "Camera is off", kind: .warn, actionTitle: "Open Settings") {
          #if os(iOS)
          if let url = URL(string: UIApplication.openSettingsURLString) { openURL(url) }
          #endif
        }
      }

      WeaveTextField("https://…#token=…", text: $link, label: "Connection link", onSubmit: connect) {
        EmptyView()
      } trailing: {
        fieldAccessory
      }
      .linkInput()
      .disabled(connecting)

      if let error {
        Banner(error, title: "Couldn't connect", kind: .fail)
      }

      WeaveButton(connecting ? "Connecting" : "Connect", kind: trimmed.isEmpty && QRScanner.isSupported ? .secondary : .primary, fullWidth: true, isLoading: connecting, action: connect)
        .disabled(trimmed.isEmpty || sampleData.isActive)
    }
    .onReceive(clipboardChanges) { _ in canPaste = WeaveClipboard.hasText }
    .onAppear {
      canPaste = WeaveClipboard.hasText
      let scans = router.scansOnArrival
      router.scansOnArrival = false
      if let prefill = router.pairPrefill {
        link = prefill
        router.pairPrefill = nil
      } else if scans, QRScanner.isSupported, !sampleData.isActive {
        scan()
      }
    }
    .onChange(of: router.pairPrefill) { _, prefill in
      guard let prefill else { return }
      link = prefill
      router.pairPrefill = nil
    }
    .sheet(isPresented: $scanning) {
      QRScannerSheet { code in
        scanning = false
        link = code
        connect()
      }
      .weaveTheme(appearance: (router.appearanceOverride ?? model.appearance).rawValue)
      .presentationSizing(.page)
    }
  }

  /// The system asks for the camera the first time; after a no, only
  /// Settings can turn it on.
  private func scan() {
    Task {
      let allowed = await QRScanner.requestAccess()
      cameraOff = !allowed
      scanning = allowed
    }
  }

  /// Clear while there is a link; otherwise paste, shown only when the
  /// clipboard holds text so the button is never a dead control.
  @ViewBuilder private var fieldAccessory: some View {
    if !link.isEmpty {
      Button {
        link = ""
        error = nil
      } label: {
        Image(systemName: "xmark.circle.fill")
          .font(.system(size: 18))
          .foregroundStyle(Color.weave.control)
          .frame(width: WeaveSize.minTap, height: WeaveSize.minTap)
          .contentShape(Rectangle())
      }
      .buttonStyle(.plain)
      .accessibilityLabel("Clear link")
    } else if canPaste {
      PasteButton(payloadType: String.self) { values in
        Task { @MainActor in
          if let value = values.first?.trimmingCharacters(in: .whitespacesAndNewlines), !value.isEmpty {
            link = value
            error = nil
          }
        }
      }
      .labelStyle(.titleOnly)
      .buttonBorderShape(.capsule)
      .tint(Color.weave.iris)
      // The system draws a white label, so both themes use the deeper light
      // iris to keep it readable.
      .environment(\.colorScheme, .light)
    }
  }

  private var clipboardChanges: some Publisher<Notification, Never> {
    Publishers.MergeMany(WeaveClipboard.changeNotifications.map { NotificationCenter.default.publisher(for: $0) })
  }

  private func connect() {
    let value = trimmed
    guard !value.isEmpty, !connecting else { return }
    connecting = true
    error = nil
    let startedGuide = router.setup.connecting(hasComputers: !model.machines.isEmpty)
    Task {
      do {
        let machine = try await model.engine.pair(link: value, expectedEnvironmentId: expectedMachineId)
        router.toast = WeaveToastMessage("Connected to \(machine.displayName)", kind: .pass)
        nav.leaveConnecting()
      } catch {
        if startedGuide { router.setup.finish() }
        self.error = error.localizedDescription
      }
      connecting = false
    }
  }
}

/// Full-height camera view that reads one QR code.
private struct QRScannerSheet: View {
  let onCode: (String) -> Void
  @Environment(\.dismiss) private var dismiss

  var body: some View {
    ZStack(alignment: .bottom) {
      QRScanner(onCode: onCode)
        .ignoresSafeArea()
        .accessibilityLabel("Camera")
      Text("Point the camera at the QR code in Persi on your computer.")
        .weaveFont(.callout)
        .foregroundStyle(Color.weave.ink)
        .multilineTextAlignment(.center)
        .frame(maxWidth: WeaveSize.readableMessage)
        .padding(.horizontal, WeaveSpacing.s4)
        .padding(.vertical, WeaveSpacing.s3)
        .weaveGlass(in: RoundedRectangle(cornerRadius: WeaveRadius.lg, style: .continuous))
        .padding(.horizontal, WeaveSpacing.gutter)
        .padding(.bottom, WeaveSpacing.s6)
    }
    .overlay(alignment: .topLeading) {
      WeaveIconButton("xmark", label: "Close") { dismiss() }
        .padding(WeaveSpacing.gutter)
    }
  }
}
