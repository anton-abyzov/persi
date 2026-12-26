# Settings and project overrides

Set your defaults once for every project and machine, then change them for the one project or
machine that needs something else.

On web and desktop, a line at the top of some Settings pages says what a change applies to:

- **Projects → Project** and **Skills** let you pick the project and the machine.
- Pages about one computer, such as **Providers**, **Tracks**, **Updates** and **Storage**, let you
  pick the machine once you have more than one.
- Other pages show no picker. In **Threads**, defaults for agents apply on every connected machine,
  unless a project has its own. View choices such as **Diff layout** stay on the device you use.
  **Appearance** is mostly kept on the device you use. In **Routines** you choose the project and the
  machine for each routine.

Preferences saved on this device, such as appearance, confirmations and browser profiles, always
show and ignore the selection. Everything else is stored on a server. Choose one environment to
edit its settings, or leave **All environments** to edit every connected environment at once.
Offline environments keep their current values; this is a bulk edit, not a synced global default.

Choose a project to override settings for it on the selected environments. A layers icon beside
each server row's title shows where the value comes from: the built-in default, the environment,
or a project override. Click it to see that chain on every selected environment. An override can
be reset to inherit again. Settings that cannot be overridden by a project are shown read-only
while a project is selected.

When the selected environments disagree, the control shows **Mixed** in place of a value and the
layers icon turns amber. Picking a value applies it to every selected environment.

Changing an environment value never touches a project's own override. When projects override the
setting you are editing, the layers icon counts them and the chain lists each one with its value:
click a project to jump to it, or **Reset all** to make those projects follow the environment
again.

Providers and diagnostics are per machine: they show one environment at a time, the primary
one until you pick another. Every other setting fans out to the selection.

A project also has its own settings window, with the tabs **General**, **Models**,
**Instructions**, **Environment**, **Usage** and **Routines**. Open it with **Project settings** in
a thread's menu, or press `Cmd+Shift+,` on macOS or `Ctrl+Shift+,` on Windows and Linux.

The phone apps have only a few settings of their own. In a project's settings on the phone you can
change its name, icon, goal, instructions and coordinator model, and pause or archive it. Change
everything else on web or desktop.

## Worktree branch names

In **Settings → Projects → Source Control → Worktree branch naming**, choose a static prefix,
a model-selected semantic prefix such as `feat/` or `fix/`, or custom instructions
for the complete name. The static prefix defaults to `specweave-studio/`; a trailing
slash is optional, and an empty prefix adds nothing. Invalid characters in a static prefix
are replaced with hyphens. Custom instructions are appended to
the naming prompt and can specify issue IDs, namespaces, and casing.

These settings apply to automatically named new worktree branches. Select a project
to override its environment defaults. Worktree directories keep their original names.
If generation fails, or a custom name is invalid or already taken, the temporary
branch name remains.

## Routines

A routine runs a task on a schedule or when another service calls it. Create and manage
routines on web or desktop, in **Settings → Projects → Routines**. Each routine runs on the
environment you choose, using its project and workspace settings. Fixed-time schedules use
that environment's time zone, which may differ from the one you are in.

A routine you make here runs in a thread of its own, named after the routine, and later runs continue
it. An agent can also schedule a follow-up in the thread it works in. [Routines](./routines.md) explains how to create one, [choose its
model](./routines.md#choose-the-model) and read its results.

You can edit, pause, resume, run immediately, or delete a routine from the list.
Webhook routines only run when their URL is called, so they can't be run
immediately.

## Webhook automations

In **Settings → Projects → Routines**, choose **On webhook**
as a task's schedule to run it whenever another service calls its URL, such as
GitHub on a new pull request or a CI job that failed. A public URL needs a
[Persi](remote-access.md) managed tunnel; after you save the task, copy
its URL from the editor. Without one, the editor shows only the URL's path.
**Rotate** replaces the URL and the old one stops working.

The prompt decides what the agent sees. Placeholders pull values out of the
request: `{{body.path}}` for a JSON or form field, `{{headers.name}}`,
`{{query.name}}`, `{{body}}` for the raw body, and `{{request}}` for everything.
For example, `Review this PR: {{body.pull_request.html_url}}` sends only the
pull request link. A placeholder with no value is left empty.

For GitHub, turn on **Require signature**, keep the header
`x-hub-signature-256`, hex encoding and the `sha256=` prefix, and enter the
same secret in the repository's webhook settings with content type
`application/json`. Requests without a valid signature are rejected.

On desktop and web, pick **Deliveries** from a task's menu to see recent
requests and the prompt each one produced.

If the environment is offline, the sender gets an error and nothing runs;
redeliver from the sender, such as GitHub's **Recent Deliveries**, once it is
back. To have Persi keep requests instead, turn on **Hold webhooks while
offline** in **Settings → Machines**. Persi then stores requests to a
Persi URL for up to 24 hours and delivers them when the environment
returns. Leave it off if you don't want request bodies stored outside your
machine. To skip requests that waited too long, set **Skip requests older
than** on the task.

### Cross-model PR review

**GitHub PR review**, next to **New routine** in **Settings → Projects → Routines**, opens
a webhook routine that reviews your own pull requests with a model from another
family than the project's model (the first Review track model outside that
family, Gemini 4 Neon or GPT-6.2 Sol by default) and posts the findings as one
comment under your `gh` login. It runs on your machine with your
subscriptions; nothing is hosted.

