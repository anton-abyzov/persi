# Permissions and the foreground service

What the 1.1.0 release asks Android for, and why. Taken from `app/src/main/AndroidManifest.xml` and the merged release manifest (`app/build/intermediates/merged_manifest/release/processReleaseMainManifest/AndroidManifest.xml`). Re-check this sheet when the manifest or a library changes.

## Permissions in the app's manifest

| Permission | Asked at runtime | Feature that needs it |
| --- | --- | --- |
| `INTERNET` | No | Everything that reaches the user's computers, the Persi relay and the Connect sign-in service. |
| `ACCESS_NETWORK_STATE` | No | Reconnecting to computers as soon as the phone's network changes. |
| `CAMERA` | Yes, when first used | Scanning the pairing QR code (CameraX and ML Kit), "Take photo" in the composer and "Record video" for a video memo. The photo and the video are taken by the camera app, but Android refuses to open it for an app that declares `CAMERA` without holding it, so Persi asks for `CAMERA` before handing off. |
| `RECORD_AUDIO` | Yes, when first used | Dictation, Talk (built-in turns, Scribe with "Transcribe with ElevenLabs", GPT-Live turns) and voice memos. |
| `MODIFY_AUDIO_SETTINGS` | No | GPT-Live Talk turns: switching this phone to the communication audio mode (so the voice path cancels Persi's own echo) and routing Persi's reply to the speaker or a Bluetooth headset. Without it Android ignores the switch to the communication audio mode, and before Android 12 the speaker and Bluetooth headset calls too; from Android 12 the route goes through `setCommunicationDevice`, which needs no permission. |
| `FOREGROUND_SERVICE` | No | Starting the Talk foreground service below. |
| `FOREGROUND_SERVICE_MICROPHONE` | No | The Talk foreground service's type, `microphone`, required on Android 14 and later. |
| `POST_NOTIFICATIONS` | Yes, on Android 13 and later: once, the first time Talk is used with a computer (with the microphone), and after Connect sign-in in builds with push | The Talk notification with Stop, agent alerts and the ongoing agent activity card. Without it Talk still runs, but its notification stays out of the shade. |
| `POST_PROMOTED_NOTIFICATIONS` | No | Lets Android 16 show the agent activity card as a live update. |

`android.hardware.camera` is declared with `required="false"`, so phones without a camera can install the app.

## Permissions added by libraries (merged manifest)

| Permission | Added by | Use |
| --- | --- | --- |
| `WAKE_LOCK` | Firebase Cloud Messaging | Lets a push message be handled while the phone sleeps. |
| `com.google.android.c2dm.permission.RECEIVE` | Firebase Cloud Messaging | Receiving push messages. Push stays off in builds without the owner's Firebase file. |
| `com.specwithcode.android.DYNAMIC_RECEIVER_NOT_EXPORTED_PERMISSION` | AndroidX Core | The app's own signature permission that keeps runtime receivers private. |

## Foreground services

| Service | `foregroundServiceType` | Feature |
| --- | --- | --- |
| `.app.voice.VoiceTurnService` | `microphone` | A Talk turn that listens. It starts when the person taps Talk in the app, or taps the app's own "Talk to Persi" launcher shortcut, with the microphone allowed; a `specwithcode://talk` link from another app only opens Persi with Talk ready and waits for that tap. It keeps the microphone open if the screen turns off, shows the turn's phase (starting, listening, thinking, speaking) in an ongoing notification with Stop, and stops as soon as the turn ends. A phone call or another app taking the audio also ends the turn. A typed question ("What needs me", "Ask a question") opens no microphone and starts no foreground service; it runs only while Persi is on the screen and stops when the app leaves it. |

No other service runs in the foreground. Firebase's messaging service is not a foreground service.

## Play Console declaration: `FOREGROUND_SERVICE_MICROPHONE`

App content > Foreground service permissions. Choose the microphone type and paste:

> Persi lets a person talk to their assistant by voice. When the person taps Talk, the app starts a foreground service of type microphone for that one voice turn. The service keeps the microphone open while the person speaks and Persi answers, even if the screen turns off, and shows an ongoing notification with the turn's status and a Stop button. The service starts only from the person's tap on Talk in the app or on the app's own launcher shortcut, with the microphone permission granted; links from other apps or web pages cannot start it. It stops as soon as the turn ends, when the person taps Stop, or when a phone call or another app takes the audio. Audio goes only to the person's own computer, or to the phone's speech recognizer. The app does not record in the background otherwise: a voice memo stops recording when the app leaves the screen.

Task the person performs: start a voice conversation with the assistant (Talk) and continue it with the screen off.

Impact if the task is deferred or interrupted: the person's spoken question is cut off mid-sentence or the answer is lost, so the voice conversation fails.

### Video for review

If Play asks for a video, record a short screen recording on a phone signed in to a computer that has Talk set up (a turn on sample data has not been tried for this): open the app, tap Talk, speak, turn the screen off and on again while the turn continues, show the Talk notification with Stop in the shade, and tap Stop to end the turn and remove the notification. Upload it unlisted and paste the link in the declaration.
