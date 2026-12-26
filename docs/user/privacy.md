# Data and privacy

Persi keeps your chats, files and settings on your own computers. This page covers what AI providers
receive, which reports and usage data Persi can send, and how to turn them off. The switches are in
**Settings > App > Data & privacy**.

| Data                                                  | At first   | How to stop it                                                |
| ----------------------------------------------------- | ---------- | ------------------------------------------------------------- |
| [Crash and error reports](#crash-and-error-reports)   | **On**     | **Send crash and error reports automatically**                |
| [Product usage data](#product-usage-data)             | Off        | Nothing to do. A setting on the server turns it on            |
| [Team usage](#team-usage)                             | Off        | **Share daily usage with my team**                            |
| [Voluntary support report](#voluntary-support-report) | Never sent | You save a file and decide who gets it                        |
| [Context for a turn](#what-providers-receive)         | Each turn  | Every turn sends it to the provider that runs it              |

## What stays on your machines

Chat history, uploaded attachments, server settings, provider activity and diagnostic logs are
stored on the computer that runs the thread. Drafts, preferences and cached interface data can also
stay on the device you use to view it. Drafts can include prompts, attachment details and selected
terminal text.

Local logs and terminal output can contain conversation content, paths or other sensitive data. Do
not share a whole logs directory without looking through it.

## What providers receive

In every agent turn, the provider that runs it receives the context that turn needs. You start most
turns yourself. [Routines](./routines.md), automatic reviews and repairs start turns without you, and
a [fallback](./usage-subscriptions.md) can move a turn to another provider you allow.

Persi also asks a model to write commit messages and pull request descriptions. That model, or its
fallback, receives parts of your code changes, also when a thread [opens its pull request by
itself](./pull-requests.md).

Connected services receive the requests that you or your agents make. They have their own privacy policies, and the settings on
this page do not change how they handle or keep your data.

## Crash and error reports

When the desktop app or the server crashes, or a turn fails, Persi sends a short report to
`relay.spec-weave.com` by itself. This is **on by default**, so failures can be found and fixed
without you having to file them. The iPhone and Android apps send none.

### Turn them off

1. Open **Settings > App > Data & privacy**.
2. Turn off **Send crash and error reports automatically**.

The setting belongs to each machine, so check every machine you use. You can also set
`STUDIO_CRASH_REPORTS=false` in the environment the server or the desktop app starts in, and restart
it. On macOS and Linux the desktop app also reads this variable from your shell profile, for example
`~/.zshrc`. On Windows, set it as a user environment variable. [Team rules](./team-rules.md) with
`telemetry.export: false` turn reports off too, and so does a rules file that cannot be read. In
these cases the switch is locked.

When reports are off, Persi sends nothing and writes no report files.

### Where reports go

The Persi relay runs on Cloudflare. It checks each report again, adds the country the request came
from, and writes one log line. Nothing else stores the report. It is deleted when Cloudflare's log
retention ends.

Sending is best effort and never slows down startup or shutdown. A report saved by a crash waits for
the next start, for at most 7 days. Any other report that cannot be sent is dropped.

To send reports to your own server instead, set `STUDIO_CRASH_REPORT_URL` to its https address. Persi
uses only the host and port, and posts to `/v1/crash-reports` there.

### What a report contains

Each report is a small JSON object of at most 16 KiB:

- `installId`: a random id made once per installation and kept in a file in the app's data folder.
  It is not your account id and is not linked to it.
- `machine`: the operating system, the architecture and the first characters of a hash. The hash is
  made from the install id and the machine name together. The machine name itself is not sent. The
  label stays the same for one machine, so reports from it can be recognized as belonging together.
- `surface` (desktop or server), `kind` (for example uncaught exception or turn failed) and
  `category`, the type of failure.
- `appVersion`, `os`, `osVersion` and `arch`.
- `provider` and `model`, only when an agent turn failed.
- `errorName`, `message` and `stack`: the cleaned error. In messages, paths become `<path>`, file
  names `<file>`, server names and URLs `<host>`, a failed command line `<command>`, and quoted text
  other than a plain identifier `<redacted>`. A stack line keeps the function name and the code
  file, not its folder. Your user name, the computer's name, secrets, email addresses, ids and IP
  addresses are replaced before anything leaves the machine.
- `detail`, a few short values such as an exit code, and `count`, how many identical reports were
  folded into this one.

A failed turn sends no `message` and no `stack`, because a provider's error text can quote a prompt
or a reply.

Reports never include prompts, responses, file contents, account ids, conversation, thread or
project ids, or raw paths. Names and secrets are removed from error text by rules, so this is best
effort: an unusual error message can still carry a name or value the rules do not recognize. Turn
reports off if that is not acceptable for your work.

## Product usage data

Persi collects no product usage data unless the person who runs the server turns it on. There is no
built-in place to send it to. While it is off, Persi does not read the providers' account files for
it and creates no id.

If it is on, events include the provider, model, reasoning effort, permission mode, turn result,
duration and the main agent's token totals, tied to a hashed account or installation id. They do not
include prompts, responses, file contents, sign-in tokens, conversation ids or what subagents wrote.

**Data & privacy** shows what the selected server had set when it started. An older server shows
unknown until you update it. The page shows settings, not proof that an event arrived.

To turn collection off, set `STUDIO_TELEMETRY_ENABLED=false` or remove it, and restart the server.
Setup for people who build or run Persi for others is in [Product
analytics](../internals/product-analytics.md#turn-collection-on).

Local tracing and OpenTelemetry export are separate from this. The page shows whether trace, metric
or log export is set up. If you set up an exporter, it can carry diagnostic information to the
collector you chose.

## Team usage

**Team usage** is off by default. When you turn on **Share daily usage with my team**, this machine
sends your team a small summary, usually no more than once an hour. Saving the settings or a new day
(UTC) can send one sooner. It holds a label for the machine, which is its name until you change it, each provider account's label
and plan, how much of its limits is left, and today's counts of limit hits, handoffs and provider
switches. It goes to your organization on verified-skill.com or to an address your team runs. It
never sends prompts, code, file names, project names or credentials. **What would be sent** shows
the exact summary.

## Voluntary support report

Use this when someone who helps you asks for details about your setup. Nothing is uploaded.

1. Choose **Preview diagnostic report**. Your account needs permission to read diagnostics on that
   machine.
2. Read the exact JSON.
3. Check **I reviewed this report and want to save a copy** and choose **Save report**. This saves a
   JSON file on your device. You decide whether and where to share it.

The report has the app and server versions, operating system and architecture, diagnostic export
settings, trace counts and totals for each type of failure. It leaves out error text, raw logs,
prompts, responses, files, attachments, credentials, ids, paths, connection addresses and process
commands. The failure totals describe a sample, not every failure on the machine. If you switch
machines or make a new preview, you review it again.

## Open source licenses

Persi includes software and assets made by others. To read their license and attribution notices:

- On web and desktop, open **Settings > App > General**, find **Open source licenses** under
  **About** and choose **View licenses**.
- On Android, open **Settings** and choose **Open-source licenses** under **About**. The iPhone app
  has no licenses page.

Each row names the license, the version when known and the parts of Persi that use the item,
including optional device tools that Persi installs only when you need them. Select a row to read
the full notice, or search for a package, version, license or part of the app.
