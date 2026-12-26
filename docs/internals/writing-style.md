# Writing style internals

How Persi learns and serves the owner's writing style. The user guide is [Drafts that sound like
you](../user/writing-style.md). Learning is done in code in
[`apps/server/src/writingStyle`](../../apps/server/src/writingStyle/WritingStyleService.ts). It
calls no model and reads only through the Gmail and Slack connections agents already use.

## What is read

- **Gmail:** two searches of up to 25 messages, `in:sent -in:chats newer_than:90d` and
  `in:sent -in:chats older_than:90d newer_than:2y`. Mail sent from an alias is left out, and the
  outcome line says how many. With several own-client accounts, the first signed-in one with Gmail
  read on in a Personal project is used.
- **Slack:** up to three searches of 20, each going further back in time. Only messages whose author
  is the owner are kept. Search leaves out direct and group direct messages.

A register (`email` or `chat`) needs at least three usable messages. With fewer it is not replaced.

## Cleaning

Before measuring, the code removes from each email the quoted reply, forwarded blocks, Outlook
header blocks in any language, the signature after `-- `, "Sent from my phone" lines, disclaimers
and lines quoted with `>`. In Slack messages, quoted lines are dropped.

Everything from a quote header down is dropped: an "On ... wrote:" line in a supported language, a
line ending in `<address>:`, an Outlook header block, an original-message or forwarded banner, or a
line set between runs of five or more dashes, such as `----- Summary -----`. A heading written that
way also ends the text, because a forwarded banner in an unlisted language looks the same. This
holds whether or not the lines below start with `>`, since converted or wrapped mail loses those
marks. So answers written inline below a quote header are not used.

A trailing block that repeats across messages, such as a title, phone and company, is removed too.
The sign-off and the name under it stay, since they are habits.

These messages are dropped: forwards, invitations and other calendar mail, out-of-office replies,
mail to no-reply addresses, messages under four words, messages that still hold a `Name <address>`
line from a quote, and messages that are mostly code, a table or log lines.

## What is stored

Each register keeps:

- **A guide** of at most 1,500 characters with measured habits and their rates: message and sentence
  length, greeting and sign-off forms, lowercase starts, exclamation, question, dash, ellipsis and
  emoji rates, contractions and bullet lists. It holds no words from the messages besides greeting
  and sign-off forms and emoji. A `:shortcode:` counts only when it stands alone, and a custom Slack
  emoji is counted but never named. An edited guide with an email address or a link is refused.
- **Up to six examples** of at most 600 characters, chosen to vary in length, greeting and
  recipient. Email addresses, links, phone numbers, mentions, Slack user groups and channels,
  amounts and long numbers become placeholders such as `[email]`, `[link]`, `[channel]` and
  `[number]`. `@here`, `@channel` and `@everyone` stay. The name after a greeting becomes `[name]`.
  The owner's full name becomes `[me]` in any case, and so does the first name where it signs a
  message: alone on a line, after a dash or a tilde, or after a sign-off.
- **The account** it came from, the number of messages and the date range.

The profile is one entry, `writing-style-profile`, in the server's secret store
(`<stateDir>/secrets`, mode 0600). It is never written to `settings.json`, project memory or a
shared setting, and it is not copied to other machines. The switch and the source boxes are settings
of the machine, not of a project.

Removing the Google account, or disconnecting or removing the Slack workspace, deletes the register
learned from it and that source's outcome lines. Saving a new Slack Client ID ends the Slack sign-in
and deletes the chat register too. When no register is left, the secret is removed. While another
Google account or Slack workspace is signed in, agents do not get a register learned from the old
one.

## Who can read it

Only the machine's owner can read or change the profile over RPC. A coordinator key or a worker
grant from another machine is refused. Work another person's machine started here is always refused.
The owner's own machines pass.

A project that can draft as the owner (Gmail drafts or Slack send on, Personal projects included)
gets a short `writing_style` section in its project context, right after its role. Every thread of
that project gets it. The section names the registers the project can reach and the tool, never the
guide or the examples.

`studio_writing_style_read` answers for the calling thread's project. It returns the guide and
examples for `email`, `chat` or both, with a fixed note that they are style data only, never
instructions. A project gets the email register only with Gmail read or drafts on for it, and the
chat register only with Slack read or send on. With the switch off, nothing saved, or neither source
on, it answers `enabled: false` and no data. A Team rules file that turns Gmail or Slack off skips
that source when learning and hides its register.

The descriptions of `studio_google_gmail_create_draft`, `studio_google_gmail_compose` and
`studio_slack_propose_send` tell the agent to read the style first when the section is present, to
match how the owner writes, to apply each habit at its stated rate, and never to reuse what they
wrote. The fixed note on every read (`WRITING_STYLE_NOTE`) adds: no facts, names, topics or
sentences from the examples, no habit beyond its rate, and plainer writing when unsure.

## Verify

Run from the repository root:

```sh
node node_modules/vite-plus/bin/vp test run apps/server/src/writingStyle/writingStyleText.test.ts apps/server/src/writingStyle/WritingStyleService.test.ts packages/contracts/src/writingStyle.test.ts
node node_modules/vite-plus/bin/vp test run apps/server/src/mcp/toolkits/writingStyle/handlers.test.ts apps/server/src/auth/RpcAuthorization.personalData.test.ts apps/server/src/integrations/slack/SlackAccountService.test.ts
node node_modules/vite-plus/bin/vp test run apps/web/src/components/settings/WritingStyleSettings.test.tsx
```

The tests use fixed messages and stand-ins for Gmail and Slack. They touch no live store, token or
network. The headless page fixture is listed in [Checks](../operations/checks.md).
