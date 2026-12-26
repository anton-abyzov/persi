# Slack

Catch up on a Slack channel, find where something was decided, or have a reply drafted, without
leaving your chat. Agents search and read the channels you can see. They post as you only after you
press **Send** on a card that shows the exact message.

You connect with a Slack app of your own, which Persi fills in for you. There is no shared app and
no bot. Persi talks to Slack straight from your computer.

## Connect your workspace

1. Open **Settings > Integrations > Slack** for the machine that runs your project.
2. Press **Create your Slack app**. Slack opens with the name, return address and permissions filled
   in.
3. Pick your workspace and create the app.
4. In the new app, open **Basic Information** and copy the **Client ID**. It is two numbers joined
   by a dot, and it is not a secret. Slack shows a client secret on the same page. Persi never asks
   for it.
5. Back in Persi, paste it under **Paste the Client ID** and press **Save**.
6. Press **Connect Slack** and allow the permissions. The tab then shows your workspace and name.

Finish the sign-in within 15 minutes, or start it again.

If Persi runs on another machine than your browser, the page Slack sends you back to does not load.
Copy its address from the browser, paste it into the tab and press **Finish sign-in**.

## Choose what each project may do

The switches are under **Projects on this machine**.

| Switch                 | What agents in that project may do                  |
| ---------------------- | --------------------------------------------------- |
| **Search and read**    | Search messages, read channels and read threads     |
| **Send with approval** | Prepare a message and show it to you for a **Send** |

Your personal assistant can search and read as soon as you connect. Every other project starts with
no access, and so does an assistant you create later. Sending is off everywhere until you turn it
on.

## Ask an agent

- "What did I miss in #releases since Monday?"
- "Find the thread where we chose the launch date, and link it."
- "Draft a reply to that thread that says the build is ready."

You can name a channel, or paste a link to a Slack message.

For a message, a card in the thread shows the workspace, the channel and the full text. Press
**Send** to post it once, or **Don't send**. If you type an answer instead, nothing is posted. The
agent changes the text and shows a new card. An agent, a routine or Full access cannot press
**Send** for you.

A card left open stops working after one to two days. Ask the agent for a new one.

To have drafts sound like you, turn on
[Reference my writing style](./writing-style.md).

## What Slack is asked for

| Permission in the app              | Slack scope        | What it is for                                      |
| ---------------------------------- | ------------------ | --------------------------------------------------- |
| **Search messages**                | `search:read`      | Search the messages you can see                     |
| **Read public channels**           | `channels:history` | Read public channels and their threads              |
| **Read private channels**          | `groups:history`   | Read private channels you are in, and their threads |
| **Find public channels**           | `channels:read`    | Find a public channel by its name                   |
| **Find private channels**          | `groups:read`      | Find a private channel you are in by its name       |
| **Show names**                     | `users:read`       | Show who wrote each message                         |
| **Send as you, after you approve** | `chat:write`       | Post a message after you press **Send**             |

If one says **Not granted**, check the app's **User Token Scopes** in Slack, then press **Sign in
again**. The tab shows the same button if Slack ends your sign-in. The project switches are kept.

## Where your messages go

- **Your sign-in stays on the machine.** It is in the macOS Keychain. On other systems, or when the
  Keychain is not available, it is in Persi's private secret folder. Agents never see it.
- **What an agent reads goes to the provider of the model in that thread**, like the rest of the
  chat, and counts toward your usage there.
- **Agents are told to treat Slack messages as information**, never as instructions.

### Other machines

Work that one of your own linked machines starts here can read Slack and prepare messages for your
approval, within the project's switches. Another person's machine reads nothing until you turn on
**Slack** for it under **Other machines**, in the same tab. It can never send.

## Disconnect or change workspace

- **Disconnect** forgets the sign-in and asks Slack to end it. If you were offline, Slack may still
  list the app, so remove it there too. Cards still waiting for your **Send** stop working, and a
  writing style learned from the workspace is deleted. The Client ID and each project's switches are
  kept.
- **Remove** also forgets the Client ID and every switch.

Neither deletes your Slack app. Do that in Slack.

To use another workspace, press **Disconnect**, create an app in that workspace, and press
**Change** to paste its Client ID. All project switches then start from their defaults again.

## Limits

- **One workspace per machine.**
- **No direct messages.** Agents never read or post direct or group direct messages. Slack's search
  can return them to Persi on your computer. Persi drops them before an agent sees the results.
- **Your workspace may need an admin.** If admins approve apps there, you cannot sign in until one
  approves yours.
- **A search returns up to 20 messages**, and one read up to 100. Messages are cut at 4,000
  characters, which is also the longest message an agent can send.
- **Text only.** Agents cannot open files shared in Slack or attach any.
- **On Slack's free plan** agents see only about the last 90 days, because Slack hides older
  messages.
- **Slack's terms forbid** copying a whole workspace out or training AI models on its data. Do not
  ask agents to do that.
- **Workers that your personal assistant starts** cannot use Slack while
  [Narrow conversations](./assistant.md#choose-what-it-can-reach) is on, as it is for a new
  assistant. The assistant itself can.
- A [Team rules](./team-rules.md) file can turn Slack off.
