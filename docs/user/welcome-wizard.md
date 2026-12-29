# Welcome wizard

The welcome wizard gets Persi ready for its first task. It signs you in, sets
up an agent, lets you choose what agents can use and imports your projects. It
opens on a new installation, or when you connect to the hosted app for the
first time. Existing workspaces skip it.

Setup has at most four stages, in this order:

| Stage                          | Required?                                                                                | What it settles                                                       |
| ------------------------------ | ---------------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| **Sign in** (or **Computers**) | Optional, recommended                                                                    | Your Persi account, this machine's link and your other machines       |
| **Agents**                     | The one stage that asks for something: one agent ready, or **Continue without an agent** | Installing and signing in to an agent                                 |
| **Access**                     | Optional                                                                                 | What agents can use: files and commands, your browser, the Mac's apps |
| **Projects**                   | Optional                                                                                 | Importing projects and their conversations                            |

Every other stage is passed with one press that changes nothing: **Use without
an account**, **Continue**, or **Do not import projects**. Nothing is granted,
paired or turned on unless you press that row's own button. You can go back to
an earlier stage from the progress bar or with **Back**.

## Sign in

In the desktop app, setup starts with **Sign in to Persi**. One
account links all your machines and your phone. Once you are signed in, this
machine links by itself, and the card
**Let another of your machines run work here** lists your other machines. If
this machine already holds an OpenAI key for live voice, the machine you allow
can copy it without asking. A newer key or removal here also replaces or deletes
that machine's own key. If either machine has ever held such a key, first read
[what pairing does to it](./add-a-machine.md#the-openai-key-for-live-voice). Then pick the machine that should start work here and press
**Allow**. If this is your first machine there is nothing to choose, so
continue. See
[Add a machine](./add-a-machine.md) for what a main machine does.

After setup, open Persi on your phone and sign in with the same account.
On iPhone, tap **Connect your computers** to reach sign-in. On Android, tap
**Continue with Google** or **Continue with GitHub** on the welcome screen.
Choose **Connect with a QR code or link** on Android only if you want to
[connect without an account](./remote-access.md#connect-without-an-account).
See [Link your phone](./phone.md#get-the-app-and-link-it) for the next steps.

**Use without an account** skips this stage. You can sign in later from the
account button.

## Computers

When there is no Connect sign-in, for example in the hosted app, the first
stage is **Computers** instead. Select one or more computers to set up. If you opened Persi directly from a
server or the desktop app, that computer is already connected and selected.
It is identified by its name, which may differ from the device running your
browser.

You can add more computers before continuing:

- **Persi** connects computers that are signed in to your account.
  [Install the CLI](./install.md#command-line) and run `persi connect` on each
  computer you want to add, then start Persi or run `persi serve` so the
  computer stays available.
- **Add a computer** connects directly to a server on your network. Start the
  server with `persi serve --host <address>`, then run `persi pair` and paste
  the connection link. If you use Tailscale, you can instead start it with
  `persi serve` and run `persi pair --tailscale`.

This connects computers so you can open and set them up from here. To let a
coordinator on your main machine start work on another computer, also add it
as a worker: see [Add a machine](./add-a-machine.md).

Saved computers and computers discovered through Persi are selected by
default. Uncheck any you do not want to set up; this does not disconnect them.
Continue when your selected computers are connected. Setup checks
agents across the selected computers, then offers project import grouped by computer.

If Persi cannot confirm the workspace during startup, the setup flow shows
**Still connecting** instead of opening the app. Select **Reload** to try again.

If Persi cannot read your saved settings, it shows **Could not read settings**.
Select **Retry** after storage becomes available. Setup does not replace
unreadable settings with defaults.

## Agents

Persi looks for every agent it supports on each selected computer and lists
the ones it finds. **Sign in** starts that agent's own sign-in: a browser
page, a code, or its command in a panel under the list.
**Install and sign in** appears when Persi can install the agent for you. It
uses the vendor's own installer, so later updates work in Settings.
**Show command** gives the command for a terminal. You can add other providers
later in **Settings > Providers**.

Under the agents, the step says whether the computer has Git, Node.js,
SpecWeave and GitHub's `gh`, and offers to install what is missing where it
can. On a Mac or Linux, a checkbox makes `claude`, `codex` and `specweave`
work in Terminal too. It adds one marked block to your shell startup file. You
can turn it off in **Settings > Machines > Updates**.

The setup terminal uses the home directory and environment configured for the
selected provider instance. Sensitive values remain redacted in Settings and
terminal metadata while the terminal process can use them.

**Continue** is the filled button once one agent is ready. With none ready it
reads **Continue without an agent**: setup goes on, and you can add an agent
later in Settings > Providers.

### Models

Under each computer's agents, a **Models** block lists the three tracks that
computer will use, each in order: **Daily** for everyday work, **Complex** for
hard tasks and **Review** for the model that checks finished work. The lists
are fitted to the agents that are ready, so they change as you sign in. Each
line names its first three models, marks the first one **first** and counts the
rest, as in **+1 more**. A model carries its maker's mark when Persi knows the
maker.

- With no agent ready, the block reads **Ready once an agent is signed in.**
- A list that none of the ready agents can run reads **None of the ready
  agents runs a model on this list.**
- A review needs a model from a second family. With one family ready, the
  Review line reads **No reviewer yet** and names two agents that would add
  one. **Add one** moves to the first agent that is not ready.
- A Complex track you emptied reads **No models.** and says where hard work
  goes.

Under a Daily line that names models, one sentence says what happens at a
limit: **A thread on Daily stays on Daily when its model runs out.** In a
project on Tracks, a Daily thread that reaches a limit waits when the limit
resets soon. Otherwise Persi looks for the same model on another signed-in
agent, then for another Daily model with room, and the thread waits when none
has room. A Daily thread never moves to a model that is only on Complex or
Review. A list entry stands for every release of its model: when an agent
offers a newer release, the thread runs on that one, and **Settings > Models >
Tracks** shows it as **Follows newest**.

**Change** opens the **Settings > Models > Tracks** editor for that computer.
Nothing is saved unless you change a list there, and the block adds no step:
**Continue** works the same with or without it.

## Access

The Access stage, titled **What agents can use** (in the desktop app on a Mac,
**What agents can use on this Mac**), is a list. Each row says what it allows,
shows its current state, and has its own button. One row is open at a time.
**Continue** and Enter change nothing, so you can leave every row as it is.
The stage appears only when at least one row applies.

- **Files and commands.** Shown when Full access is recommended for a machine
  you are setting up. **Use Full access** lets agents edit files and run
  commands without asking each time. **Keep Supervised** (or **Keep current
  access**) leaves new chats as they are. **What it allows** explains it.
  Answering stays on this stage; the row then shows your answer with
  **Change**. After Persi reopens during setup, the row shows the
  answer without **Change** and points to Settings > Projects > Threads, where the
  setting lives. With several machines, the row names them. See
  [Permission modes](./permission-modes.md).
- **Your browser.** Pairs a Chrome profile so agents can work in your
  signed-in browser. Press **Set up**, add the extension, press **Copy code**
  and paste the code in the extension's page. See [Chrome for agents](./chrome.md).
- **Mac apps.** Screen Recording and Accessibility, which agents need to see
  the screen and click and type in any app. **Allow** opens the checklist.
  Screen Recording takes effect after Persi reopens: press **Quit &
  Reopen** and setup opens again on Access for the same machines. See
  [Computer use](./computer-use.md).
- **Your iPhone.** Shown on a Mac that has iPhone Mirroring. Agents can work in
  apps on your iPhone through it. See [Computer use](./computer-use.md#your-iphone).
- **Full Disk Access for agents (optional).** Last on a Mac. It explains the
  macOS switch and opens System Settings. See
  [Full Disk Access](./full-disk-access.md).

**Your browser**, **Mac apps** and **Your iPhone** act on the computer the
desktop app runs on, so they appear only in the desktop app. A browser tab,
even one on the same computer, shows only **Files and commands**.

## Projects

Persi finds directories that Claude Code or Codex has used. Git repositories
are listed first, newest activity on top. When the remote is on GitHub, the
group shows the repository as `owner/name`. Clones with the same remote share
one group. Directories that are not git repositories sit under "Other folders".

The default selection includes git repositories active within the last 30 days
with at least three conversations. Use the checkboxes, or "Select all" and
"Select none", to change the selection. Linked git worktrees, Codex scratch
directories under `Documents/Codex`, and anything under `Downloads` are not
offered.

![Choose your projects: two of three folders are selected, with the number of conversations in each](../images/welcome/projects.webp)

**Add a folder on this machine** takes any other folder on the computer. An
empty folder becomes a new project, and a box offers to start it with
SpecWeave.

A large or malformed history can reach the scan limit. Persi keeps the
projects it found and warns when projects or conversations may be missing.

Imported projects include Codex and Claude conversations active within the last
30 days. You can continue those conversations in Persi.

![After the import: both projects are in the sidebar, and shop-web lists its earlier conversations with their titles and model labels](../images/welcome/imported.webp)

Conversation import is best effort. Persi keeps the first user prompt and the
newest remaining visible user and assistant messages, with 200 messages total.
It omits tool activity and attachments. For Codex, it omits generated setup
context only when a canonical user event and a valid shared turn ID identify the
same user turn. Ambiguous legacy or response-only context stays in the imported
conversation so Persi does not remove user text. It reads one conversation at
a time. It skips files larger than 4 GiB and conversations whose text is
larger than 32 MiB. It ignores malformed records and skips unreadable or
unparseable conversations.

Each import attempt reads up to 100 conversation files and 4 GiB per project,
with up to 100,000 input records. Run import again to continue a large batch.
Completed conversations are not imported again. You can continue without the
remaining history.

**Do not import projects** finishes setup without importing. Navigation pauses
while an import is running.

The last step also offers the [command-line tool](./command-line.md).

## Nothing you skip is lost

Everything setup offers is also somewhere else:

- **Chrome:** Settings > Machines > Chrome, and the **Connect Chrome** card a thread shows
  when an agent needs Chrome and no profile is paired.
- **Mac permissions:** the computer-use card a thread shows when an agent
  needs Screen Recording or Accessibility, and Settings > Integrations > Agent
  computer access.
- **Full access:** the access picker in the composer, and Settings > Projects > Threads.
- **Full Disk Access:** Settings > Machines, and the card an agent raises
  when macOS refuses it a file.
- **Agents:** Settings > Providers.
- **Projects:** add or import a project from the sidebar at any time.

Setup does not remind you about anything you skipped.

## Quick guides

After setup, open **Quick guides** on **Overview** for three illustrated cards:
plan and verify an increment with SpecWeave, open and edit project artifacts, or
join a machine, sync project files and hand off unfinished work. You can reopen
the cards at any time.

## Guided tour

**Take the tour** in **Quick guides**, or in Settings > App > General > **Guided tour**,
walks through 14 stops on the real screens: projects and their chats, the
**Project** and **App** settings groups, skills (find, install, turn on per agent,
**Also add on**), the **Daily**, **Complex** and **Review** model tracks, one
chat's model, **Machines**, and moving work to another machine. Each stop has
**Back**, **Next** and **Skip tour**; the arrow keys move between stops and Esc
ends the tour. It changes nothing and never starts on its own. With one machine,
the machine stops explain what to do once you join another.