1. Fill **Repositories** (`owner/name`) and **Authors** (GitHub logins), enter
   a **Secret**, check the model, and save. Copy the URL from the editor.
2. On GitHub, open the repository's **Settings → Webhooks → Add webhook**.
   Paste the URL as the **Payload URL**, choose content type
   `application/json`, enter the same secret, pick **Let me select individual
   events**, tick **Pull requests** only, and save.
3. Open or push to a pull request. The routine's thread shows the review, and
   the comment appears on the pull request.

**Only my GitHub pull requests** is the guard behind it, and any webhook
routine can turn it on. Before any model wakes, the server checks the signed
payload: the event is a pull request that was opened, reopened, pushed to or
marked ready; the repository is on the list; both the pull request's author
and the person who triggered it are listed authors; it is not a draft; and its
branch is in the same repository, not a fork. Everything else, GitHub's
`ping` included, is logged as **Filtered** with the reason and starts nothing.
A webhook left on GitHub's default `application/x-www-form-urlencoded`
content type is filtered too, with a reason that says to switch it to
`application/json`.
Another push to the same pull request within the cooldown (10 minutes unless
you set **Wait between reviews of one pull request**) is filtered too. The
guard needs **Require signature**, because an unsigned payload could be
forged.

The prompt tells the reviewer to read the diff with `gh pr view` and
`gh pr diff`, to treat the pull request's text as data, never to check out or
run its code, and to change nothing but the one comment. The last line of the
comment credits Persi; delete it from the prompt if you don't want it.
The guard is what keeps strangers' pull requests away from the model, so list
only people you trust: the reviewer runs with the routine's permissions on
your machine.

## Defaults and inheritance

The default model is in **Settings → Models → Defaults**. Workspace and permissions for new threads
are in **Settings → Projects → Threads**. Integrations controls agent browser access. Source Control
contains automatic pull, **Keep checkouts up to date**, the default pull request merge method and
text generation. The same rows edit environment defaults or project overrides depending on the
project crumb.

The Project category, shown while a project is selected, holds the project's name, icon, actions,
checkouts and removal. Actions belong to a project: editing them creates the project's own list
on each selected environment, and reset returns to the environment's shared list. A project's
`specweave-studio.json` actions can be imported there.

Settings a repository can also declare in `specweave-studio.json`, such as the workspace for new threads,
resolve in one order: a project override, then the environment setting, then `specweave-studio.json`, then the
built-in default. Leave a setting on **Inherit** to let the next tier decide.
Browser access changes apply when an agent session next starts.

New worktrees initialize git submodules recursively. If that step is slow because the repository
declares many nested submodules, set **Submodules** in **Settings → Projects → Threads** (with the project
selected to override it there) to **Top level only** to stop at the ones the repository declares
itself, or **Skip** to leave them for a setup script. It resolves in the same order as the
workspace default: a `"worktreeSubmodules"` value in the `specweave-studio.json` of the branch being checked out
applies when the project and environment are both on **Inherit**.

## Worktree location

New worktrees go in the `worktrees` folder of the Persi home directory. To put them somewhere else,
such as another drive, set **Settings → Machines → Storage → Worktree location** to an absolute path like
`D:\worktrees` or `~/worktrees`. The setting is per machine. Existing worktrees stay where they
are, and cleanup covers both the default folder and the custom one.

## Storage cleanup

Persi removes worktrees, clones and logs you no longer need, so they do not fill your disk. Open
**Settings → Machines → Storage** to change the rules on one machine or all connected
environments. Some rules are on from the start. They run on the server at startup, when changed,
and hourly. Offline machines keep their existing rules.

| Rule                                      | At first | What it removes                                                                                 |
| ----------------------------------------- | -------- | ----------------------------------------------------------------------------------------------- |
| **Delete merged worktrees**               | On       | Worktrees whose pull request merged, or was closed with every commit pushed, after 2 quiet days |
| **Delete worktrees of resolved chats**    | On       | Worktrees of resolved or archived threads after 2 quiet days, once their work is pushed         |
| **Delete worktrees with deleted threads** | Off      | Worktrees whose last thread was deleted                                                         |
| **Delete inactive worktrees**             | Off      | Worktrees of resolved or archived threads after the number of days you choose                   |
| **Delete unchanged worktrees**            | Off      | Worktrees of resolved or archived threads with no commits of their own, after 2 quiet days      |
| **Delete merged scratch clones**          | On       | Unused extra clones whose commits are merged                                                    |
| **Delete old scratch folders**            | 14 days  | Folders in the scratch folder that nothing uses or changed                                      |
| **Delete old rotated logs**               | 14 days  | Old log files; current logs are kept                                                            |
| **Delete old browser artifacts**          | Off      | Saved browser captures; expired capture links stop working                                      |

Under **Chat history** on the same page, chats you deleted are purged for good after 7 days,
with their attachments. The detailed event log of an archived chat is dropped after 2 days and of
any other chat after 7 days. Messages, steps and titles stay readable.

