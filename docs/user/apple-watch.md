# Persi on Apple Watch

Talk to Persi from your wrist. See which threads need you, approve a command, answer a question, or
hold a live conversation while your iPhone stays in your pocket.

## Set it up

You need an Apple Watch with watchOS 26 or later, and Persi working [on your iPhone](./phone.md).

1. Open Persi on the iPhone and sign in, if you have not yet.
2. Open Persi on the watch. If it is not there, install it from the Watch app on the iPhone.
3. If it says "Looking for iPhone…", bring the iPhone near. To check the link, tap the gear and
   look under **On this watch**. It shows the iPhone and how many of your computers are online.
4. Keep Persi open on the iPhone the first time you talk. The iPhone then asks to allow speech
   recognition, and the watch asks for its microphone.

The watch has no sign-in of its own. Everything goes through Persi on the paired iPhone, so keep the
iPhone near. Your computer must be on, awake and running Persi.

## Ask Persi something

1. Tap **Talk to Persi** and speak. Recording ends when you pause, or after 12 seconds.
2. Check your words under **Heard**.
3. Tap **Send**, **Say again** or **Discard**.

Persi reads the answer aloud and shows it on the screen. Then the watch listens again, so you can go
on. Tap the red **X** to stop.

For a quick look, tap **What needs me?**, **What's running?** or **What finished today?**. Tap
**Find a thread** to search by thread or project name.

To start from the watch face, touch and hold the face, then choose **Edit > Complications > Persi >
Talk**. A tap on it opens a new talk.

## Approve and answer

1. On the watch, open a thread under **Needs you**.
2. Read the request. Tap **Show details** for the rest of it.
3. Tap one of the choices on the card, such as **Approve** or **Deny**.

If the agent asked a question, pick a choice or enter your own under **Your answer**. Then tap
**Send answer**.

The watch handles commands, file reads and file changes. Requests to use an app, forms and very long
requests say **Answer on iPhone**.

## Hold a live conversation

**Live with Persi** lets you speak freely and interrupt an answer. It uses GPT-Live, so first
[save your OpenAI key](./phone.md#talk-live-with-gpt-live) on the computer that runs Persi.

1. Tap **Live with Persi**.
2. Wait for "Listening", then speak at any time, even while Persi answers.
3. Tap **Interrupt** to stop an answer, or **End conversation** to finish. On the watch's own
   speaker, the button works better than speaking over Persi.

You can lower your wrist and keep talking. If the watch says "Raise your wrist to continue", the
microphone is paused until you do. The talk closes by itself after 2 quiet minutes. The iPhone can
also end it in the background. Start it again on the watch.

Your speech goes from the watch to the iPhone, to your computer, then to OpenAI. OpenAI bills your
API account. The watch shares the phone's
[monthly and per-talk limits](./phone.md#what-live-talk-costs). At the limit, live talk stops and
**Talk to Persi** still works.

## When the iPhone is locked

The watch can still talk to Persi if you turned on
[Talk while locked](./phone.md#talk-while-the-iphone-is-locked). Without it, unlock the iPhone
first. To open a thread live or answer an approval, unlock the iPhone. The watch can still show what
it loaded before, such as your thread list, and lets you pick another voice.

## Change how it talks

Tap the gear on the watch:

- **Persi's voice** sets the voice of **Live with Persi**, on the watch and the iPhone.
- **Speed** sets how fast **Talk to Persi** reads answers. **Speak replies** turns reading off.
- **Talk to** picks Persi or a project's coordinator.
- **Hands-free** listens again after each reply. It is on by default.
- **Send after 3 seconds** sends your words without a tap. It is off by default.
- **Listen through iPhone** turns speech into text on the iPhone. The recording goes no further. If
  the iPhone cannot do your language, the watch uses its own dictation. It is on by default.
- **Sound check** plays 30 seconds of tones through the iPhone. It costs nothing.
- **Record a memo** records up to 6 minutes. Tap **Send to iPhone**. Then, in a chat on the iPhone,
  tap **+ > Voice or Video Memo > Use Watch memo** within 10 minutes, or the memo can be lost.

## Limits

- The watch does not work without the paired iPhone nearby.
- The **Needs you** and **Recent** lists show up to 12 threads each.
- Live talk needs your own OpenAI key. The rest of the watch app needs no key. What you ask Persi
  uses your agent plan as usual.
- If the computer is set to answer with an ElevenLabs voice, ElevenLabs gets the text of spoken
  answers and bills your account there.
- There is no version for Android watches.
