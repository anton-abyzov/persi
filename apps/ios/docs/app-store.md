# App Store and TestFlight listing

Listing copy and answers for Persi for iPhone and iPad. This file is the source: App Store Connect gets its text from here. `make submit` refuses a version whose review notes differ from it.

The App Store Connect app is `6824245458`. Read the live version instead of trusting a number in a document:

```sh
asc versions list --app 6824245458 --platform IOS --limit 5 --output table
```

The live one is the highest version in state `READY_FOR_DISTRIBUTION`. A version you can still edit is in `PREPARE_FOR_SUBMISSION`.

| Field            | Value                                                                                                        |
| ---------------- | ------------------------------------------------------------------------------------------------------------ |
| Bundle id        | `com.specwithcode.ios` (Release); Debug builds use `com.specwithcode.ios.dev`                                |
| Version          | Set by `make testflight V=<version> B=<build>`. The numbers in `project.yml` are only for local builds       |
| Platform, live   | Every version up to 1.0.5 is iPhone only, with an Apple Watch app                                             |
| Platform, next   | Builds from `main` are Universal: iPhone and iPad, iOS and iPadOS 26.0 or later, with the Apple Watch app     |
| Primary language | English (U.S.), the only locale                                                                              |
| Copyright        | 2026 EasyChamp, Inc.                                                                                         |

The text blocks below are written for the next Universal build. The live listing keeps its older text until that version is approved.

Counts are Unicode characters, counted with Python `len()` on the text inside each block.

## Rules for every listing

1. No third-party product, company or model name, and no third-party logo, in the name, subtitle, promotional text, description, keywords, What's New, What to Test, any screenshot or any preview video. The only exception is written permission from the owner of the name.
2. Say what the app does in general words: "your AI coding agents", "the AI tools you already use", "your own computers".
3. The sample data in the app and every screenshot count as listing. App Review and store visitors see both.
4. The App Review notes may name Tailscale, Google and GitHub, because App Review needs them to follow the steps. They name no other third party: where the app itself shows another name, the notes describe it in general words.
5. Apple's own names are fine where they describe a feature: iPhone, iPad, Mac, Siri, Apple Watch, App Store, TestFlight, Sign in with Apple, Keychain. Apple rejects an app name that contains "iPhone".

`node scripts/app-store-listing.mjs`, run from the repository root, checks the blocks in this file and the sample data: every `Fixture*.swift` in `SWCKit/Sources/SWCSync` and the Watch app's `Watch/FixtureLink.swift`. CI and `make submit` run it with `--strict`, where a warning fails too. It warns about "git", "npm", "Linux" and "YouTube" in any letter case, and about "Windows", "React", "Slack" and "Notion" only when capitalised, so do not start a sentence with "React". It reads text only. Nothing but a person can check a picture.

The microphone permission text (`INFOPLIST_KEY_NSMicrophoneUsageDescription` in `project.yml`, and in `project-watch.yml` for the Apple Watch) is the one exception to rule 1. It names the voice services the app can send audio to. That is a required disclosure, not marketing: the person must know who receives their voice before they allow the microphone. App Review sees this text when the app asks for the microphone. Keep the names there and nowhere in the listing, and add a service to the text in the same build that first sends audio to it.

## App name

Limit 30. Count: 28.

```text
Persi: AI Agents & Assistant
```

If App Store Connect says the name is taken, use `Persi: AI Assistant & Agents` (28).

## Subtitle

Limit 30. Count: 25.

```text
One SI for all your work.
```

## Promotional text

Limit 170. Count: 166.

```text
Your personal assistant and your coding agents, on the machines you already run. Answer an approval or check a project from your phone. Try it first with sample data.
```

## Description

Limit 4000. Count: 2355.

