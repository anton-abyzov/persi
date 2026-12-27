# Working with threads

Threads let you run several tasks side by side, each with its own conversation and
agent. Use a new thread for a separate task. To let threads that build something work on
their own branch, in their own folder, turn on **Use worktrees** in
**Project settings > Environment**. Questions and reviews still use the project folder, unless you ask
for a worktree. A small change usually does too, but it gets its own worktree when another thread is
already working in the project folder. Look for the change on that thread's branch.

## Find your threads

On web and desktop, the sidebar lists your projects and chats. A project's **Threads**
tab groups its threads by what they need, so the ones that wait for you come first. See
[What each group means](#what-each-group-means).

These shortcuts work on web and desktop. Use `Cmd` on macOS and `Ctrl` on Windows and Linux:

| Press                  | To                                   |
| ---------------------- | ------------------------------------ |
| `Cmd/Ctrl+Shift+S`     | Resolve or reopen the open thread    |
| `Cmd/Ctrl+Shift+P`     | Pin or unpin the open thread         |
| `Cmd/Ctrl+Alt+Shift+N` | Go to the next thread that needs you |

A thread's menu also has **Move thread…**, **Switch model and continue…** and
**Keep ready to move**, which [move work between machines and
models](./portable-handoffs.md). **Adversarial review** asks a model from another family
to check the thread's work. See [Review the work](./reviews.md#have-another-model-check-the-work).

## What each group means

A project's **Threads** tab shows these groups from top to bottom. A group without threads is
hidden, and a click on a heading folds or opens it. **Resolved** starts folded.

![A project with its coordinator on the left. The Threads tab on the right lists three threads under Needs you and one under Finished, not resolved](../images/coordinator/team.webp)

| Group                      | What it tells you                                                                                                                                                                        |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Needs you**              | The thread cannot go on without you: an approval, a question, a sign-in, a proposed plan or a usage limit you must decide about.                                                         |
| **Failed**                 | The last run broke, ran out of memory or hit a usage limit, or work it started has stalled.                                                                                              |
| **Working**                | The agent is working now.                                                                                                                                                                |
| **Waiting**                | The agent waits for something else, such as another thread, a subagent, a background task or a pull request it watches. The row says what. You do not have to act.                       |
| **Stopped**                | You or someone else stopped the run, or its queued messages are on hold.                                                                                                                 |
| **Planned & paused**       | The thread has not started yet, or it is snoozed or paused.                                                                                                                              |
| **Unknown & offline**      | The app cannot reach the thread's machine, or its state is not known.                                                                                                                    |
| **Finished, not resolved** | The last run ended and nothing is left open, but you have not resolved the thread. **Ready to resolve** marks the ones with a sign that the work is done, such as a merged pull request. |
| **Resolved**               | The work is done and out of your way.                                                                                                                                                    |

Failures older than 7 days are folded behind one line, such as **3 older**, so they do not push your
running work down. They are not deleted or resolved.

To see chats in the same groups, open **Filter and sort chats** beside **Chats** in the sidebar and
choose **Group by**, then **Status**. In the phone apps, a project's **Threads** screen uses the
same groups.

## Follow the workers of a project

In a project you talk to its coordinator, and it starts worker threads for the tasks. Each worker it
starts appears as a card under the message that started it, so you can follow the work without leaving
the conversation.

![A request for two things, and the two threads the coordinator started for them, one waiting for approval and one working](../images/coordinator/ask-and-team.webp)

A card shows the worker's name, what it is doing, its plan progress when it has a plan, and what it
is waiting for. Click the card to open the worker beside the conversation. What you write there goes
straight to that worker, not to the coordinator.

The card offers the next step when there is one:

- **Create PR** commits, pushes and opens a pull request. It shows when the worker has changes that no
  pull request holds yet.
- **View PR** opens the pull request.
- **Resolve conflicts** asks the worker to repair a pull request that conflicts with its base
  branch.

The same workers are listed in the **Threads** tab. To let finished workers open or merge their pull
requests by themselves, see [From finished work to a merged pull request](./pull-requests.md).

## Start a thread

In a project, ask the coordinator for a thread. Press **+** in the **Threads** tab, say what you
want, and name a model or branch if it matters.

To go on in a branch a thread already uses, open that thread's menu and choose **New thread on**
followed by the branch name. This adds the branch to the coordinator's message box. Write the task
and send.

### Start without a project

A thread does not need a project. Without one it is a chat. To start one, choose **New chat** in the
sidebar, press `mod+alt+n`, or choose **New thread without a project** in the command palette. It
starts on your current machine; before sending, pick another machine from the machine menu to move
it there.

Picking a project in the heading opens its coordinator. Your text stays in the chat. To move a chat
you have sent, use **Move to project…** in its menu.

Each thread without a project works in its own folder under `~/.specwithcode/scratch` (the
`scratch` folder of your Persi data directory), named after its date, the first words
of its first message, and a short id, like
`2026-09-25-convert-these-pngs-to-webp-a1b2c3d4`. Deleting a thread does not
delete its folder at once. Persi deletes a folder that nothing uses once it has not
changed for 14 days, unless it holds media, large files or Git work that exists nowhere else.
You can change this in **Settings → Machines → Storage**, under **Delete old scratch folders**.

Branch, worktree, and diff controls stay hidden because
these folders are not Git repositories. This is unavailable when the data
directory itself sits inside a Git checkout.

### Move between Chats and a project

To put a chat into a project on the same machine, open its menu and choose **Move to
project…**. It keeps its conversation and its folder, leaves **Chats** and is listed with the
project's threads. From its next turn it uses the project's settings, instructions and memory.
Tick **Also keep it in Chats** to list it in both places.

To take a thread out of its project, open its menu and choose **Move to Chats…**. It becomes a
chat without a project and keeps its conversation, subagents and the folder it works in. The
project's goal, instructions, memory and knowledge no longer reach it. What it already read
stays in the conversation, and reports it saved stay with the project. You can move it back to
that project later and it goes on as the same thread. In any other project it starts over as a
new thread.

A chat that is working when you move it into a project goes on working, unless it starts over as a
new thread. **Move to Chats** needs the thread and its helpers to be idle. It also needs the
project's folder if the thread or a helper works in that folder.

Nothing moves while an active routine posts to the thread or while its machine is offline. When the
move keeps the same thread, a routine that posts to one of its helpers stops it too. Pause that
routine or choose another thread for it, then move this one. Persi leaves the thread where it is
and says why. A project's coordinator and your personal assistant's topics cannot move.

To change only where a project's thread is listed, choose **Show in Chats** or **Show only in
the project** in its menu. The phone apps show where a thread belongs but cannot move it.

### Start in the background

In a new chat, press `Cmd+Enter` on macOS or `Ctrl+Enter` on Windows and Linux to send it and open
another new chat. In a project, ask the coordinator for several tasks. It can run them side by side.

### Try one task on several models

1. Turn on **Use worktrees** in **Project settings > Environment**.

   ![The Use worktrees switch, on, in a project's Environment settings](../images/several-models/worktrees.webp)

2. Ask the coordinator to start one thread per model, each in a new worktree, and name the models.
   Say "in a new worktree": without it, a small task may run in your project folder.
3. Before you compare, check that each thread has its own branch. Turn on
   [Composer context](./appearance.md#composer-context) to see it below the message box.
4. Ask the coordinator to compare the results. It can start one more thread that checks each branch
   and says which one to merge.

![A comparison of the same fix by Opus 5.6 and GPT-6.3 Astra: what each changes, its size, its tests and what an empty cart shows](../images/several-models/compared.webp)

With **Sidebar (legacy)** on, you can also **Shift-click** several models in a new thread of a Git
project. It is under **Legacy features** in **Settings > App > General**.

## Pin and reorder threads

Pin a thread from its menu to mark it as one to keep. A pinned thread is never resolved
automatically. Resolving a thread yourself removes its pin.

On web and desktop, unpinning, resolving, snoozing, and archiving a thread each show
a notification with **Undo** for five seconds. Undo restores the thread's previous
state, including its pinned position, and reopens an archived thread you were
viewing. With **Sidebar (legacy)** on, discarding an unsent draft works the same way: Undo
brings back its text and attachments. `mod+z` triggers the most recent Undo when no text field is focused; see
[Keybindings](./keybindings.md#commands-with-special-behavior).

In the phone apps, open a thread's menu to pin, unpin, resolve or reopen it. You cannot
change the order there.

To generate a fresh title from the conversation, open a thread's menu and choose
**Regenerate title**. The action is unavailable while title generation is in progress
or when the connected environment needs a server update.

Agents connected through Persi can also rename a thread, regenerate its title, or link
and unlink a pull request. These changes appear on all your devices.

A thread a coordinator or agent starts is named after the lasting goal it owns, not the
wording of the first request. A deadline at the end of the name an agent passes, such as
"in 3 hours" or "by Friday", is left out, and a thread started without a name gets a
generated title from its task. Agents are asked to rename a thread when its job changes.

### Use the inbox sidebar

The inbox sidebar is one thread list with pinned, active, snoozed and resolved sections.
It is off by default. On web and desktop, turn on **Sidebar (inbox)** in
**Settings → App → General**, under **Legacy features**. The rest of this section and
[Fold working threads](#fold-working-threads-beta) apply only to that sidebar.

Pinned threads stay above your active work. Pinning or unpinning a thread keeps the
sidebar at your current scroll position instead of following the thread to its new
place in the list.

You can drag files from your computer onto any thread row:
the thread opens and the files are attached in its composer, ready for
your next message. The same per-message file limits apply as when attaching
files directly; see [Attach files](./composer.md#attach-files).

Drag a thread between sections to change its state. Drag a thread up into
the pinned section to pin it at the spot you drop it; drag a pinned thread down into the active
list to unpin it. Dragging a thread onto the **Resolved** header resolves it, and dragging a resolved
thread into the active list reopens it. A snoozed thread can be dragged out of the snoozed
shelf, which wakes it, but threads cannot be dragged into the shelf because snoozing needs a wake
time. Dragging a pinned thread out of the pinned section does not ask for unpin confirmation.
When you cross into another section, the dragged thread shows the action the drop performs.
When there are no pins, drag to the top edge to pin a thread.

Drag within the pinned or active section to change its order. Drops into either section keep
the position you choose. The server saves the order, so it survives a refresh and appears in
your other connected browsers and desktop apps.

Press a thread's resolve button and drag up or down to
resolve every thread in that section between it and the one you release on.
The reopen and wake buttons work the same way in their sections.
Press `Escape` while dragging to cancel.

New threads appear above the active threads you have arranged. Resolving clears a thread's active
position, so reopening returns it to the top. Pinning and snoozing preserve its active
position until you move it again. Thread activity does not change the order. The resolved shelf
is ordered by when each thread was resolved.

If dragging is unavailable for one environment, update the Persi server running in that
environment. Pinned and active reordering require server support. Threads from older servers keep
their default order until the server is updated.

### Fold working threads (beta)

In the inbox sidebar, turn on **Settings → App → General → Working section (beta)** to move
threads that are working or monitoring into a collapsed **Working** section below the active
list. A thread returns to the top
of the active list when it finishes, fails, or needs an approval or answer. The Working section
lists the thread you last sent work to first. Pinned threads stay in the pinned section. Each
device keeps its own choice.

While this is on, the active list is ordered by when each thread last came back to you, so you
cannot drag or move threads within it. Your saved order returns when you turn it off.

## Resolve finished work

Choose **Resolve thread** from its menu to move finished work out of the active list
without deleting the conversation. **Reopen thread** restores it to active work
and prevents automatic resolving until new activity resumes the usual rules.
Resolving an idle thread yourself dismisses unanswered async questions without
sending an answer or restarting the agent. Resolving also closes the thread's
terminals that wait at an idle prompt, and keeps their output. A terminal that
runs a command, such as a dev server, stays open.

A thread is never resolved because it is inactive. With **Auto-resolve verified merged
threads** on, which is the default, a thread is resolved once every relevant pull
request is merged and the work is verified. Each pull request must show passing checks
and an approved review. "Verified" means the latest turn recorded the push, the merge,
the deployment and the check that it works. A merge alone keeps the thread active.

Work in progress, pending questions or approvals, a pull request watch and live
background work prevent automatic resolving. An old merged pull request does not resolve
work you resumed after it merged.

To keep one thread from being resolved automatically, open its menu,
choose **Auto-resolve behavior**, and pick **Disabled**. The current option is checked. Pick
**Enabled** to return to the usual rules. You can still resolve, snooze and archive the thread
yourself while it is disabled.

Change these rules in **Settings → Projects → Threads** on web and desktop.
They continue to run when your apps are closed. A change applies to every machine that is
connected. Mixed values show where your machines disagree. Offline machines
and older servers keep their previous values. Changing a rule does not reopen
threads that are already resolved.

## Link a pull request

The server finds the PR for each unresolved thread's saved branch, even when your
apps are closed. Resolved threads keep their saved links. Update the server if
automatic branch links do not appear.

On web and desktop, right-click a pull request link in a thread and choose
**Link to thread** to select a different PR. Use **Unlink from thread** on the
same link to return to the branch PR, if one exists.
Automatic resolving waits for the linked pull request.

## Find and reference work

On web and desktop, open the command palette with `Cmd/Ctrl+K` to search threads
across connected environments. Message search starts after two characters and
includes your messages and final agent responses.

Before you type, the palette lists up to 8 projects first: the current project,
then the projects with the newest thread activity, then the rest in sidebar order.
Return opens the first one. Actions and recent threads follow. Type to search all
projects together with commands and threads.

Use **Settings → App → Keybindings** to find or customize shortcuts for searching files
and copying a thread reference. A copied reference uses the thread's pull request
link when available, otherwise its thread ID. See [keybindings](./keybindings.md)
for custom configuration.

## Inspect agent work

**Limited** means the provider stopped on a usage or rate limit. The conversation
keeps the provider's explanation. Retry after the limit resets, or switch to
another provider instance.
On web and desktop, press **Resume** in an empty composer to continue a limited
or interrupted turn manually.
Queued messages stay saved while the limit blocks the thread. They run after
the continuation finishes. If the queue was held by a restart, resume it then.

When the provider reports a reset time, tick **Auto-continue when the limit resets**
to schedule a continuation. Untick it to cancel. **Auto-resume limited
threads** in **Settings → Projects → Threads** on web and desktop schedules limit stops
by default and is on unless you turn it off.
The environment must be running when the reset arrives; it resumes overdue
continuations after a restart. Sending a new message, archiving, or resolving the
thread prevents a pending continuation from starting.

Choose **Snooze until reset** to hide the thread until its allowance returns.
Snooze and auto-resume are independent: snooze alone wakes the thread without
sending a message; enabling both wakes and continues it. **Wake now** cancels
the snooze. Enable **Snooze limited threads** in **Settings → Projects → Threads** to
snooze limit stops by default. Providers without a reset time offer manual
retry and the normal snooze choices.

On web and desktop, use **Agents** to follow work delegated to subagents.
Stop on a thread also stops the subagents it delegated to.

Subagent threads started by the agent can't take messages; message the parent
thread instead. When such a subagent needs an approval or an answer, the parent
thread asks for it.

Expand a tool call in the conversation to see its full command and output.
Summaries shorten shell wrappers and can still describe the latest call after it
finishes; the call's own result shows its status.

## Snooze until later

Choose **Snooze → Custom…** from a thread's menu to pick a date and time in your
local time zone, or a duration in minutes, hours, or days. Durations start when
you confirm; one day means 24 hours. On web and desktop, you can also snooze
several selected threads together. Choose **Wake thread** to bring a thread back early.
