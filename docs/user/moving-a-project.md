# Add or sync a project on another machine

Work on the same project from more than one of your machines. The machine menu has
two actions for a project's files. **Add to another machine…** brings a project to a
machine that does not have it yet. **Sync…** brings a project that is already on two
machines up to date through Git.

This guide covers the folder copy both can lead to: **Copy the whole folder from
&lt;source&gt;** in Add, and **Compare all files…** in Sync. It copies the project
folder as it is on disk, with uncommitted edits, stashes, branches that were never
pushed, new files, ignored project data such as reports, and secret files such as
`.env`. Nothing has to be pushed to a Git remote first.

Each machine that has the project runs its own coordinator, and a copy never moves
one. The machines share the project's goal, instructions and memory; threads from
both show in the sidebar. To work with the coordinator on the other machine, pick
that machine in the machine menu.

Git keeps the copies current afterwards. When a thread starts, Persi fetches every
repository of the project. It leaves checked-out branches and files alone, and reports
when a checkout has updates to pull or when it couldn't reach origin. An SSH origin
that fails is retried over HTTPS with the machine's GitHub login, without changing the
remote. Clean checkouts also move
forward by themselves unless you turn off
[Keep checkouts up to date](#keep-checkouts-up-to-date).

Both machines must be in your private fleet. If they are not yet, follow
[Add a machine](./add-a-machine.md) first.

## Sync a project that is on two machines

**Sync…** in the machine menu opens a dialog for the machine shown and one other
machine that has the project. With several, you pick the other machine first.
Sync runs between the linked machines of one project. A machine that added the
same repository as a project of its own is listed as **Separate project** and
cannot be picked until you link it.

Sync needs this window to be allowed to change both machines. If that stops
being true while the plan is on screen, for example the other machine goes
offline, the plan is dropped, nothing is moved, and the dialog says why.

Sync is Git first. Each machine fetches from its own remote and moves its checked
out branch forward where that is a plain fast-forward. Nothing is fetched from the
other machine, nothing is pushed, and no branch is checked out or merged for you.
A machine moves a branch only to the commit its own fetch for this Sync brought.
A machine on an older Persi only fetches, and its rows say **Needs update**.
A folder or checkout a machine could not read is never moved and reads **Could not
be read**, with the machine's reason. When Git was asked to move a checkout and the
result could not be read back, the row says it may have moved and to check it
before working in it; it never counts as done.

The dialog first shows what it would do, one row per repository with a cell for
each machine. The rows are the project folder and every repository nested in it,
up to three folder levels down. A repository reached only through a link to a
folder is not listed. Nothing changes until you choose **Sync**. A cell says one of:

- **Up to date**, or **Moves forward N commits**.
- **Clones it from &lt;remote&gt;**, when only the other machine has the repository.
- Why it stays as it is: uncommitted files, a thread using it, another branch
  checked out, no branch, no upstream, an upstream that is not a branch of origin
  or is gone from origin, a fetch that failed, or no Git remote at all.

After the run each cell says what happened. A repository that could not be moved
says why, and the others continue. If no answer came for a repository, the row
says so and that it may have moved; **Check again** shows where it stands.

After the run both machines are asked where they stand. The title says the
project is in sync only when every repository is on the same branch at the same
commit on both, with nothing uncommitted and nothing left to send. Otherwise it
says that Sync finished, and the rows say what is left.

Below the repositories, **Only on &lt;machine&gt;** lists what Git does not carry:
commits that were never pushed, branches that exist only there, and uncommitted
files. Each line is unticked. A ticked line is sent straight to the other machine
over the link between the two, never to GitHub, and arrives there as a branch
named `swc/from-<machine>/…`, not as files in its folder. To use it there, check
that branch out or merge it. Stashes stay where they are.

Afterwards each ticked line says what became of it: the branch it arrived as,
why it stayed, or that it was not sent. If a line was sent and no answer came
back, it says so: it may have arrived, so look on the other machine before you
send it again.

Uncommitted files are checked before they are sent, by file name and, for
untracked files, by their first 64 KB. A file that looks like a secret is left
out and listed. One flagged by its content, or one that could not be checked, has
**Send anyway**, which applies once that repository's uncommitted files are
ticked. A file that is a secret by its name, such as `.env`, always stays: Sync
does not send secrets.

**Compare all files…** opens the folder copy described below for the same two
machines. Use it for what Sync leaves: repositories with no Git remote, stashes,
ignored files, files over the size limit, and secrets.

A window that can only read a machine sees whether the two machines match, and
**Sync…** is greyed there. A machine whose app is older than Sync shows **Needs
update**; **Compare all files…** works with it meanwhile.

### What the machine menu says

Each other machine's row in the machine menu has a chip that compares it with the
machine shown. It compares the commit and branch of each repository: the project
folder and the repositories nested in it, as Sync lists them.

- **Same as &lt;machine&gt;** means every repository is on the same branch at the
  same commit.
- A difference has a neutral chip that names it. For one repository it gives the
  repository and what differs, for example **vskill: other commit**. For several
  it gives a count, for example **3 of 7 repositories differ**. A project with one
  repository shows the difference alone, for example **Other branch**.
- Point at the chip to see each repository with its difference.

Uncommitted files are a note on the row of the machine that has them, for example
**12 uncommitted files**. They never mark another machine's row as different.

**Only the project folder was checked**, in the warning colour, means the nested
repositories were not compared. The scan of a machine's folder was cut short, or
the other machine runs an older Persi that lists only the project folder. Update
that machine, then open the menu again. **Could not compare**, in the muted style,
means a repository could not be read.

## Keep checkouts up to date

**Keep checkouts up to date**, in **Settings > Projects > Source Control**, lets
Persi move clean checkouts forward by itself. It is on unless you turn it off.
Each machine has its own value: set a default for the machine, or turn it on or
off for one project.

While it is on, Persi fetches every repository of the project every 15 minutes.
It moves a checkout forward only when all of these hold:

- It is on origin's default branch, such as `main`.
- It is behind origin and has no commits of its own.
- It has no changed or untracked files.
- No thread is running in it.

The move is the same guarded fast-forward as **Sync**. Persi never merges, resets,
rebases, stashes, switches a branch, commits or pushes. Every other checkout is
only fetched: a feature branch, a checkout with your edits, or one a thread is
using stays as it is.

Persi sees only its own threads. A clean checkout that is open in a terminal or an
editor outside Persi is still moved. Git refuses to write over a file that
changed, so no edit is lost, but a build running there can see its files change.
If you work in a project's checkouts outside Persi, turn the setting off for that
project.

## Copy a project

1. Open the project on the machine that has it now (the **source**).
2. Open the machine menu in the message box and choose **Add to another
   machine…**, then pick the other machine (the **destination**).
   The list holds the machines this app is connected to. A machine on your
   Persi account joins it on its own once it allows this one
   (on that machine: Settings > Machines > **Let another of your machines run
   work here**), with **Connect automatically** on. Tailscale is not needed.
   If that connection fails, the machine is shown under the list with the
   reason and **Connect**.
3. Under **Folder on &lt;destination&gt;**, choose where the copy goes. The
   suggested path uses the destination machine's home; a folder the destination
   already has for this project takes precedence. An empty or missing folder gets
   a plain copy. A folder that already holds the project gets a preview first; see
   [Copying into an existing folder](#copying-into-an-existing-folder).
4. Check **What comes along**: all files, including uncommitted ones; secrets
   (`.env`, keys), included unless you untick the line; the project's goal,
   instructions and memory. Sign-ins to Claude, Codex and GitHub and running
   processes stay on the source.
5. Choose **Copy to &lt;destination&gt;**. The review lists anything that would
   change there and each secret file before anything is written.
6. When the copy is done, choose **Open on &lt;destination&gt;** to work there, or
   **Sync again…** to bring over later changes.

**Details** holds the paths (source folder, checkout, branch, destination folder
and worktree storage) and the rare choices:

| How files travel                              | What happens                                                                                                                                                                                                     |
| --------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Download from GitHub (recommended)**        | Repositories new there download from GitHub or their Git host; one with unpushed commits or stashes is copied whole. Uncommitted and ignored files, and secrets unless you leave them out, come from the source. |
| **Copy the whole folder from &lt;source&gt;** | Also brings unpushed commits, local branches and stashes. Slower for large repositories. In Sync this choice is **Compare all files…**.                                                                          |

When this repository belongs to a configured SpecWeave umbrella, Details also offers
the containing workspace as the copy root.

If a machine is unreachable, use the coordinator on this machine. It has the same
goal, memory and plan. A machine whose project is not linked gets
**Link &lt;machine&gt; to this project…** in the machine menu (see
[Shared projects](shared-projects.md)).

The source keeps working while the copy runs. Unfinished tasks and uncommitted
edits are allowed. Active writers produce a warning because the copy is not an
atomic snapshot. The copy never stops an active provider session.

## When a saved comparison is out of date

For a copy, a new comparison captures the selected non-secret files
on the source before it becomes ready. Review the captured-file timestamp and
approve the comparison explicitly. Active agents can keep working: later edits,
new files and changing project logs do not invalidate these captured bytes, even
when the destination already has files. This is a per-file capture, not an atomic
snapshot of every file at one instant. If a file keeps changing while it is being
captured, the comparison fails without changing the source or destination.

**Check for changes** checks the live source. Its current sizes and worktree notices
do not change the captured comparison or add newer files to it. Choose **Compare
again** to capture newer work. The machine, folder and file types stay
selected; review the new comparison and choose what to keep again. Earlier
conflict choices and secret approvals are not reused against different files.
Destination edits after review still stop Apply until you review them again.

Older saved jobs retain strict live freshness checks. If those files changed, or
captured files are missing or damaged, the copy stops and offers **Compare
again**. Reopening the dialog keeps that recovery step rather than
retrying a refused copy. Updating the source enables new captured copies; older
destination servers can consume them through the same validated transfer
protocol. Both apps should be updated to show the capture wording.

Capturing needs temporary space on the source for the selected bytes and metadata.
If space runs out, source files stay untouched. Captured files survive an app restart
and are removed when the copy finishes or is cancelled. A paused review keeps them
until you finish or stop that copy. Secret-like files remain outside this capture
and still need their separate explicit approval.

Captured copies require a verified local filesystem: APFS, ext4, XFS, Btrfs, tmpfs,
or a local NTFS drive. The app refuses unknown, network and coarse-timestamp
filesystems instead of promising a stable capture. A folder mounted from another
filesystem must be copied separately. These checks do not create a globally atomic
filesystem snapshot.

If **Check for changes** has not replied after two minutes, the dialog unlocks and keeps
your saved copy and choices. A timeout never marks the scan current or approves a
copy. After a refresh, worktree notices describe the new scan rather than combining
it with the saved list. Counts include worktrees whose names were shortened from
the preview; the list says when additional names were not included.

## Files that change while copying

Agents and logs can keep writing while a copy runs. The copy uses the files as
they were when they were captured, so a later edit stays on the source. If files
changed while they were being copied, the done screen lists them. Choose **Sync
again** to bring the changes over. It compares first and copies only what changed.

## Which folder moves

Copy preserves the selected source folder and its relative layout. A single
Git repository, a SpecWeave umbrella such as `repositories/<org>/<repo>`, and
custom nested repositories all use the same recursive discovery. For example,
copying `specweave-umb` includes its child repositories and root `.specweave`
context; copying only `specweave-umb/repositories/anton-abyzov/specweave` includes
only that subtree. The app never silently includes parent folders or siblings.

The umbrella choice is discovered from workspace configuration and verified
containment, even when the umbrella is not an active project in the sidebar.
Selecting it does not change the source project's registration. Its coordinator
still uses the same child repository, at the corresponding relative path inside
the destination workspace. The destination must support workspace-scoped copies.

Additional working folders outside the selected root are not silently included.
They are listed so you can copy them separately. External symbolic links stay
links, so their targets must exist separately on the destination. A selected
linked worktree whose main repository is outside the copied root becomes an
independent Git repository, preserving its branch, history, stashes and staged
changes. You can commit its unfinished work on the destination without reaching
back to the source machine.

An external worktree in the middle of a Git merge, rebase, cherry-pick or revert
must finish or abort that Git operation before it can be copied independently.
Ordinary staged and unstaged changes do not require a commit first. Worktrees
outside a copied main repository keep their branches in its history, but their
working folders must be copied separately.

## Coordinators on different machines

Each linked machine keeps its own active coordinator, with its own conversation
and local execution. They share the project goal, instructions, memory and plan.
Each conversation stays on its machine. Viewing another machine’s coordinator just
changes what you see.

Copying files does not migrate running threads or provider sessions. Provider
credentials and running processes stay on their original machines. To move
running threads, see [Move work between machines](./portable-handoffs.md).

## What is copied

| Class                    | Default | Notes                                                                     |
| ------------------------ | ------- | ------------------------------------------------------------------------- |
| **Repository data**      | Yes     | History, branches, stashes, linked worktrees and nested repositories.     |
| **Tracked files**        | Yes     | Including edits you have not committed.                                   |
| **New files**            | Yes     | Files Git does not track yet.                                             |
| **Ignored project data** | Yes     | Ignored files that are not rebuilt, such as reports and evidence.         |
| **Rebuildable folders**  | No      | `node_modules`, build output and caches. Rebuild them on the destination. |
| **Secret-like files**    | Yes     | `.env*`, keys and similar files, sent separately; see below.              |

Symbolic links stay links, file modes are kept, and linked worktrees keep their
branch when their main repository is also copied. A link that points outside
the project folder is shown in the preview.

The destination pulls the files from the source's private Tailscale address
first, and falls back to its Persi address, so either route is
enough. It uses the Connect address only after it answers as the source
machine. The source
only answers requests that carry a grant for this one copy, and the grant ends
when the copy ends. Every file is checked against the source's checksum before it
is used.

For older saved jobs, files that change during transfer are retried. Files that
keep changing or disappear are listed and skipped during Apply. New files created
after the scan may be absent. Review the warnings and copy again after work
settles when you need a complete snapshot.

## Copying into an existing folder

When the destination folder already has files, nothing is changed until you
approve the preview. Each repository and folder gets a status:

| Status            | Meaning                                                             |
| ----------------- | ------------------------------------------------------------------- |
| **Same on both**  | Nothing to do.                                                      |
| **Fast-forwards** | The destination is behind and moves forward to the source.          |
| **Ahead here**    | The destination has newer commits. They are kept.                   |
| **Diverged**      | Both sides have commits the other lacks.                            |
| **Changed here**  | The destination has uncommitted edits that the copy does not touch. |
| **Conflicts**     | The same file was edited on both sides. You choose what happens.    |
| **New here**      | The repository or folder exists only on the source and is added.    |
| **Only here**     | It exists only on the destination and is left alone.                |

Branches that cannot fast-forward are never overwritten. They arrive next to
yours as `swc/from-<machine>/<branch>`, so you can merge them when you are ready.

For each conflict, pick one:

- **Keep this machine’s version**
- **Take the source version (back up this one)**
- **Leave both untouched**
- **Keep both (source copy beside it)**: the source file is written next to
  yours as `<name>.from-<machine>`.

## Undo a copy

After a copy finishes, choose **Undo…** to see what Undo would
restore. Files and branches go back to how they were before Apply. If you edited
a file after the copy, Undo lists it and keeps your edit aside unless you confirm.
Undo restores the folder only; the link stays until you unlink the copy in
**Settings > Projects > Project > Machines**.

Undo works for 14 days. The backups it uses live in
`<state folder>/machine-handoffs/folder-copies/<operation>/backups` on the
destination and are removed after 14 days; after that the copy can no longer be
undone. Branch backups under `refs/swc-backup/<operation>/` stay in the
repositories until you delete them.

## Secret files

Secret-like files (`.env*`, private keys, credential files) travel with the copy
by default. What comes along shows them as one checked line, and the review shows
**Secrets (.env, keys): N files, included**; **Show** lists each file with its own
checkbox. Untick the line, or every file, to leave them on the source. On **Apply**
they travel over the same private channel as the copy and are written readable
only by you (mode `0600`). If the destination already has a different file at that
path, the received one is saved beside it with a `.from-<machine>` name, and the
done screen says which.

The source keeps a list of which files went to which machine, with names and
sizes only, never their contents. **Undo** removes the secret files the copy
wrote.

When you take a machine off the list with `persi fleet remove <name>`,
the command lists the secret files sent to it and reminds you to rotate those
credentials.

## Sign in on the destination

Provider sign-ins (Claude, Codex, Copilot and others) are never copied. They are
stored by each provider's own tool and tied to the machine, and copying them
would put long-lived tokens on a second disk without you choosing it.

The review and the done screen show **Credentials this project uses**: what the
project needs, such as GitHub, npm, a cloud account or SSH keys, whether the
destination has it, and the command to sign in there. See
[Credentials a project uses](../studio/copy-credentials.md).

After a copy finishes, the done screen shows the destination's readiness
checklist: whether the project folder is there, whether Git and each enabled
provider work, and whether each provider is signed in. **Sign in on &lt;machine&gt;**
opens the provider sign-in for that machine. You can open the same checklist any
time from **Settings > Machines**, with **Check readiness** on a machine card.
A machine that runs an older Persi shows as not checkable; update it
first.

## Interruptions and refusals

- **Active work.** Measurement and copying continue with a warning.

- **Network drops or a restart.** The copy resumes where it stopped when the
  destination starts again. Files already checked are not sent again.
- **Not enough disk space.** Before anything is written, the destination
  compares the space it needs with the space it has, and refuses with both
  numbers, for example _The copy needs 18.2 GB free here and 9.4 GB is
  available._
- **Stop before Apply.** **Stop copy** removes the partial copy and releases
  the source. Nothing in the destination folder changes.
- **Add while another copy is unfinished.** A project keeps one copy in progress
  at a time. **Add to another machine…** then says which copy is not finished
  and offers **Open the unfinished copy**; the unfinished copy and its folder are
  left as they are. Finish or cancel it, then add the other machine.
- **An older Persi on the source.** The copy stops with _The source
  machine runs an older Persi without folder copy. Update it first._
  Update Persi on the source, then start the copy again.
- **File names that differ only by case.** macOS folders usually treat
  `Readme.md` and `README.md` as the same file. The preview warns about each
  pair and the destination keeps the first one.

### Refresh a saved copy scan

Closing and reopening the dialog resumes its saved copy, including its selections and conflict choices. The scan time is shown above the counts; older scans without a timestamp say that their age is unknown. **Check for changes** checks the current source without cancelling or applying the job. Missing worktree registrations are labelled separately and are not counted as current folders. Refresh never prunes Git registrations or deletes folders.

If the source changed, choose **Compare again** to explicitly replace the old comparison. The machine, folder and file classes stay selected; review conflicts again and confirm any secret files separately. Copy approval validates the current source inventory and destination comparison before transferring. A changed or unverifiable old scan is refused.
