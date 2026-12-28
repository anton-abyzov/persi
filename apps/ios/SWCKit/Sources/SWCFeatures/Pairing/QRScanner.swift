import SwiftUI

#if os(iOS) && canImport(VisionKit)
import AVFoundation
import VisionKit

/// Live camera QR reader. Reports the first code it reads, once.
struct QRScanner: UIViewControllerRepresentable {
  let onCode: (String) -> Void

  /// The device has a camera that can scan.
  static var isSupported: Bool { DataScannerViewController.isSupported }

  /// Whether the camera can scan now, asking the person for it the first
  /// time. Screen Time and device rules can block it after a yes.
  static func requestAccess() async -> Bool {
    guard await AVCaptureDevice.requestAccess(for: .video) else { return false }
    return DataScannerViewController.isAvailable
  }

  func makeUIViewController(context: Context) -> DataScannerViewController {
    let controller = DataScannerViewController(
      recognizedDataTypes: [.barcode(symbologies: [.qr])],
      qualityLevel: .balanced,
      recognizesMultipleItems: false,
      isHighFrameRateTrackingEnabled: false,
      isPinchToZoomEnabled: true,
      isGuidanceEnabled: true,
      isHighlightingEnabled: true
    )
    controller.delegate = context.coordinator
    // Scanning starts once the controller is on screen.
    Task { @MainActor in try? controller.startScanning() }
    return controller
  }

  func updateUIViewController(_ controller: DataScannerViewController, context: Context) {
    context.coordinator.onCode = onCode
  }

  static func dismantleUIViewController(_ controller: DataScannerViewController, coordinator: Coordinator) {
    controller.stopScanning()
  }

  func makeCoordinator() -> Coordinator { Coordinator(onCode: onCode) }

  final class Coordinator: NSObject, DataScannerViewControllerDelegate {
    var onCode: (String) -> Void
    private var delivered = false

    init(onCode: @escaping (String) -> Void) { self.onCode = onCode }

    func dataScanner(_ dataScanner: DataScannerViewController, didAdd addedItems: [RecognizedItem], allItems: [RecognizedItem]) {
      deliver(addedItems)
    }

    func dataScanner(_ dataScanner: DataScannerViewController, didTapOn item: RecognizedItem) {
      deliver([item])
    }

    private func deliver(_ items: [RecognizedItem]) {
      guard !delivered else { return }
      for item in items {
        if case let .barcode(barcode) = item, let value = barcode.payloadStringValue, !value.isEmpty {
          delivered = true
          onCode(value)
          return
        }
      }
    }
  }
}
#else
/// Camera scanning is not available on this platform.
struct QRScanner: View {
  let onCode: (String) -> Void

  static var isSupported: Bool { false }

  static func requestAccess() async -> Bool { false }

  var body: some View { Color.black }
}
#endif
