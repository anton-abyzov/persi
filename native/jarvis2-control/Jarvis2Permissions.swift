import ApplicationServices
import AVFoundation
import CoreGraphics
import Foundation
import Speech

/// Non-prompting macOS TCC status checks. Never calls AXIsProcessTrustedWithOptions(prompt: true),
/// CGRequestScreenCaptureAccess(), or AVCaptureDevice.requestAccess().
enum Jarvis2Permissions {
    static func snapshot() -> Jarvis2PermissionSnapshot {
        let ax = AXIsProcessTrusted() ? "granted" : "denied"
        let screen = CGPreflightScreenCaptureAccess() ? "granted" : "denied"
        let mic: String
        switch AVCaptureDevice.authorizationStatus(for: .audio) {
        case .authorized: mic = "granted"
        case .notDetermined: mic = "not_determined"
        case .denied: mic = "denied"
        case .restricted: mic = "restricted"
        @unknown default: mic = "unknown"
        }
        let speech: String
        switch SFSpeechRecognizer.authorizationStatus() {
        case .authorized: speech = "granted"
        case .notDetermined: speech = "not_determined"
        case .denied: speech = "denied"
        case .restricted: speech = "restricted"
        @unknown default: speech = "unknown"
        }
        return Jarvis2PermissionSnapshot(
            accessibility: ax,
            screenRecording: screen,
            microphone: mic,
            speechRecognition: speech
        )
    }
}
