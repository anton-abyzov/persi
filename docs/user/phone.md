# Persi on your phone

Follow your agents from an iPhone or Android phone. Read a running thread, send the next message,
approve a command, or ask Persi out loud and hear the answer. The work stays on your computer.

## Get the app and link it

You need an iPhone with iOS 26 or later, or a phone with Android 8 or later. Your computer must be
on, awake and running Persi.

1. On the computer, open Persi, go to **Settings > Machines**, press **Add a device or machine** and
   choose **A phone**.
2. If it asks, sign in to Persi or turn on **Persi remote access** for this computer.
3. Scan the code shown there with the phone's camera. It opens the App Store or Google Play. You can
   also search for Persi in either store, or use the [store links](./install.md#phone-app).
4. Open the app and sign in with the same account. The iPhone app offers Apple, Google and GitHub.
   Android offers Google and GitHub.
5. If the phone shows **Allow this phone on** and a computer's name, type the code it shows on that
   computer. [Who can approve a device](./remote-access.md#who-can-approve-a-device) explains this
   step.

To connect without an account, scan a QR code instead. On Android, tap **Connect with a QR code or
link**. For the steps on the computer, see
[Connect without an account](./remote-access.md#connect-without-an-account).

To look around first, tap **Explore with sample data**. It shows made-up computers and projects.

## Connect an iPhone to your computers

One iPhone works with several computers. The app guides you through the first one.

1. **Get Persi on a computer.** If Persi is already on a computer, tap **Connect your computers** on the
   iPhone and go to step 2. If not, tap **Persi isn't on my computer yet** and send yourself the
   link. On the computer, open [persi.dev/download](https://persi.dev/download/), install Persi and
   open it.
2. **Connect.** Pick one way:
   - **Sign in** with the same Persi account as on the computer. This brings every computer signed
     in to that account, and it works from anywhere. **Persi remote access** must be on for each
     computer.
   - **Scan QR code**, with no account. On the computer, go to **Settings > Machines**, press **Add a
     device or machine**, choose **A phone**, then **Show QR code**. The QR code works once and lasts
     5 minutes. The iPhone must be on the same network as the computer or reach it over Tailscale.
3. **Type the approval code if you see one.** After you sign in, the iPhone may show six characters
   next to a computer's name. Type them on that computer. Each computer asks once per phone.
4. **Check your computers.** The list shows each computer and whether it is connected. After one QR
   code, other computers linked to that one can appear too.

To add the next computer, open **Settings > Machines** on the iPhone and tap **Add another
computer**. With an account, install Persi on the new computer and sign in there: it appears on the
iPhone by itself. Without one, scan that computer's own QR code.

## Read and send messages

1. Tap the menu button at the top left. The list holds Persi, your projects and recent threads. On
   Android, go back to the home screen first if you are in a chat.
2. Open a thread. You see its messages as the agent works.
3. Type in the message box and send. If the agent is still working, your message waits its turn.
   While the box is empty, the square button stops the reply.

**+** adds photos, or a voice or video memo of up to 6 minutes. On iPhone, a memo video must have
sound and be under 50 MB.

On iPhone, **+** also attaches videos: from **Photo Library**, from **Choose Files**, or recorded
with **Take Photo or Video**. A message holds up to 10 photos or videos. A video over 50 MB is
made smaller before it is sent, and a very long one has to be trimmed first. The agent receives a
video as a saved file with its name, type and size, and opens it with its own tools; it does not
watch the video the way it sees a photo. Tap a video in the chat to play it.

You can also record a memo
[on your Apple Watch](./apple-watch.md#change-how-it-talks). Send it to the iPhone and choose
**Use Watch memo** within 10 minutes.

The microphone types what you say, and nothing is sent until you tap send. See
[Dictate a message](./composer.md#dictate-a-message).

To start new work, tell Persi or a project's coordinator what you want. On Android you can also tap
**New thread** on the home screen. The iPhone app has no such button.

If the computer is offline, the phone
[keeps your draft](./composer.md#drafts-on-the-phone-while-a-computer-is-offline) but does not send
it.

## Answer questions and approvals

On iPhone, [notifications](./mobile-notifications.md) tell you when a thread needs you. They have no
approve button, so open the thread. On Android, open the app: waiting threads are on the home
screen, under **Needs you**.

- **A command or a file change:** read the card, then tap **Approve**, **For session** or **Deny**.
  Some agents use their own words on these buttons.
- **Use of an app or a device:** the card above the message box asks. On iPhone the choices are
  **Allow for this session**, **Always allow on** with the computer's name, and **Deny**. On Android
  they are **Allow in this thread**, **Allow on this computer** and **Deny**.
- **A question:** type your answer in the message box.

[Permission modes](./permission-modes.md) decide how often agents ask.

## Talk to Persi

1. Tap the menu button, then the microphone on Persi's row. If you see **Set up Persi** instead, tap
   that first.
2. Allow the microphone when the phone asks.
3. Speak. Persi hears that you stopped, then answers out loud.

In any chat, the wave button in the message box does the same. You talk to Persi, not to that chat's
agent. The talk can go on while you use another app or the screen is off. The iPhone shows it on the
Lock Screen, Android in a notification with **Stop**.

Your voice cannot approve anything. You still tap the card on the phone.

If there is no microphone or wave button, Persi may be off. On the computer, turn on **Personal
assistant** in **Settings > Persi > Persi**. It is on by default.

### Choose the voice engine

The phone's **Settings > Voice > Engine** has two choices:

- **Built-in** uses the phone's own speech and costs nothing extra. You take turns. The phone turns
  speech into text itself when it can. If not, the sound goes to Apple on iPhone, or to the phone's
  speech service on Android.
- **GPT-Live** is a spoken conversation. You can interrupt Persi in the middle of an answer. It
  needs your own OpenAI API key. You can pick it once that key is saved on the computer.

## Talk live with GPT-Live

**Before you save a key: your other computers may copy it.** A paired computer that may change
settings on this one copies the OpenAI key by itself, without asking again. It replaces an older key
saved there. Access in one direction is enough. Removing the key here may leave a copy there, so check each computer after you remove it.
Which computers may do this is in **Settings > Machines**.

1. In the desktop app on the computer that runs Persi, open **Settings > Persi > Persi**.
2. Under **Voice > Live voice with OpenAI**, choose **Add key**.
3. Paste your OpenAI API key and choose **Save key**.
4. On the phone, open **Settings**, then **Voice**, and check that **Engine** says **GPT-Live**. If
   you never chose an engine, the phone switches by itself. You can also pick **Persi's voice** here.
5. Tap the wave button in any chat and speak.
6. To finish, tap the wave button again. On iPhone, a tap while Persi speaks only stops that answer,
   so tap once more. Android has two buttons at the bottom: **Stop reply** and **End**.

### What live talk costs

- OpenAI bills your API account. A ChatGPT plan does not cover it.
- Persi counts about $0.05 for each active minute. This is only an estimate. Your OpenAI bill shows
  the real cost.
- Persi stops at $10 a month, by its own count, and at 20 minutes for one conversation. The app has
  no setting to change these limits.
- Each computer counts for itself. If your phone talks through two computers, each has its own $10.
  For a hard limit on the key, set one in your OpenAI account.
- Live talk closes after 2 quiet minutes. Quiet time counts too.
- Work you ask Persi to do uses your agent plan as usual. This is true for **Built-in** too.

**GPT-Live spend** in the phone's Voice settings shows this month's count.

## Use Siri or the app icon

On iPhone, open the app once, then say one of these to Siri. The answer is spoken, and the app stays
closed.

- "Ask Persi" or "Talk to Persi"
- "Ask a question in Persi"
- "What needs me in Persi"
- "Find a thread in Persi"

The iPhone must be unlocked, unless you set up the next section.

On Android, press and hold the Persi icon for **Talk to Persi**, **Ask a question** and **What needs
me**. These open the app. There is no spoken phrase for the Android assistant.

## Talk while the iPhone is locked

This is off until you turn it on in two places:

1. In the desktop app, open **Settings > Persi > Persi > Voice** and turn on
   **Talk while your iPhone is locked**. It applies to all your paired computers.
2. On the iPhone, open **Settings**, then **Voice**, and turn on **Talk while locked**.

Now Siri and a paired [Apple Watch](./apple-watch.md) can reach Persi with the iPhone locked. So can
anyone else who uses Siri on your locked phone, or your watch. They can ask about your work and ask
Persi to act. Your usual approvals still need a tap.

While it is locked, the voice connection reaches only Persi. Unlock the phone for your threads and
approvals. A paired watch can still show what it loaded before, such as thread names. This works
through a Persi account, not with a phone connected by QR code or connection link. The permission lasts 7 days.
Opening Persi on the iPhone renews it during the last day. If Persi says it needs renewing, unlock
the iPhone and open Persi once.

## More in the app

- **Agent replies**, in a chat's menu, makes a project's agents write **Concise** or **Detailed**
  answers. On Android the menu is the list button at the top of the chat.
- **Coordinator beside threads**, in **Settings** under **Appearance**, keeps the coordinator next
  to the open thread on a wide screen, such as an unfolded phone.
- **Delete account**, in **Settings** under **Account**, removes your Persi account and unlinks your
  computers. It also deletes your registered phones and the project and thread titles Persi's server
  kept for notifications. If a computer is now linked to another Persi account, its titles stay with
  that account. The server keeps the deleted account's ID and the time the deletion started, so a
  late request cannot bring the data back. Your threads stay on your computers. This cannot be
  undone.

## What leaves your computer and phone

- With a Persi account, your messages travel between phone and computer through
  [remote access](./remote-access.md). The computer passes them to the agent's AI provider.
- With **GPT-Live**, your speech goes from the phone to your computer, then to OpenAI. The key stays
  on your computers. The text of each talk is saved on the computer. The sound is not.
- If you pick an ElevenLabs voice as **Persi's voice**, ElevenLabs gets the text of each answer and
  bills your account there.
- With **Analyze recording** on a memo, the computer sends its sound and video frames to OpenAI with
  its ChatGPT sign-in. **Transcribe on this iPhone** or **Transcribe on this phone** avoids that.
- **Built-in** can use your ElevenLabs account too, with a key saved on the computer. **ElevenLabs
  voice for replies** sends it the text of each answer. **Transcribe with ElevenLabs**, off by
  default, sends it what you say. ElevenLabs bills you for both.

## Limits

- The phone apps do not show browser tabs, the terminal or code changes.
- When an agent asks for a password or a key, enter it on your computer. The phone cannot take it.
- The iPhone app has no iPad layout. The apps are in English.
- On Android, **Transcribe with ElevenLabs** and turning a memo into text on the phone need
  Android 13 or later.
- You cannot start a talk on a locked Android phone.
- An Android voice turn ends when you swipe the app away or take a call.
