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
| `POST_NOTIFICATIONS` | Yes, on Android 13 and later: once, at the first Talk tap that starts a turn with the microphone (never on sample data), and after Connect sign-in in builds with push | The Talk notification with Stop, agent alerts and the ongoing agent activity card. If the person refuses it, Talk still runs and its foreground service still starts, but Android keeps its notification, and so the Stop button there, out of the shade; Stop in the app still ends the turn. |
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
| `.app.voice.VoiceTurnService` | `microphone` | A Talk turn that listens. It starts when the person taps Talk in the app, or taps the app's own "Talk to Persi" launcher shortcut, with the microphone allowed; a `specwithcode://talk` link from another app only opens Persi with Talk ready and waits for that tap. It keeps the turn going if the screen turns off and stops as soon as the turn ends. What it holds open depends on the voice mode: in a built-in turn the phone's speech recognizer listens while the person speaks and is released before the words are sent, so the microphone is closed while Persi thinks and answers; in a GPT-Live turn the microphone stays open from the tap until the turn ends, also while Persi answers, so the person can cut in. With notifications allowed, it shows the turn's phase (starting, listening, thinking, talking) in an ongoing notification with Stop; without them that notification is hidden. Another app taking the audio for good ends either kind of turn, and so does a phone call that rings, is answered or is being screened. Any other short loss of the audio, including a call in an internet calling app that takes the audio only for a while, depends on the mode: a built-in turn keeps going, since the phone's speech recognizer may take the audio briefly itself, while a GPT-Live turn ends. A typed question ("What needs me", "Ask a question") opens no microphone and starts no foreground service; it runs only while Persi is on the screen and stops when the app leaves it. |

No other service runs in the foreground. Firebase's messaging service is not a foreground service.

## Play Console declaration: `FOREGROUND_SERVICE_MICROPHONE`

App content > Foreground service permissions. Choose the microphone type and paste:

> Persi lets a person talk to their assistant by voice. When the person taps Talk, the app starts a foreground service of type microphone for that one voice turn. The service keeps the turn going even if the screen turns off. It uses the microphone while the person speaks; in the live voice mode the microphone also stays open while Persi answers, so the person can interrupt, and in the built-in mode it closes once the words are sent. When notifications are allowed, it shows an ongoing notification with the turn's status and a Stop button; Stop is also in the app. The service starts only from the person's tap on Talk in the app or on the app's own launcher shortcut, with the microphone permission granted; links from other apps or web pages cannot start it. It stops as soon as the turn ends, when the person taps Stop, or when a phone call or another app takes the audio for good; in the live mode a short loss of the audio to another app also ends it. The phone sends the audio only to the person's own computer or to the phone's speech recognizer. What happens next is up to them: the computer passes live voice to OpenAI, and the audio of a built-in phrase to ElevenLabs when the person turned on transcription and both audio capture and the transcription service are available (the phone could capture the microphone itself for the phrase, the recognizer heard words, and the computer said its transcription is ready), each with the person's own account saved on that computer; the speech recognizer may use a network service of the phone's maker or Google where the phone has no on-device one or that one lacks the language, and that service is given only the app's fixed product words as hints, never the person's own titles. The app does not record in the background otherwise: a voice memo stops recording when the app leaves the screen.

Task the person performs: start a voice conversation with the assistant (Talk) and continue it with the screen off.

Impact if the task is deferred or interrupted: the person's spoken question is cut off mid-sentence or the answer is lost, so the voice conversation fails.

### Video for review

If Play asks for a video, record a short screen recording on a phone signed in to a computer that has Talk set up (a turn on sample data has not been tried for this): open the app, tap Talk, speak, turn the screen off and on again while the turn continues, show the Talk notification with Stop in the shade, and tap Stop to end the turn and remove the notification. Upload it unlisted and paste the link in the declaration.
