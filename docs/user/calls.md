# Talk to Persi

Call a project's coordinator, the agent that runs the project for you. Say what you need and hear
the answer. On a Mac or a Linux computer your voice is turned into text on that computer, and the
standard voice is free. You can also talk to Persi from your phone.

To have your words typed into a message box, use [dictation](./composer.md#dictate-a-message). To
have Persi point and click on your screen while you talk, use [Persi Jarvis](./computer-use.md).

## Start a call

Use the desktop app on macOS or Linux.

1. Open a project, or Persi, your [personal assistant](./assistant.md).
2. In the message box, press **Voice**, the sound wave icon, and choose **Call the coordinator**. In
   Persi's own chat it says **Call Persi**.
3. The first time, read **Allow voice?** and press **Allow and call**. macOS then asks for the
   microphone. On Linux, Persi first downloads about 268 MB of free speech files, once, from Hugging
   Face and GitHub.
4. When the bar above the message box says **Listening**, speak.
5. Pause for a second. Your words are sent as a normal message, and the coordinator starts to work
   on it.
6. Listen to the answer. To cut it off, just start to speak.
7. Press **Hang up** when you are done.

**There is no check before your words are sent.** What Persi heard goes out at once and can start
work. Approvals and questions still need your answer in the chat.

The bar shows what was heard. **Mute** stops it listening until you press **Unmute**. **Stop
speaking and listen** ends a long answer. The whole conversation stays in the chat, as if you had
typed it.

## Choose the voice that answers

Hang up first. Then open the **Voice** menu and choose **Voice settings**.

| **Voice service**                     | What you get                                       | Cost                          |
| ------------------------------------- | -------------------------------------------------- | ----------------------------- |
| **On this Mac · Free**                | A voice installed on your Mac                      | Free                          |
| **On this computer · Free**, on Linux | One local voice, in English                        | Free                          |
| **ElevenLabs · Your own key**         | Three ready voices, or any voice from your account | ElevenLabs bills your account |

**For the free voice**, choose a **Speaking pace** and press **Preview free voice**. On a Mac you
can also choose a **Local voice**. For a richer one, download an Enhanced or Premium voice in macOS,
under **Accessibility > Read & Speak** (**Spoken Content** on older versions). Press **Save voice**.

**For ElevenLabs**, paste your API key, choose a **Reply voice** and press **Save voice**. **Custom
voice…** takes a voice ID from your ElevenLabs voice library. To go back and delete the key, open
**Advanced**, press **Remove saved key and use free voice**, then **Save voice**.

The choice applies to every project on that computer.

## Help it hear you

- **Language.** Calls listen in the language set in **Settings > Persi > Persi > Dictation
  language**. **System** follows the computer. On Linux, **Detect from speech** works out each
  phrase, but it is slower and can turn noise into words.
- **Names and terms.** In **Voice settings**, open **Advanced** and fill in **Your vocabulary**, one
  term per line, then press **Save voice**. For a word it keeps getting wrong, write what it hears
  and what you mean: `pasta => Postiz`. The list stays on this computer.

## Talk from your phone

In the iPhone or Android app, open any chat and tap **Talk live with Persi**, the wave button in the
message box. You talk to your assistant, not to the thread on screen.

**To stop on iPhone**, tap the button while Persi listens. A tap while Persi speaks only cuts that
answer short, and the phone listens again, so tap once more. **To stop live talk on Android**, tap
**End**. **Stop reply** keeps listening.

[Persi on your phone](./phone.md#talk-to-persi) has more ways to talk.

There are two engines, under **Voice > Engine** in the phone's **Settings**:

- **Built-in** is free. Your phone turns speech into text.
- **GPT-Live** is a live conversation you can interrupt. It uses your own OpenAI key.

To use GPT-Live, you save an OpenAI API key on the computer that runs Persi. Your other paired
computers may copy that key without asking, so read
[Talk live with GPT-Live](./phone.md#talk-live-with-gpt-live) first. It has the warning and the
steps. A phone where you never picked an engine then switches to GPT-Live by itself. To go back to
the free one, choose **Built-in** on the phone.

Persi stops GPT-Live at $10 a month and 20 minutes a conversation. It counts $0.05 for each minute
of talk. That is Persi's own estimate: your OpenAI bill has the real amount. Each computer counts for
itself, so two computers can each reach $10. A ChatGPT plan does not pay for it. The phone shows
this month's **GPT-Live spend**.

## Where your voice goes

| You use                  | Your voice goes to                                                                    | The answer is spoken by                                                   |
| ------------------------ | ------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| Desktop call, free voice | Your computer only                                                                    | Your computer                                                             |
| Desktop call, ElevenLabs | Your computer only                                                                    | ElevenLabs, which gets the answer as text                                 |
| Phone, **Built-in**      | Your phone. If it cannot do your language itself, Apple's or Android's speech service | Your phone, or ElevenLabs if you chose it on the computer                 |
| Phone, **GPT-Live**      | OpenAI, through your computer                                                         | OpenAI, or ElevenLabs if you chose one of its voices as **Persi's voice** |

The phone also has **Transcribe with ElevenLabs**, off at first. When it is on, **Built-in** sends
your voice to ElevenLabs, on your account there.

What you say also reaches the AI provider that runs the coordinator or Persi, as text, under your
plan with it. GPT-Live passes on only what needs your projects, mail or calendar.

API keys are kept on your computers. A paired computer that may change settings on this one copies
the OpenAI key by itself, so your phone can use it there too. The ElevenLabs key stays on the
computer where you saved it.

## Limits

- **No calls on Windows or in a browser.** The **Voice** menu is not shown there.
- **Calls are off until you allow them.** To take that back, turn off **Settings > Persi > Persi >
  Voice calls with the coordinator**. Persi then asks again before the next call or dictation.
- **Long answers are cut** at about 700 characters. Code, tables and web addresses are not read out.
  You then hear "The rest is in the chat."
- **One phrase can last a minute.** After that, Persi sends what it has.
- **It does not listen while the coordinator works.** After five minutes it stops waiting, and the
  answer comes in the chat.
- **On a Mac, Apple's speech recognition must support your language.** macOS may download it first.
- **On Linux**, the free voice speaks English only. You need a 64-bit Intel, AMD or ARM processor.
  Intel and AMD ones must support AVX2.
- **Calls use your AI provider's plan**, like typed messages.
- A [team rules file](./team-rules.md) can turn off ElevenLabs and GPT-Live.