```text
Persi is one SI (super intelligence) for all your work: the models you already use, working as one. Persi for iPhone and iPad is the companion to Persi on your computers. Persi is a personal assistant and a software factory in one: it runs the AI coding tools you already use, on your own machines, and keeps every project moving. Connect, then follow and steer the work from wherever you are.

Ask Persi
Persi is your personal assistant. Ask what needs you today, get a summary of your projects, or ask it to remind you about something later.

Chat with each project's coordinator
Every project opens as a chat with its coordinator. Ask for status, hand over a new task or change direction without opening a laptop.

Follow threads on any machine
See which threads need you, which failed, which are working and which are finished. Open a thread to read its progress and see how far its plan has come.

Stay in control
Send a message, or queue one to run after the current one. Stop a run. Approve a command once, or for the whole session where the tool allows it, or deny it. Pin, resolve, reopen and archive threads.

Change the settings that matter
Edit a project's name, goal and instructions, pause its coordinator or archive it. Choose the approval mode for new threads on each machine, name your phone, and pick a light or dark look.

Connect in seconds
On your computer, open Persi, go to Settings > Machines, press Add a device or machine, choose A phone, then Show QR code. Scan the QR code or paste the connection link. The app then talks straight to that computer over your local network, a private VPN or an address you set up. This connection lasts 30 days; connect again to renew it.
An account is optional. Sign in on your computers and in the app to reach them all from anywhere.

Private by design
The app has no ads and no tracking. Your messages go to your own computers, which pass them to the AI tools you set up there. The app uses a sign-in service. If you sign in, it and a relay connect the app to your computers and send notifications. Connection tokens stay in the Keychain on this device.

Try it before you connect
Tap Explore with sample data on the welcome screen to look around with made-up machines and projects.

Requirements
Persi running on at least one computer your phone or iPad can reach.

Learn more at persi.dev.
```

## Keywords

Limit 100. Count: 89.

```text
si,coding,agents,ai,assistant,remote,coordinator,developer,approval,spec,workflow,factory
```

Decision: `git` is dropped, because it is a third-party name. The live listing still has it until the next version.

## What's New

Limit 4000. Count: 83.

```text
Chats, threads and connections to your computers are easier to use in this version.
```

This is a template. Write the real text for each version, from what changed since the last one in the store, and put it on the staged version. It follows the rules above and the lint reads it. `asc release stage --copy-metadata-from` carries the previous version's text forward, so an old or named text comes back unless you replace it. `make submit` refuses the template line and an empty field. It cannot tell that the text is the previous version's.

## Category

- Primary: Developer Tools
- Secondary: Productivity

## Age rating

Every answer is None or No, which gives the lowest rating (4+).

| Question                                                     | Answer                                                                                |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------------- |
| Parental controls, age assurance                             | No                                                                                    |
| Unrestricted web access                                      | No                                                                                    |
| User-generated content                                       | No                                                                                    |
| Messaging and chat (with other people)                       | No: chat is only with the user's own assistant and coordinators on their own machines |
| Advertising                                                  | No                                                                                    |
| Cartoon, realistic or graphic violence                       | None                                                                                  |
| Sexual content or nudity                                     | None                                                                                  |
| Profanity or crude humor                                     | None                                                                                  |
| Horror or fear themes                                        | None                                                                                  |
| Alcohol, tobacco or drug use                                 | None                                                                                  |
| Mature or suggestive themes                                  | None                                                                                  |
| Medical or treatment information; health and wellness topics | None / No                                                                             |
| Simulated gambling; real gambling; contests; loot boxes      | None / No                                                                             |

Content rights ("Does your app contain, show, or access third-party content?"): No.

## URLs

| Field              | Use now                          | Later                       |
| ------------------ | -------------------------------- | --------------------------- |
| Marketing URL      | `https://persi.dev`              | no change                   |
| Support URL        | `https://spec-weave.com/support` | `https://persi.dev/support` |
| Privacy policy URL | `https://spec-weave.com/privacy` | `https://persi.dev/privacy` |

Switch a field only once its new URL answers 200 with its own page. On December 29, 2026 the live listing already had `https://persi.dev`, the three URLs under "Use now" answered 200, and `https://persi.dev/support` and `https://persi.dev/privacy` answered 404. `make submit` opens all three URLs of the staged version.

App Store Connect locks the Support URL and Marketing URL on a version that is Ready for Distribution. Only Promotional Text, Copyright and the App Review information can be edited there, so these two change only on a new version, before it is submitted.

## App Privacy

The next version must not say **Data Not Collected**. The live label still says so, and that is wrong for a build with sign-in. Answer:

