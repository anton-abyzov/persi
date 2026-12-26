# Permission modes

Permission modes let you decide when an agent must ask before it runs a command or changes a file.
Choose a mode in the message composer; it applies to that thread.

Set the default for new threads in **Settings → Projects → Threads → New threads → Permissions**.
Projects can override the environment default. New threads use this setting rather than the
mode of the thread you were viewing. The initial default is **Full access**.

Changing the machine default leaves existing threads as they are. Changing a project's permissions
also changes its existing threads, archived ones too. A thread that is working gets the new mode
after its current turn finishes.

| Mode                  | Behavior                                                                              |
| --------------------- | ------------------------------------------------------------------------------------- |
| **Supervised**        | Requests approval for commands and file changes.                                      |
| **Auto-accept edits** | Approves file edits automatically; other actions can still require approval.          |
| **Auto**              | Uses the provider's automatic review to approve routine actions and ask about others. |
| **Full access**       | Allows commands and edits without approval prompts.                                   |

![An approval request shows the exact command, with Approve, Always allow this session, Decline, Switch chat to Full access and Cancel](../images/approvals/request.webp)

Approve or reject requests in the conversation to let the agent continue. Permission modes do
not prevent the agent from asking questions about the task.

![A question card with three answers, the first one marked Recommended](../images/coordinator/decision.webp)

On **Full access**, agents take the recommended option, say what they chose and keep going, and
Persi refuses avoidable question cards (such as ordinary window management, routine process-step
approvals, agent-written brief gates and verified duplicate cleanup) at the card boundary. Agents
still ask before public posts, new spend, data migrations, sign-in or payment changes, discarding
unique or unsaved work, deleting cloud resources, another person's device, protected system prompts
(lock screen, Touch ID, passwords, Keychain, System Settings, macOS privacy permissions), and any
limit you set. A sign-in already saved on the machine needs no question when the agent uses it in
its own app for the task you gave. Ordinary computer use (minimizing, moving, resizing and restoring
windows including Finder, switching apps, opening files and players, then restoring windows without
closing unsaved work) needs no question either. Git work for that task (commits, branches, pushes,
pull requests and a repository's own Git settings) needs no question: when an instruction file such
as `AGENTS.md` says to ask before Git operations, or never to commit or push without approval,
giving the task counts as that approval. Agents also do not add unrequested stop gates to briefs
they write for other agents, and never escalate an agent-written gate on an ordinary reversible step
to you. An outright ban, such as "never push to main", and any limit you set for the task still
hold. Input the work can finish without, such as rotating a password, is listed in the final report
as a recommended follow-up. The other modes, and plan mode, ask as before.

Providers take a new mode on their next turn. On **Full access**, Persi approves the
command, file and permission requests a turn still sends, including ones left from before the
thread was raised, and MCP server requests that only ask you to confirm. It checks again every two
minutes and retries an answer that failed. Questions, sign-ins and MCP requests that ask you to fill
in fields still come to you. The project permission picker next to the coordinator shows the mode
the coordinator runs in.

Workers that a **Full access** coordinator starts, delegates, forks or launches on another machine
run on Full access too, even when the project default is lower. A coordinator never gives a worker
more access than it has, and a machine's access setting still caps workers there. A machine
handoff carries the coordinator's mode to the project it moves to.

A thread that waits on you shows **Needs you** and is listed in **Needs you**. A thread with
nothing in progress that stays quiet for 30 minutes is listed as stalled. An approval or a
question left for 30 minutes without activity no longer holds back an automatic update: the update
stops that turn so it can continue later, and asks the question or approval again after the
restart. A thread you resolved or archived never holds an update back. Sign-ins still hold updates
until you sign in.

## Provider differences

Providers enforce permissions differently. Some read-only actions can proceed in **Supervised**.
**Auto** uses automatic review on Codex, Claude, Cursor, and Grok; providers without an equivalent,
including OpenCode and Antigravity, fall back to asking. On Grok, commands its review blocks come
to you for approval.

Grok offers no **Auto-accept edits**. A Grok thread already set to it runs in **Supervised**. Grok
file-change approvals offer **Allow all edits this session**. Its command approvals have no
session-wide choice, because Grok would remember that command for the whole project.

ACP Registry agents run their own tools in their own mode; Persi answers their approval requests
by the permission mode. See [ACP Registry permissions](./providers-acp.md#permissions-and-terminals).

Antigravity can still send native approval requests in **Full access**; Persi approves its
command and file requests. It only offers remembered approvals for actions that support them.

See the [provider guides](./install.md#providers) for setup and provider-specific limits.
