# Drafts that sound like you

When an agent writes an email or a Slack message for you, it can follow the way you write: your
greeting, your sign-off, how long your sentences are. Persi learns this from mail and Slack messages
you sent, on your own computer, without asking an AI model.

It is off until you turn it on, and it learns only when you press **Learn now**.

## Set it up

You need at least one of these first:

- **Gmail**, connected with your own Google client and with mail reading on for your assistant. The
  shared client cannot read mail. See [Connect Google](./assistant.md#connect-google).
- **Slack**, connected, with reading on for your assistant. See [Slack](./slack.md).

Then, on the computer that runs your project:

1. Open **Settings > Persi > Writing style**.
2. Turn on **Reference my writing style**.
3. Under **Learn from**, keep **Gmail (sent mail)**, **Slack (your messages in channels)** or both.
4. Press **Learn now**.

The page then shows how many messages were used from each source, or why a source was skipped. Press
**Learn now** again when you want a fresh style. Persi never does that by itself.

## Check what it learned

There is one style for **Email** and one for **Chat messages**. Each has:

- **Style guide**: up to 1,500 characters about your habits, such as how you open, how you close and
  how long your messages are. Edit it and press **Save**. It cannot hold an email address or a link.
  Your edit stays until the next **Learn now**, which waits until you save or cancel an open edit.
- **Examples**: up to six short messages of yours. Email addresses, links, phone numbers, mentions,
  amounts and long numbers are replaced with placeholders such as `[email]`. Other words stay as you
  wrote them, so read the examples. Press **Remove** next to one you do not want to keep.

**Delete** removes one style. **Delete profile** removes everything that was learned.

## Use it

Ask as usual: "Draft a reply to the last mail from the landlord." If the project may draft mail or
send Slack messages, the agent is told to read your style first. Facts, names and promises should
come from your request, not from the examples.

Nothing changes about sending. You still press **Send** on a card for each message. See [What it
asks before it sends](./assistant.md#what-it-asks-before-it-sends).

## What Persi reads

- **Gmail:** up to 50 messages you sent in the last two years, at most 25 of them from the last 90
  days. Only mail sent from the connected address counts, not mail from an alias.
- **Slack:** up to 60 messages you wrote in channels. Slack's search can also return direct messages.
  Persi drops them on your computer and does not learn from them.

Quoted replies, forwarded mail, signatures, invitations, automatic replies and very short messages
are left out. Each style needs at least three messages it can use. With fewer, Persi keeps the
earlier style and tells you.

## Where it is kept

- The style stays on the computer where you pressed **Learn now**. It is not copied to your other
  computers, and only the owner of that computer can see or change it.
- No AI model takes part in learning. When an agent drafts for you, the guide and the examples go to
  the AI provider that runs that agent.
- Only projects with Gmail access get the email style. Only projects with Slack access get the chat
  style.
- If you remove the Google account, or disconnect or remove Slack, the style learned from it is
  deleted.

## Limits

- **It is an imitation.** Read each draft before you send it.
- **Email and Slack messages only.** Agents do not use it for their own replies, commit messages or
  pull requests. Those have [their own setting](./source-control.md#create-a-pull-request).
- **One style for everyone you write to.** There is no separate style for each person.
- **Slack's free plan** finds only about the last 90 days of messages.
- A [team rules file](./team-rules.md) that turns off Gmail or Slack also turns off that style.
- **Cost:** learning is free. Drafting uses your AI provider's plan as usual.