| Data type                  | What it is                                                    | Linked to the user | Purpose           | Tracking |
| -------------------------- | ------------------------------------------------------------- | ------------------ | ----------------- | -------- |
| Contact Info: Name         | The name on the account                                       | Yes                | App Functionality | No       |
| Contact Info: Email        | The email address on the account                              | Yes                | App Functionality | No       |
| Identifiers: User ID       | The account's id at the sign-in service                       | Yes                | App Functionality | No       |
| Identifiers: Device ID     | The app's random device id, a phone identity hash, the push token, and the device identifier the sign-in service receives when the app starts | Yes | App Functionality | No |
| User Content: Other        | The project title, thread title and status line of recent threads | Yes            | App Functionality | No       |

Without an account the app sends none of this to us; the sign-in service still receives its device identifier at launch. A label for the phone, its model, iOS version and app version go with the device id. The label is the name the person gave the phone in the app, else its model; the build has no entitlement to read the name set in iOS Settings.

Change these three together, in the same release:

1. The App Privacy answers in App Store Connect.
2. `App/PrivacyInfo.xcprivacy` (`NSPrivacyCollectedDataTypes`), which lists the five rows above. It declares no tracking and one required-reason API, `UserDefaults`, with reasons `CA92.1` and `1C8F.1` (voice settings kept in the app's App Group suite, `group.com.specwithcode.ios`; no extension reads it yet). The Watch app has its own manifest, `Watch/PrivacyInfo.xcprivacy`, with no collected data. The sign-in SDK ships its own manifest.
3. The privacy policy's "Persi for iPhone" section. It must describe the account, the relay, push notifications, the microphone, and voice providers on the user's own key.

The last row is there because, with an account, the relay also stores the project title, thread title and a status line of recent threads, to send notifications (`relay_agent_activity_rows` in `infra/relay/src/persistence/schema.ts`). By Apple's definition that is User Content > Other User Content, linked, App Functionality, so the manifest declares it. The Android answers in `apps/android/play/listing/en-US/data-safety.md` go further and declare messages and photos too, because a computer reached through the account may be reached through the relay.

## Export compliance

The app uses only standard HTTP, HTTPS/TLS and WebSocket connections through Apple's networking APIs (plain HTTP and WebSocket only for a directly connected computer), plus the iOS Keychain. That is exempt encryption, so `ITSAppUsesNonExemptEncryption` is `NO`. It is set in `project.yml` (`INFOPLIST_KEY_ITSAppUsesNonExemptEncryption: NO`), so App Store Connect does not ask the export compliance questions for each build.

## Capabilities

The App ID needs Sign in with Apple and Push Notifications, and the App Group `group.com.specwithcode.ios`. `Tools/release.sh` signs with `Config/Connect.entitlements`, which holds all three. An archive without it fails, because an app that offers Google must offer Sign in with Apple too (guideline 4.8).

## App Review notes

Limit 4000. Count: 3998.

Three paragraphs answer earlier App Review messages, so keep them in every submission. The VPN paragraph answers the automated VPN check that rejected 0.1.0 (2) under 2.1.0 on October 19, 2026, because the app recognizes Tailscale addresses. The Live Activity and Apple Watch paragraphs answer the question of December 10, 2026 (guideline 2.1): does the app include widgets, and how to view them.

```text
Persi for iPhone and iPad is a companion app, with an Apple Watch app. It controls Persi, a desktop app people run on their own computers. The app has no in-app purchases and sells no subscription, and no AI agent or model is bundled.

HOW TO REVIEW
Please review with the built-in sample data. The attached recording shows a real account and computer. Steps are for an iPhone held upright.
1. Launch the app and tap "Explore with sample data" on the welcome screen. A "Sample data" bar stays at the top; Exit there leaves it.
2. Persi, the assistant, opens as a chat. The menu button (three lines, top left) shows projects, recent threads and Settings (gear, bottom left).
3. Tap SpecWeave, then the Threads button (speech bubbles, top right). Threads are grouped as Needs you, Failed, Working and "Finished, not resolved". Tap Resolved to unfold it.
4. Open "Release 3.1 checklist". Its approval card has Approve and Deny. The three-dot menu has Pin, Rename, Resolve, Mark unread, Archive and Delete.
5. Go back to the SpecWeave chat and tap the project title for project settings.
This data is made up and reaches no computer.

ON A WIDE SCREEN (an iPad, or an iPhone held sideways): the screen shows columns instead of a menu. Tap the "Persi" title (top left) for all projects. A project shows its threads beside its chat.

ACCOUNT
Sign-in is optional: Sign in with Apple or Continue with Google. To try it, tap Exit, then "Connect your computers". The demo account is in the sign-in fields. A new phone then shows a 6-character code that the owner types on their computer. This protects their computers, so the demo computer stays waiting: tap "Continue without waiting". Settings > Account has Delete account, which deletes an account for good. Please keep the demo account.

PERMISSIONS
- Camera: scan the QR code; take photos or video for a message or video memo.
- Local network: reach the user's own computers.
- Photos (add only): save a picture from a chat.
- Microphone and speech recognition: dictate, talk to Persi, record a memo.
- Notifications: asked after sign-in, for threads that need the user.
- Background audio: keeps a voice turn going when the phone locks.

DATA
With sign-in we keep the account name, email and user ID; a device ID, the phone's label, model, iOS version, app version and push token; and the titles, status and model name of recent projects and threads, for notifications. A title can begin with the first words of a message. The sign-in service receives a device identifier when the app starts. Messages, photos and files go to the user's own computers, which pass them to the AI tools the user set up; our relay does not store them. Speech recognition is Apple's, on the device when the language allows. Voice audio goes through the user's computer to an outside voice service only when the user has set one up with their own key and agreed in the app; a recorded memo goes the same way only after the user agrees. No ads, no tracking.

VPN: the app has no VPN functionality. It does not use the NetworkExtension framework and has no VPN entitlement. It opens standard HTTP, HTTPS and WebSocket connections. Some users reach their computers over a private network they already run with a separate app, such as Tailscale; Persi then connects to that address, as a browser would.

LIVE ACTIVITY: the iPhone app has no Home Screen or Lock Screen widgets, only a Live Activity while a voice turn runs. In sample data, open the menu and tap the microphone beside Persi. A scripted turn of about 10 seconds starts, with no sound and no microphone. Go Home or lock the phone to see it. With the phone unlocked, "Hey Siri, talk to Persi" starts the same turn.

APPLE WATCH: install Persi from the Watch app on the iPhone. With sample data open on the iPhone, the watch shows it too, marked "Sample data from your iPhone": threads that need the user, a spoken message, an approval. It has one complication, "Talk": edit a watch face, tap a slot and choose Persi.
```

Check on a device before submitting. These steps are read from source and run on a simulator, not proven on a device:

- The reviewer cannot reach a computer. A phone that signs in shows a 6-character code that must be typed on the account's computer (`apps/server/src/fleet/ConnectDeviceTrust.ts`), and the computer's list of waiting devices does not show the code. So the notes lead with sample data, and the recording shows the real flow.
- The demo Google account signs in on a phone it has never used, without a code or a "verify it's you" page. The app has no email and password form. After sign-in the setup screen offers "Continue without waiting"; Settings > Account then has Delete account.
- In sample data opened from the welcome screen, the voice turn listens for 4 seconds, thinks, then stays in its speaking phase for 5 to 12 seconds, silently. Its Live Activity stays on the Lock Screen and in the Dynamic Island for that time and ends with the turn. The app asks iOS for background time for it; if iOS suspends the app anyway, the Live Activity is marked out of date after 45 seconds.
- "Hey Siri, talk to Persi" runs that same sample turn while sample data is open, with the phone unlocked. From a locked phone the sample turn runs silently for a few seconds and ends, because sample data plays no sound: unlock the phone first.
- With sample data open on the iPhone, a paired Apple Watch lists the sample threads under the line "Sample data from your iPhone", sends a spoken message and answers the sample approval. After Exit it shows the real data again, leaves an open sample conversation (also when it was out of reach at Exit, once it gets the real lists), and the lists kept for a sleeping watch are replaced too. The "Talk" complication is offered.
- The microphone text in `project.yml` names the voice services that receive audio, as it must (see Rules for every listing). Read it on the device and check that every service the build can send audio to is in it, "Transcribe with" in Settings > Voice included. If App Review asks, answer that it is a disclosure: audio goes to Apple for speech recognition when the language is not available on the device, and to the other services only through the user's own computer, on the account set up there. When the user talks to Persi, voice audio reaches an outside voice service only after the user has set one up with their own key and agreed in the app, asked at Talk or turned on in Settings > Voice. A recorded memo goes to one only after the user turns on the switch for that recording. Reply text is read by an outside voice only in live voice the user agreed to, or when the user turns that on.
- The same text does not name CarPlay, because the store build is signed without the CarPlay entitlement. Put the word back in the build that carries it.

## What to Test (TestFlight)

Limit 4000. Count: 1421.

```text
This is a TestFlight build of Persi for iPhone, iPad and Apple Watch.

Please try:
- Sign in: use the same Persi account as on your Mac, then open your Mac from the list.
- Or connect without an account: on your computer, open Persi, go to Settings > Machines, press Add a device or machine, choose A phone, then Show QR code. Scan it or paste the connection link.
- Persi: ask what needs you and check that the answer arrives. Tap the microphone beside Persi and ask by voice.
- A project: open it from the drawer, send its coordinator a message, then open Threads.
- A thread: send a message while it runs (it queues), attach a photo, stop a run, answer an approval, then pin, resolve and reopen it.
- Notifications: allow them after sign-in, lock the phone and wait for a thread to need you.
- Settings: change a project's goal or instructions, pause and resume its coordinator, and change the approval mode and appearance.
- iPad: rotate it and resize the window. The project list should stay beside the chat when there is room.
- Apple Watch: ask Persi something and answer an approval.
- Leave the app for a minute and come back: it should reconnect without showing your machines offline.

No machine at hand? Tap "Explore with sample data" on the welcome screen.

A connection made with a QR code lasts 30 days; connect again after that.

To send feedback, take a screenshot in the app and tap Share Beta Feedback.
```

## Screenshots

No third-party name or logo in any picture. The lint cannot see a picture, so open every file at full size before upload, and look again in App Store Connect after it.

Settings > Voice and the Apple Watch voice screens name voice services. They never appear in a screenshot or a preview video.

> **Replace all six in the next version.** The live `02-drawer-projects`, `03-thread-approval` and `04-threads-overview` show third-party product and model names, and logos. `01-persi-chat`, `03` and `05-project-settings` show the name or a command of a third-party tool. Upload PNG files without an alpha channel. Screenshots are locked on a live version, and a new version starts with the old ones, so replace them on the staged version.

iPhone, 6.9-inch display (1320 x 2868), six pictures from sample data on an iPhone 17 Pro Max simulator with a 9:41 status bar. Upload one appearance; light is the default.

1. `01-persi-chat`: Persi's morning summary across machines
2. `02-drawer-projects`: the drawer with Persi, projects and recent threads
3. `03-thread-approval`: a thread with an approval card
4. `04-threads-overview`: a project's threads, grouped as in the review notes
5. `05-project-settings`: project name, goal, instructions and pause
6. `06-settings-machines`: machines, defaults for new threads and appearance

Apple Watch, four pictures from `make watch-shots`, renamed: `01-home`, `02-reply`, `03-approval` and `04-talking`. The live `03-approval` shows a command of a third-party tool; replace it in the next version too.

The sample data must show a neutral agent name and the model "Default". It lives in the `Fixture*.swift` files of `SWCKit/Sources/SWCSync`, mostly `FixtureEngine.swift`, and is what App Review sees through Explore with sample data. The Apple Watch pictures use `Watch/FixtureLink.swift`. Take the pictures from a build that has it. The Expo screenshot harness (`docs/operations/mobile-app-store-screenshots.md`) captures another app: do not use its output.

There is no preview video. If one is added, the same rule applies to every frame.

## iPad

Builds from `main` are Universal: device families 1 and 2, all four orientations on iPad, resizable windows, no `UIRequiresFullScreen`. The live version is iPhone only and has no iPad pictures. Before the first App Store version with iPad support:

- Upload a 13-inch iPad set (2064 x 2752 portrait or 2752 x 2064 landscape) of the same six scenes, from sample data on an iPad Pro 13-inch simulator: `SIM_NAME="SWC iPad 13" SIM_DEVICE_TYPE=com.apple.CoreSimulator.SimDeviceType.iPad-Pro-13-inch-M5-12GB make sim-run FIXTURE=default ROUTE=thread`. The previous version has no iPad set to carry forward.
- Install the TestFlight build on a real iPad as well as a real iPhone and launch it.
- Check the archive: `UIDeviceFamily` holds 1 and 2 and `UISupportedInterfaceOrientations~ipad` holds four orientations, for the app; `UIDeviceFamily` holds 1 and 2 for the voice extension.

A store version cannot drop a device family the live version supports, so the first App Store submission with iPad support is one-way. TestFlight builds do not commit to it.

## Before every submission

`make submit` checks 1, 2, 6 and part of 3, 4, 8 and 9. A person checks the rest.

1. The listing lint passes on the staged version, not only on this file.
2. The review notes on the staged version equal the block above, and someone re-read them against the build.
3. The demo account signs in on a clean phone. A reviewer's phone cannot reach that account's computer, because of the device code, so the attached recording shows the real flow and the notes lead with sample data. Its credentials are only in the App Review sign-in fields, never in the notes or this repository.
4. A short screen recording of the real flow is attached as a review attachment, and its upload is `COMPLETE`: first run, sample data, sign-in, connecting a computer, a thread, an approval, voice and Apple Watch. The rules above apply to it as well.
5. Every screenshot was opened and shows no third-party name or logo.
6. The Support, Marketing and Privacy policy URLs return 200.
7. The App Privacy answers match the build.
8. What's New was written for this version.
9. The build was launched on a real iPhone and a real iPad, and stayed up.

## If App Review writes back

- Reply the same day.
- Answer every point in one reply, in the order App Review asked, with a screen recording.
- Never resubmit while a question is open.
- Check that the demo account still exists and signs in. App Review may have tested Delete account.
- Treat any notice about removal, or with a deadline, as the top priority over all other work.
- Put a lasting answer in the review notes above, so the next submission already has it.

## Release

1. `make testflight V=<version> B=<build> NOTES="<What to Test>"` runs `Tools/release.sh`: Xcode 27.2 archive, export with `Config/ExportOptions.plist`, `asc builds upload`, wait for processing, then the Internal TestFlight group. It needs `~/.config/skill-studio-release/release.env`, prints the build id and never submits for review. App Store Connect refuses a build number it has seen, and a version already on the App Store takes no new builds for review.
2. Install the TestFlight build on a real iPhone and a real iPad and launch it.
3. Stage the version. The command refuses to run without `--dry-run` or `--confirm`:

   ```sh
   asc release stage --app 6824245458 --version <version> --build <buildId> --copy-metadata-from <previous> --dry-run
   asc release stage --app 6824245458 --version <version> --build <buildId> --copy-metadata-from <previous> --confirm
   ```

4. Put this file's text on the staged version: every listing block, a new What's New, the URLs, the review notes, the demo account and the recording. The copy brings the old text with it. Replace the screenshots that need it.
5. Check, then submit. `make submit` is the only way to App Review:

   ```sh
   make submit V=<version> BUILD=<buildId> DRY=1
   ASC_LAUNCH_VERIFIED="<iPhone or iPad, OS version, time as HH:MM>" make submit V=<version> BUILD=<buildId>
   ```

`make submit` runs `Tools/submit.sh`. It reads the staged version with `asc versions list`, `asc metadata pull`, `asc review details-for-version` and `asc review attachments-list`, runs the lint, compares the notes, checks that the demo account has a name and a password and that every review attachment is `COMPLETE`, opens the URLs, and lists every failure together. Only when all pass does it run `asc review submit --app 6824245458 --version <version> --build <buildId> --confirm`. Do not type that command by hand: the local `asc` guard only asks for `ASC_LAUNCH_VERIFIED` and checks nothing else. The result is in `build/submit/<version>/receipt.json`.

## Still needed from the owner

- A demo Google account for App Review and a Mac that can stay online for it.
- The new App Privacy answers, and the privacy policy text that goes with them.
- The screen recording for the review attachment.
