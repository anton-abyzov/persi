# Your personal assistant

Ask Persi, your own agent in the sidebar, about everyday things: what is in your calendar, which
mail needs a reply, where that document is. It remembers what you tell it, can brief you every
morning, and sends an email only after you choose Send.

It needs no project folder and no Git. Its conversations are called topics.

## Start

1. In the sidebar, open **Persi**. If you see **Personal assistant** with **Set up** there instead,
   press it, then type a name or keep Persi.
2. Type in **Ask Persi anything**. For example: "Remember that I work from home on Fridays" or "Plan
   a birthday dinner for eight people".
3. Start a new topic when the subject changes. With Persi open, press `Cmd+K` or `Ctrl+K` and choose
   **New topic in Persi**.

Persi keeps its memory between topics. [What every agent should know](./project-memory.md) explains
how memory works and how to read or change it.

You can also ask from other places: [any app on your computer](./quick-ask.md), [your
voice](./calls.md), the iPhone and Android apps, or [Telegram](./telegram.md).

## Connect Google

Persi can use Gmail, Google Calendar and Google Drive. You connect through Persi's own registration
at Google, the shared client, or through one you create yourself, your own client.

|          | Persi's shared client                        | Your own Google client                               |
| -------- | -------------------------------------------- | ---------------------------------------------------- |
| Calendar | Reads events                                 | Reads events                                         |
| Drive    | Reads only the files you choose              | Searches and reads all of Drive                      |
| Gmail    | Sends mail you approve. **Cannot read mail** | Reads mail, saves reply drafts, sends if you approve |
| Setup    | Sign in with Google                          | About ten minutes in Google Cloud, free              |

1. On the computer that runs Persi, open **Settings > Persi > Google account**.
2. For the quick way, go to step 3. To let agents read mail, press **Use your own OAuth client** and
   follow the steps on the page.
3. Tick what you want to allow. Reading is ticked already. **Send mail you approve**, or **Draft
   replies (you send)** with your own client, is not.
4. Press **Connect Google** and approve in the browser. If Google says it has not verified Persi
   yet, choose **Advanced**, then **Go to Persi**.
5. With the shared client, press **Choose Drive files** and pick the files agents may read.

Your assistant can then read what you granted. For drafts and sending, also turn on **Send approved
mail** or **Draft replies** under **Persi** on the same page. Your code projects start with no
access. Turn on what each one needs under **Projects on this machine**.

**Add another Google account** adds more, such as work and personal, up to 10 in all. The [Google
account reference](../studio/google-account.md) covers default accounts, permissions and sign-in
from another device.

## What it asks before it sends

Agents cannot send mail by themselves. When a message is ready, a card in the topic shows the
sender, the recipients, the subject and the whole text. Only you can answer it.

- **Send** sends exactly that text.
- **Don't send** leaves it unsent.
- To change it, type what should be different. Persi writes a new version and asks again.

One card holds up to five messages. With your own client, a reply draft stays in Gmail after it is
sent, so do not send it again there.

Agents cannot delete mail, answer invitations, change events or edit files in Drive through this
connection. To make drafts sound like you, turn on [your writing style](./writing-style.md).

## A briefing every morning

When Persi may read your calendar or your mail, it adds a routine called **Proactive briefing**.
Every day at 08:00, on the clock of the computer that runs it, you get:

- up to five messages that need your reply,
- up to five other things that need your attention,
- your schedule for the day.

If Gmail drafts are on, it also prepares replies and ends with the card to send them. Without mail
access, the briefing covers only your calendar.

Tell Persi what to change: "always show mail from my accountant", "mute this newsletter" or "fewer
items". To change the time, pause it or delete it, open **Settings > Projects > Routines**. A
briefing you delete does not come back. There are [more ready-made
routines](./routines.md#start-from-a-template), such as email triage and monthly tax prep.

## Choose what it can reach

Open Persi, press the gear for **Project settings**, and open one of these tabs:

- **Services** lists the accounts Persi may use, such as Google, Slack, Notion and Todoist. Notion
  and Todoist each need a token from your account and Node.js on the computer. After you connect
  one, tick the tools Persi may use and press **Save allowed tools**.
- **Environment** holds the folders Persi may use and the switch **Narrow conversations**, which is
  on for a new assistant. With it on, the workers Persi starts cannot use Gmail, Calendar, Drive or
  connected services. If Persi runs on Claude, its own chats also have no command line and write
  only in Persi's folder.

Persi sends work only to projects inside its folders. **Use all my projects…**, under
**Environment**, lets it send work to your other projects too, after you confirm on a card. That
works only while Persi runs on Claude with **Narrow conversations** on.

Persi can also read the threads of your projects, even outside its folders, to tell you how they are
going. To keep it out of a project, open that project's **Project settings > General** and turn off
**Persi can read and send work here**. A project marked **Shared or work project** starts with it
off.

To hide Persi, turn off **Settings > Persi > Persi > Personal assistant**. Its chats are kept.

## The same Persi on every computer

The switch **Use my Persi on**, followed by the computer's name, gives you one Persi with the same
memory, instructions and name on each computer you choose. It is in **Settings > Persi > Persi** and
off at first. [Use one Persi on every machine](./add-a-machine.md#use-one-persi-on-every-machine)
has the steps.

Google sign-ins stay on each computer, and routines such as the briefing run on one of them. To
carry on a chat elsewhere, [copy it into a new
topic](../studio/aide-chat-separation.md#continue-on-another-machine).

## Disconnect Google

In **Settings > Persi > Google account**:

- **Disconnect** forgets the sign-in, asks Google to end it and keeps your project switches for next
  time. If you were offline, check your Google Account's list of connected apps and remove Persi
  there too.
- **Remove**, at the bottom of the page, forgets every account, your own client and every switch.

## Limits

- **What leaves your computer.** Persi reads Google directly from your computer, and the sign-in
  stays there. What an agent reads becomes part of its conversation, so it goes to the AI provider
  that runs Persi.
- **Cost.** The Google connection is free. Topics and the briefing use your AI provider's plan, like
  any other thread.
- **Mail:** plain text only. Attachments are listed, not opened.
- **Calendar:** your main calendar only.
- **Drive:** text from Docs, Sheets, Slides and text files. For other files Persi sees only the
  details.
- **Other computers.** Work that your own linked computers start here can use what the project may
  use. Work from other people's computers reads none of it until you turn a source on under **Other
  machines**, and then it can only read.
- A [team rules file](./team-rules.md) can turn Google off.
