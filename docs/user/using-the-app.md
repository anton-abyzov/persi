# Using the app

Persi runs coding agents such as Claude Code and Codex on your machines and keeps their threads and projects in one app. This is a short tour of what you do after [installing it](./install.md), with links to the page for each part.

Before the first task, install and sign in to at least one coding agent, for example Claude Code or Codex, and install git (on a Mac it comes with the Xcode Command Line Tools). You do not need a Persi account to use the app on one machine. [Signing in](./remote-access.md) is optional and only joins your machines and devices.

## The screen

The sidebar on the left lists your projects and threads. The open thread is in the middle. The panel on the right shows files, changes and the browser.

Press `Cmd/Ctrl+K` to open the command palette and search threads, projects and commands.

You can [choose how much of the agent's work you see](#choose-how-much-of-the-agents-work-you-see), from results only to every step.

## Threads, projects and machines

- **Start a chat** for a quick question: choose **New chat**, pick a model and ask. It needs no project. Plans, approvals, steering and queued turns work as in the agent's own app. A chat works in a plain folder without Git, so Persi cannot bring back a file the agent changed there. For files you may want to restore, use a project in Git, with [its own worktree](./thread-sidebar.md).
- **Start a project** when the work is bigger than one thread: give it a goal and let the coordinator hand tasks to workers. See [project orchestration](../studio/project-orchestration.md).
- **Add a machine**: run Persi on it, then pair it. Being reachable is not permission; every machine and browser is paired separately. To pair a browser:

  ```sh
  persi auth pairing create --ttl 5m --label "My laptop" --base-url http://127.0.0.1:8319
  ```

  The output is a credential. Keep it out of chat and screenshots.

Projects keep their coordinator in the main pane, with workers beside it. For short replies, use **Settings → Instructions → Response style → Concise**. If the coordinator's model is unavailable, open its model picker to **Check again**, choose another model, or open setup for that machine; checking availability does not resend your message.

The [project handoff model](../studio/logical-projects.md) keeps one named project and coordinator window across explicitly linked machines. Threads retain their execution machine and recorded model; earlier coordinator segments remain readable. Handoffs start a fresh provider session, and unreachable machines can have history that is temporarily unavailable. Existing independent projects require explicit association.

For umbrella projects with nested repositories, see [project transfer choices](./add-a-machine.md#projects-in-an-umbrella-folder).

With SpecWeave set up in the project, its plan, task evidence and handoffs are files in the repository, so any tool can continue the work with `specweave pickup` from [SpecWeave](https://github.com/anton-abyzov/specweave). Threads show that plan as they work; see [plan and progress in threads](../studio/plan-progress.md).

## Choose how much of the agent's work you see

A thread records what the agent did, step by step, so you can check its work. Three levels decide how much of that is on screen:

| Level            | What you see                                                                    |
| ---------------- | ------------------------------------------------------------------------------- |
| **Results only** | Messages, answers, file edits and what needs you. Most other activity is hidden |
| **Folded steps** | Finished turns and groups of steps are folded. This is the default              |
| **Everything**   | Every turn, tool call and thought is open                                       |

- **Every thread on this device:** set **Settings > App > Appearance > What threads show**. To move to the next level, press `Cmd+Option+O` on macOS or `Ctrl+Alt+O` on Windows and Linux. If the open thread has a level of its own, the shortcut changes that one.
- **One thread:** open the menu in the thread header and choose **This thread** under **Applies to** first. Then choose a level under **Conversation shows**. While **Every thread** is selected, a new level becomes the default for all threads that have no level of their own.
- **On the phone:** the menu of a conversation has the same choice under **Show**. To change the phone's default, open **Settings** and choose **Show** under **Conversations**.

The level changes only what you see, not what the agent does. Each device keeps its own.

### Read the activity log

On web and desktop, several steps in a row show as one summary, such as **Ran 2 commands and sent messages to 3 threads**. Open it to see each command or tool call with its input, status, exit code and output. For a command, the row shows the end of its output first. On a file change, use **Open diff** to review it.

- A group with many kinds of activity names up to two of them and counts the rest. Commands, file changes and work on other threads come before reads and status checks.
- Several messages to the same threads show both counts: **Sent 5 messages to 2 threads**.
- A failed call is not counted as a sent message or a created thread.
- Waiting for a thread does not mean that it finished. Asking a thread to stop does not mean that it stopped.
- When the details of a call are missing, the summary stays general instead of guessing a number.

## Access and permissions

The composer's access selector also controls a provider's **Allow All** setting. **Full access** enables it; all other access modes disable it. Agent mode and reasoning remain in the model-options menu. If the provider cannot confirm the permission change, the turn stops with an error. See [permission modes](./permission-modes.md).

## Providers and models

To connect Copilot, Grok or Gemini, use **Add or manage providers** in the model picker. [Provider setup](./providers-copilot-grok-gemini.md) explains installation, sign-in and model discovery; a connected usage source only reports quota.

The model picker distinguishes the coding harness from the model and its billing source. See the [harness integration guide](../providers/harnesses.md) for OpenCode, Pi, native adapters and verification limits.

In **Settings > Providers**, a CLI's update action opens a machine selection plan. Choose only this CLI here, or explicitly include eligible connected machines. The app uses each configured executable's owning installer and reports each outcome; see [provider updates](./updating.md#provider-clis).

## Usage limits

Automatic fallback requires an explicit configured choice before selecting ACP agents whose billing is unknown. See [when a provider runs out](./usage.md#when-a-provider-runs-out).

## Reports, skills and connections

HTML reports open from a compact preview into a focused reader. The conversation stays available through Show thread. See [visual replies](./html-renders.md).

Settings > Skills manages versions and agent visibility. Claude plugin skills use the whole-plugin control; disabled plugins stay visible so you can turn them back on or Undo. Version updates require a fresh preview if the registry changes before confirmation.

A project can add local MCP servers as connections. **Check connection** discovers their tools, and you grant each tool one by one; see [project orchestration](../studio/project-orchestration.md).

Search Settings for [MCP connections](../connections-library.md) to manage servers on each machine. Before adding a server, select **Check connectors** to see what Claude Code already has through claude.ai. On a web server’s row, open **Sign in once** for instructions or select **Check sign-in** to see which tools need approval. Project **Environment** also shows project declarations, overrides and tool grants.

## The local service

The local service listens on `http://127.0.0.1:8319/` and keeps its data in `~/.specwithcode`; installs that started before that default keep using `~/.specweave-studio`. The [command line tool](./command-line.md) is `persi`.

The app updates itself from the repository's releases. Turn that off in **Settings → Machines → Updates**, or set `SPECWITHCODE_DISABLE_AUTO_UPDATE=true` (the older `STUDIO_DISABLE_AUTO_UPDATE` is still accepted).
