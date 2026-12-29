# Move work between machines

Continue a chat on another of your machines. Persi checks the destination, brings
the conversation over and goes on there. Viewing a chat from another device does
not move it. This is a checked handoff, not migration of a live process.
Credentials remain on each machine.

To move one chat, open its menu and choose **Move thread…**. You can also open
the machine menu under its message box and pick the other machine there.

![The machine menu under a chat's message box, with Move to Home Mac](../images/move-thread/menu.webp)

The chat goes on with its conversation and file changes. Its folder must be a Git
repository. **Bring back** returns it.

![The same chat on Home Mac: it ran the tests there and knows what was fixed before the move](../images/move-thread/continued.webp)

To move several,
choose **Move running threads…** in the project's machine menu. It lists the
project's threads that can go and hands them off together. Review the source,
destination, project folder and readiness before you confirm.

When you leave the computer you are at, choose **Leave this machine…** in the same
menu. It covers every project there: running and queued threads and routines go to
the machine you pick. Before you leave, the window shows what
moves and what stays.

Preparing or copying a project folder does not start work or move an existing
thread. You can move threads between machines. A coordinator does not move: each
machine runs its own. Existing Stop holds and destination permissions still
apply. When moving several threads, check each outcome; partial success does not
mean every thread moved.

In **Settings → Machines** you can turn on **Keep threads ready to move**, choose
an **Away target** and choose what happens **When this machine wakes**.

## Context in portable handoffs

Persi transfers conversation context when you switch providers, continue through a portable
restart, or use a fork that the provider cannot resume itself.

Short conversations transfer intact. For longer conversations, Persi favors recent requests and
answers, the original request, and relevant activity such as command outcomes. Selected messages
keep their full text, order, and user or assistant role, including partial work from failed or
interrupted turns. Your new request stays separate and is never shortened to make history fit.

Codex receives historical messages directly when its installed version supports that operation.
Other providers receive the same selection as attributed conversation context. A handoff does not
copy the outgoing provider's reasoning, tool-call state, or attachments.

The handoff includes references to omitted history. The agent can use Persi's thread-reading tool
to retrieve saved messages and activity, including the remainder of a long item. For an important
constraint, you can still repeat it in your next message. A handoff is a budgeted selection, not an
agent-written summary.

## Two Claude accounts

Moving a thread between two Claude instances with different config homes (two subscriptions) does
not go through a handoff. Persi copies the native session, `projects/<folder>/<session>.jsonl` and
its subagent folder, from the home that ran it last into the other home and resumes it there, so
the whole conversation, tool state included, carries over. Switching back copies the newer
transcript back. The provider's prompt cache belongs to the account, so the first turn after a
move is uncached either way. When the transcript cannot be found, the switch falls back to the
budgeted handoff described above.

## Context limits

A handoff must leave room for existing provider context, your request and attachments, instructions,
tools, and subsequent work. If even its retrieval references cannot fit, Persi reports an error
instead of shortening your request. Compact the target conversation or select a larger-context
model before trying again.

Server operators can set `STUDIO_CONTEXT_HANDOFF_TOKEN_CAP` to change the initial history allowance
(default 16,000; clamped to 1,024–64,000). This is an upper bound, not a provider context-window
guarantee. Text accounting conservatively charges one token per UTF-8 byte, including attribution
and JSON escaping. Imported history has a separate 64,000-byte ceiling; your current input and
attachment payloads do not consume that ceiling.

Persi uses available capacity information for your selected model and options, together with
provider context telemetry. Starting a fresh provider conversation clears prior usage, while keeping
known model capacity. Changing models or context-window options discards stale usage and compaction
thresholds.

When no capacity information is available, Persi assumes a 128,000-token window. It reserves at
least 16,000 tokens, or a quarter of the window when larger, for instructions, tools, and subsequent
work. Images reserve an estimated 8,192 tokens each, independent of their file size; other
attachments reserve 4,096 each for their references. Existing context is estimated from saved
activity when usage telemetry is unavailable. Known smaller windows still constrain the handoff.
These are fallback estimates, not exact token counts. Image resolution, custom models, and hidden
native context can differ, so the provider may still reject an input.

## Moving a project between machines

A project keeps one identity across machines, and each machine has its own folder for it. To add
the project to another machine, open the machine menu under the project's message box and choose
**Add to another machine…**. Pick the machine and check **Folder on &lt;machine&gt;**; **Browse…** picks
another folder.

Choosing a folder copies nothing yet. **Copy to &lt;machine&gt;** compares the two sides and shows a
review before anything is written. See
[Add or sync a project on another machine](./moving-a-project.md).
