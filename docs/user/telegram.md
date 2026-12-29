# Telegram

Send your project work from Telegram and get the answer in the same chat. Your routines' results
arrive there too, and so does a notice when an agent is waiting for you. You use your own bot, and
the work runs on your computer.

Your messages go to the project's coordinator, the main agent that plans the work and hands it out.
Choose your personal assistant for everyday errands, or a code project to check on its work while
you are away.

## Connect your bot

1. In Telegram, message **@BotFather**, send `/newbot` and copy the token it gives you.
2. On the computer that runs the project, open **Settings > Persi > Messaging**.
3. Paste the token under **Bot token**.
4. Choose a **Project** and press **Connect bot**.
5. Scan the QR code with your phone and start the chat, or send the bot the `/start` line that the
   page shows.

The bot answers **Paired**, and the page shows the chat it is paired with.

The code works once and expires in 30 minutes. If it expires, press **Save** to get a new one.

If the bot says the project has no coordinator yet, open the project in Persi once so it starts.

## What you can send

| You send                    | What happens                                                                        |
| --------------------------- | ----------------------------------------------------------------------------------- |
| Any text                    | It becomes a message to the coordinator. If it is busy, your message waits its turn |
| `/status`                   | Shows the project, whether the coordinator is working, and how many messages wait   |
| `/help`                     | Shows what the chat can do                                                          |
| A photo, file or voice note | Nothing is passed on. The bot says that only text works                             |

A message from your phone never interrupts work in progress.

## What comes back

- **Answers** to what you sent from Telegram. If the coordinator hands the job to workers, its
  answer after they report back arrives too.
- **Routine results** from every [routine](./routines.md) in that project on this computer. Each one
  starts with the name of the routine's thread, so you can tell them apart. You need no extra
  setting.
- **Failures.** If one of these runs fails, the chat says so. A run you stop sends nothing.
- **Waiting notices** when any thread in the project needs your approval or an answer. You answer in
  Persi, not in Telegram.

Answers to what you write in Persi itself, on the computer or in the phone app, are not repeated in
the chat. One exception: when a worker reports back to the coordinator, the coordinator's answer is
sent to Telegram, wherever you started the work.

Only the last message of each run is sent, as plain text. A long one arrives in numbered parts.

## Pause, change or remove it

In **Settings > Persi > Messaging**:

- **Pause it.** Turn off **On** and press **Save**. Persi stops listening and sends nothing. The
  pairing is kept. Turn it on and press **Save** to continue.
- **Change the project.** Choose another **Project** and press **Save**. The same chat now goes
  there.
- **Use another Telegram account.** Press **Unpair chat**, then pair with the new code.
- **Remove it.** Press **Remove**. Persi forgets the token and the pairing. The bot stays in
  Telegram until you delete it with **@BotFather**.

Telegram holds undelivered messages for up to 24 hours. What you send during a pause, or while the
computer sleeps, becomes work when Persi listens again. Older messages are lost.

To stop only the routine results, pause the routine under **Settings > Projects > Routines**. That
also stops its runs.

## Who can reach your computer

Your computer calls Telegram. Nothing on it is opened to the internet. Only the one private chat
that sent the code is accepted. After that, the bot ignores everyone else without a reply.

The bot token is kept on your computer and is never shown again. Your messages and the answers pass
through Telegram, which stores them on its servers. Do not send passwords or keys in the chat.

## Limits

- **The computer must be on, awake and running Persi.** An idle computer can fall asleep, and then
  it reads your message only when it wakes. **Keep awake while sessions work**, in **Settings >
  Machines > Updates** in the desktop app, does not prevent this: it holds off sleep only while an
  agent works and, by default, only on a power adapter. If you need answers at any hour, stop the
  computer from sleeping in its own system settings.
- **An answer is sent once.** If Telegram cannot be reached at that moment, the answer does not
  arrive later. Read it in Persi.
- **One bot, one private chat and one project** for each computer. Groups do not work.
- **Text only**, in both directions.
- **Each message is a turn for the coordinator.** It counts toward your usage with the provider of
  its model, like a message in Persi.
- A [Team rules](./team-rules.md) file can turn Telegram off. The pairing stays and works again when
  the rule is removed.
