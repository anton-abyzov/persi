import AppKit
import ApplicationServices
import AVFoundation
import CoreGraphics
import Foundation
import Speech

struct Jarvis2VoiceAuthHooks {
    let snapshot: () -> Jarvis2PermissionSnapshot
    let hostDeclaresVoice: () -> Bool
    let requestMicrophone: (@escaping (Bool) -> Void) -> Void
    let requestSpeech: (@escaping (String) -> Void) -> Void

    static let live = Jarvis2VoiceAuthHooks(
        snapshot: { Jarvis2Permissions.snapshot() },
        hostDeclaresVoice: { Jarvis2Permissions.hostDeclaresVoice() },
        requestMicrophone: { done in
            AVCaptureDevice.requestAccess(for: .audio) { granted in
                done(granted)
            }
        },
        requestSpeech: { done in
            SFSpeechRecognizer.requestAuthorization { status in
                done(Jarvis2Permissions.mapSpeechStatus(status))
            }
        }
    )
}

struct Jarvis2VoicePermissionResult {
    let ok: Bool
    let detail: String
    let permissions: Jarvis2PermissionSnapshot
}

/// Non-prompting macOS TCC status checks plus explicit, user-initiated voice authorization.
/// `snapshot()` never calls AXIsProcessTrustedWithOptions(prompt: true),
/// CGRequestScreenCaptureAccess(), AVCaptureDevice.requestAccess(), or SFSpeechRecognizer.requestAuthorization().
enum Jarvis2Permissions {
    static func mapMicStatus(_ status: AVAuthorizationStatus) -> String {
        switch status {
        case .authorized: return "granted"
        case .notDetermined: return "not_determined"
        case .denied: return "denied"
        case .restricted: return "restricted"
        @unknown default: return "unknown"
        }
    }

    static func mapSpeechStatus(_ status: SFSpeechRecognizerAuthorizationStatus) -> String {
        switch status {
        case .authorized: return "granted"
        case .notDetermined: return "not_determined"
        case .denied: return "denied"
        case .restricted: return "restricted"
        @unknown default: return "unknown"
        }
    }

    static func snapshot() -> Jarvis2PermissionSnapshot {
        let ax = AXIsProcessTrusted() ? "granted" : "denied"
        let screen = CGPreflightScreenCaptureAccess() ? "granted" : "denied"
        let mic = mapMicStatus(AVCaptureDevice.authorizationStatus(for: .audio))
        let speech = mapSpeechStatus(SFSpeechRecognizer.authorizationStatus())
        return Jarvis2PermissionSnapshot(
            accessibility: ax,
            screenRecording: screen,
            microphone: mic,
            speechRecognition: speech
        )
    }

    /// TCC attributes a child helper's voice request to the responsible parent app bundle.
    /// Stock Electron development bundles lack NSSpeechRecognitionUsageDescription, which causes
    /// macOS TCC to terminate the process on request. Guard every OS prompt behind this check.
    static func declaresVoice(_ info: [String: Any]?) -> Bool {
        ["NSMicrophoneUsageDescription", "NSSpeechRecognitionUsageDescription"].allSatisfy { key in
            guard let value = info?[key] as? String else { return false }
            return !value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        }
    }

    static func hostDeclaresVoice() -> Bool {
        guard let url = NSRunningApplication(processIdentifier: getppid())?.bundleURL else {
            return false
        }
        return declaresVoice(Bundle(url: url)?.infoDictionary)
    }

    /// Explicit, serial Microphone -> Speech Recognition authorization flow.
    /// Only triggers macOS prompts when status is `not_determined` and the host bundle declares
    /// both usage descriptions. Never prompts if already granted, denied, or restricted.
    static func requestVoicePermissions(
        includeSpeech: Bool = true,
        hooks: Jarvis2VoiceAuthHooks = .live,
        completion: @escaping (Jarvis2VoicePermissionResult) -> Void
    ) {
        let initial = hooks.snapshot()
        let micReady = initial.microphone == "granted"
        let speechReady = !includeSpeech || initial.speechRecognition == "granted"
        if micReady && speechReady {
            completion(
                Jarvis2VoicePermissionResult(
                    ok: true,
                    detail: "voice_permissions_granted",
                    permissions: initial
                )
            )
            return
        }

        if initial.microphone != "granted" && initial.microphone != "not_determined" {
            completion(
                Jarvis2VoicePermissionResult(
                    ok: false,
                    detail: "microphone_\(initial.microphone)",
                    permissions: initial
                )
            )
            return
        }

        if includeSpeech && initial.speechRecognition != "granted" && initial.speechRecognition != "not_determined" {
            completion(
                Jarvis2VoicePermissionResult(
                    ok: false,
                    detail: "speech_\(initial.speechRecognition)",
                    permissions: initial
                )
            )
            return
        }

        guard hooks.hostDeclaresVoice() else {
            completion(
                Jarvis2VoicePermissionResult(
                    ok: false,
                    detail: "host_missing_voice_usage_description",
                    permissions: initial
                )
            )
            return
        }

        let finishWithSpeechCheck: (Jarvis2PermissionSnapshot) -> Void = { current in
            guard includeSpeech else {
                completion(
                    Jarvis2VoicePermissionResult(
                        ok: true,
                        detail: "voice_permissions_granted",
                        permissions: current
                    )
                )
                return
            }
            if current.speechRecognition == "granted" {
                completion(
                    Jarvis2VoicePermissionResult(
                        ok: true,
                        detail: "voice_permissions_granted",
                        permissions: current
                    )
                )
                return
            }
            guard current.speechRecognition == "not_determined" else {
                completion(
                    Jarvis2VoicePermissionResult(
                        ok: false,
                        detail: "speech_\(current.speechRecognition)",
                        permissions: current
                    )
                )
                return
            }
            hooks.requestSpeech { speechStatus in
                let afterSpeech = hooks.snapshot()
                let merged = Jarvis2PermissionSnapshot(
                    accessibility: afterSpeech.accessibility,
                    screenRecording: afterSpeech.screenRecording,
                    microphone: "granted",
                    speechRecognition: speechStatus
                )
                let ok = speechStatus == "granted"
                completion(
                    Jarvis2VoicePermissionResult(
                        ok: ok,
                        detail: ok ? "voice_permissions_granted" : "speech_\(speechStatus)",
                        permissions: merged
                    )
                )
            }
        }

        if initial.microphone == "not_determined" {
            hooks.requestMicrophone { micGranted in
                let afterMic = hooks.snapshot()
                let resolvedMic = micGranted
                    ? "granted"
                    : (afterMic.microphone == "restricted" ? "restricted" : "denied")
                let merged = Jarvis2PermissionSnapshot(
                    accessibility: afterMic.accessibility,
                    screenRecording: afterMic.screenRecording,
                    microphone: resolvedMic,
                    speechRecognition: afterMic.speechRecognition
                )
                guard micGranted else {
                    completion(
                        Jarvis2VoicePermissionResult(
                            ok: false,
                            detail: "microphone_\(resolvedMic)",
                            permissions: merged
                        )
                    )
                    return
                }
                finishWithSpeechCheck(merged)
            }
        } else {
            finishWithSpeechCheck(initial)
        }
    }
}