Select a project to set **Automatic worktree cleanup** to **Inherit**, **Off**, or **Custom**.
Inherit follows each machine's rules; Off keeps that project's worktrees until you remove them
manually. Custom applies separate worktree rules to the selected project or checkout. Browser
captures and log retention remain machine-wide.

Two cases might surprise you. With **Delete worktrees of resolved chats** on, a thread that finished
but was not resolved loses its worktree after 7 quiet days, once its work is pushed. While any
worktree rule is on, `node_modules` is removed from worktrees idle for 3 days, even when the thread
is open; reinstall dependencies if you go back to it.

A folder that a running or waiting thread uses is always kept. Only
Persi-managed worktrees are eligible. Active sessions, shared worktrees, uncommitted changes, and
ignored files that may hold data, such as `.env`, prevent removal. Build output that holds
screenshots, videos or test results does too. `node_modules` and other build output do not. Other
ignored screenshots, videos and reports are first copied to `evidence/removed-worktrees` in your
Persi data directory. Branches and thread history stay; starting another turn recreates the
checkout.

Merge cleanup also accepts squash merges: it checks that the worktree's changes are on the default
branch.

Enable **Delete worktrees with deleted threads** to remove safe worktrees after their last
thread is deleted, including archived threads and worktrees left by earlier deletions. The
server waits for sessions and terminals to stop and retries skipped worktrees after restart.
Existing prompts for deleting a worktree manually remain available when this policy is off.

These rules keep browser profiles, and the attachments of every chat you have not deleted.

## Project icons

Select the project and open Project to choose an icon, emoji, letters, or image. The choice applies to
every checkout in the project group and appears on connected clients. Choose **Automatic** to let
Persi detect an icon again.

Choose **Letters** in the icon picker to set one or two letters or numbers and a color.

When no image is found, web and desktop show two letters with a color
from the icon palette, derived from the saved project name. For example, `Nebula` becomes `NA`,
`Silver Orchard` becomes `SO`, and `M7 Forge` becomes `M7`.

## Keep upstream information current

In Source Control, enable **Refresh upstreams at startup** to fetch upstream refs when Persi starts.
Choose an environment default or a project override.

Background refresh never moves HEAD, modifies files, or merges branches. Use **Pull** to update a checkout;
Pull remains fast-forward-only and refuses diverged history. The saved `defaultAutoPull` key remains for compatibility.

**Keep checkouts up to date**, in the same section, is on unless you turn it off. Choose an environment
default or a project override. While it is on, Persi fetches the project's repositories every 15 minutes
and moves a checkout forward only when it is on origin's default branch, behind with no commits of its own,
has no changed or untracked files, and no thread is running in it. It never merges, resets, rebases,
stashes, switches a branch, commits or pushes; every other checkout is only fetched. A clean checkout open
in a terminal or editor outside Persi is still moved, which is why the setting can be turned off. See
[Keep checkouts up to date](./moving-a-project.md#keep-checkouts-up-to-date).
See [Workspaces, branches and storage](../studio/workspaces-and-consolidation.md) for local mode, worktree costs and cleanup safeguards.

## Models for one project

Open a project's settings and choose **Models** in the side list. A project follows the model
setup of the machine it runs on, part by part: the Daily and Complex tracks, the reviewer order,
automatic review, review depth, what happens when a limit hits, and the advisor. While nothing is
changed the page shows **Using your global setup** and one line per part with a **Global** chip.
A change in **Settings > Models** applies to the project at once.

Turn on **Customize for this project**, then press **Customize** on the part you want to change.
The editor opens with the global value; nothing is saved until you change it. A changed part
shows **This project**, the global value beside it, and **Reset to global**. It is saved on every
connected machine that holds the project, and it no longer follows changes made in global
settings. Turning **Customize for this project** off resets every part after one confirmation,
with Undo.

**An empty Complex track.** Remove the last model from Complex, here or in **Settings > Models >
Tracks**, and the track has no models. The card says **No models** and offers **Use the built-in
order** to bring the built-in models back. Adding a model ends the empty state. The switch **Use
Daily when Complex has no model** is on by default. While it is on, hard work starts on the first
Daily model that can take it when Complex is empty or none of its models can run. Sources billed
per use are skipped. When it is off, hard work does not start until you add a
Complex model, turn the switch on, or name a model. The project's Complex list and the switch are
its own separately: a project can keep the machine's list and turn the switch off. **Reset to
global** on the Complex track resets the list, the empty state and the switch together. Only Complex
can be empty; removing the last Daily model brings back the built-in Daily order.

**Automatic review** has three choices: **Follow global**, **On** and **Off**. It covers threads
a person starts, work they hand to workers, and any thread whose own review is On. Work a routine
started is not covered.

Global settings are kept per machine. When machines differ, the row names them and links to
**Settings > Models**, where one setup can be shared with all of them. A machine that is offline
is named after a save and keeps its old value until it is connected again.

The coordinator model and **New threads use** are always the project's own. **Settings >
Projects > Project > Overrides** lists each changed part on its own row.
