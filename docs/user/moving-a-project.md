# Copy a project to another machine

Take a project to another of your computers exactly as it is on disk: edits you have not committed,
branches you never pushed, reports and secret files included. Nothing has to be on GitHub first, and
the first computer keeps working while the copy runs. Later, Sync brings both copies up to date
through Git.

The machines must be allowed to work together first. See [Add a machine](./add-a-machine.md).

The machine menu, in the message box, has an action for each case:

| You want to                                  | Choose                                                                                 |
| -------------------------------------------- | -------------------------------------------------------------------------------------- |
| Bring the project to a machine that lacks it | **Add to another machine…**, below                                                     |
| Update a project that is already on both     | **Sync…**, see [Sync](#sync-a-project-that-is-on-two-machines)                         |
| Join two separate copies into one project    | **Link** the machine **to this project…**, see [Shared projects](./shared-projects.md) |
| Move chats that are running                  | **Move running threads…**, see [Move work](./portable-handoffs.md)                     |

## Copy a project

1. Open the project on the machine that has it now.
2. Open the machine menu in the message box and choose **Add to another machine…**. Then pick the
   other machine. If it cannot be reached, the list says why and offers **Connect**.
3. Under **Folder on** the other machine, keep the suggested folder or choose **Browse…**.
4. Check **What comes along**. Untick **Secrets (.env, keys)** if they should stay here.
5. Choose **Copy to** the other machine. The review lists what would change there and each secret
   file. While this window is open, nothing is written before you approve it. With **Run in
   background**, a copy that replaces nothing there finishes by itself. Any other waits for you.
6. When the copy is done, choose **Open on** the other machine.
7. [Sign in on the destination](#sign-in-on-the-destination) to what the project needs.

**Sync again…** on the last screen brings over later changes.

### Choose how files travel

Open **Details** and look at **How files travel**.

| Choice                                 | What happens                                                                                                                                                                             |
| -------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Download from GitHub (recommended)** | The other machine downloads the repositories from GitHub or their Git host. A repository with unpushed commits or stashes is copied whole. Uncommitted and ignored files come from here. |
| **Copy the whole folder from** here    | Also brings unpushed commits, local branches and stashes. Slower for a large repository.                                                                                                 |

### What is copied

| Class                    | Copied | Notes                                                                      |
| ------------------------ | ------ | -------------------------------------------------------------------------- |
| **Repository data**      | Yes    | History, branches, stashes, linked worktrees and nested repositories       |
| **Tracked files**        | Yes    | With edits you have not committed                                          |
| **New files**            | Yes    | Files Git does not track yet                                               |
| **Ignored project data** | Yes    | Reports, evidence and other ignored files that no build makes again        |
| **Secret-like files**    | Yes    | `.env*`, keys and similar files, unless you untick them                    |
| **Rebuildable folders**  | No     | `node_modules`, build output and caches. Rebuild them on the other machine |

To take the rebuildable folders too, open **Details**, tick **Let me choose file types first** and
then choose **Exact copy of everything**.

The project's goal, instructions and memory are shared between the machines. Sign-ins to Claude,
Codex and GitHub stay here, and so do running processes and chats.

Only one folder is copied, with everything inside it. Folders beside it and the targets of links
that point outside are not. The preview lists them, so you can copy them separately. If the
repository is part of a SpecWeave umbrella folder, the whole umbrella is copied. To take only the
project, open **Details** and choose **Copy only this project folder**.

### Copying into an existing folder

When the folder on the other machine already has files, each repository and folder gets a status.

| Status            | Meaning                                                             |
| ----------------- | ------------------------------------------------------------------- |
| **Same on both**  | Nothing to do                                                       |
| **Fast-forwards** | The other machine is behind and moves forward                       |
| **Ahead here**    | The other machine has newer commits. They are kept                  |
| **Diverged**      | Both sides have commits the other lacks                             |
| **Changed here**  | The other machine has uncommitted edits. The copy leaves them alone |
| **Conflicts**     | The same file was edited on both sides. You choose                  |
| **New here**      | It exists only on the first machine and is added                    |
| **Only here**     | It exists only on the other machine and is left alone               |

For a conflict, keep one version, take the other with a backup, leave both untouched, or keep both
side by side. The second file then gets the ending `.from-<machine>`. A branch that cannot move
forward is never overwritten. It arrives beside yours as `swc/from-<machine>/<branch>`.

### Files that change while copying

Agents can keep working. The copy uses the files as they were when they were captured, and lists the
ones that changed after that. Choose **Sync again…** to bring those over.

If the comparison on screen is old, **Check for changes** looks at the current files and keeps your
comparison and your choices. New secret files it finds are not ticked. It may list a worktree whose
folder is gone. That means Git still remembers it. The check removes nothing. **Compare again**
makes a new comparison. Your machine, folder and file types stay selected. Review conflicts and
secret files again.

### Undo a copy

Choose **Undo…** on the last screen to see what it would restore. Files and branches go back to how
they were, and the secret files the copy wrote are removed. A file you edited after the copy is
listed and kept aside. The two projects stay linked until you choose **Unlink** in **Settings >
Projects > Project > Machines**.

Undo works for 14 days. Then its file backups on the other machine are deleted. Branch backups stay
in the repositories under `refs/swc-backup/` until you delete them.

## Secret files

Files such as `.env*`, private keys and credential files are found by name and shown as one line you
can untick. In the review, **Show** lists each file with its own checkbox. They are written so that
only your user can read them. If the other machine has a different file at that place, the new one
is saved beside it.

Does your project keep secrets in files with other names? Open **Settings > Projects > Project >
Secret files** and add them under **Also treat these as secrets**, one per line, written like
`.gitignore`. Then choose **Save secret files**. A line that starts with `~/` is a file in your home
folder. Persi only lists it, so you remember to copy it yourself. The exception is .NET user
secrets: Persi finds them by itself and copies them into the home folder of the other machine.

A secret file that Git already tracks is part of the repository's history. It travels with the
repository even when you untick it here.

Persi keeps a list of which secret files went to which machine, with names and sizes only. When you
[remove a machine](./add-a-machine.md#remove-a-machine), it shows that list, so you can replace
them.

## Sign in on the destination

Sign-ins never travel. Each machine keeps its own. That covers your agents (Claude, Codex, Copilot
and others) and services such as GitHub or a cloud account.

The review and the last screen show **Credentials this project uses**. The list can name GitHub,
Azure, Google Cloud, AWS, Kubernetes, Hetzner Cloud, Cloudflare, npm, a container registry and SSH
keys.

**Before you choose Install there or Check again, be sure you trust the project and its
dependencies.** Some rows use a tool from the project itself, such as Wrangler. Installing the
project's packages then runs that copy by itself to check the row, and it can use the Cloudflare
sign-in set on that machine. **Check again** at the top does the same for every row, so with a
project you are not sure about, check single rows instead. Opening the list never runs project code.

1. Choose **Sign in there** on a row. It shows the commands to run on the other machine.
2. If a tool is missing, choose **Install there**. It runs the command you see, in a terminal on
   that machine. Nothing installs before you click.
3. For SSH keys, choose **Set up there**. Make a new key on that machine and add it where the old
   one is trusted.
4. Choose **Check again**. Rows that are done fold under **Ready on** that machine.
5. Choose **Skip** for a row this project does not need. **Bring back** returns it.

**Save list to project** keeps the list in `.specweave/project/credentials.json`, so the next copy
starts from it. It holds names and short notes, never a value, and is safe to commit.

Persi reads names in your project to make this list, such as commands in scripts and the hosts of
Git remotes. It never opens a secret file. **Ready** means the tool itself says it is signed in.
Some rows say **Check it on** that machine yourself: that is always so on Windows, and for container
registries and servers Persi has no check for. How each check works is in
[Credentials in a project copy](../internals/copy-credentials.md).

The last screen also checks the project folder, Git and each agent. **Sign in on** the machine opens
the agent's sign-in there. Later, use **Check readiness** on its card in **Settings > Machines**.

## Sync a project that is on two machines

**A secret that is already in a commit travels with that commit**, even if a later commit deleted
it. Persi does not look inside commits. This also holds when you tick only uncommitted files: Persi
sends the earlier commits they build on if the other machine lacks them. Look through your unpushed
commits before you choose **Sync**.

1. Open the machine menu and choose **Sync…**. With several machines, pick the other one.
2. Read the plan. It has one row per repository and one cell per machine, for example **Up to date**
   or **Moves forward 3 commits**. A repository that only one machine has is cloned on the other
   from its Git host. A cell that stays as it is says why.
3. Under **Only on** each machine, tick the unpushed commits, branches or uncommitted files you want
   to send across.
4. Choose **Sync**. Each cell then says what happened. **Check again** shows where things stand.

Sync uses Git. Each machine fetches from its own remote and moves its branch forward only when no
merge is needed. It pushes nothing, merges nothing and switches no branch. What you tick goes
straight to the other machine, not to GitHub. It arrives as a branch named `swc/from-<machine>/…`,
so check it out or merge it there.

Sync leaves stashes and ignored files where they are. It checks uncommitted files by name, and new
ones also by their first 64 KB, and holds back what looks like a secret. **Send anyway** sends one
that was held back for its content. An uncommitted file with a secret name, such as `.env`, always
stays. For everything Sync leaves, choose **Compare all files…**, which opens the folder copy for
the same two machines.

A machine listed as **Separate project** has the repository as its own project. Link the two first.
**Needs update** means the other machine runs an older Persi.

### What the machine menu says

Each machine's row has a chip that compares it with the machine you are on. The comparison covers
the commit and branch of every repository in the project folder, down to three levels.

- **Same as** a machine: every repository is on the same branch and commit.
- **vskill: other commit** or **3 of 7 repositories differ**: point at the chip to see each one.
- **12 uncommitted files**: a note about the machine on that row only.
- **Same commits as** a machine: the commits match, but one side has uncommitted files.
- **Only the project folder was checked**: the repositories inside were not compared, often because
  the other machine runs an older Persi.
- **Could not compare: a repository could not be read**: there is no answer for that machine.

## Keep checkouts up to date

Persi moves clean checkouts forward by itself. **Keep checkouts up to date**, in **Settings >
Projects > Source Control**, is on unless you turn it off. Set it for a whole machine or for one
project.

Every 15 minutes Persi fetches every repository of the project. It moves a checkout forward only
when all of these are true:

- It is on the default branch of origin, such as `main`.
- It is behind origin and has no commits of its own.
- It has no changed or untracked files.
- No thread is running in it.

Persi never merges, resets, rebases, stashes, commits or pushes here. It knows only its own threads.
A clean checkout that is open in an editor outside Persi is still moved, so turn the setting off for
a project you work on that way.

When a thread starts, Persi also fetches the project's repositories, whether this setting is on or
off. It changes no files or branches. The thread tells you when a folder is behind origin or this
machine cannot reach its origin. If an SSH address fails, Persi tries the same repository over HTTPS
with the Git sign-in on that machine.

## If a copy stops

- **The network drops or a machine restarts.** The copy continues where it stopped. Files that were
  already checked are not sent again.
- **Not enough disk space.** The other machine compares the sizes first and refuses with both
  numbers. Nothing is written.
- **You change your mind before Apply.** **Stop copy** removes the partial copy. The folder there
  does not change.
- **You change your mind after Apply started.** It cannot be stopped. Wait for it to finish, then
  [undo the copy](#undo-a-copy). If it failed on the way, files there may have changed already, so
  undo it too.
- **Another copy is not finished.** A project has one copy at a time. Choose **Open the unfinished
  copy**, then finish or stop it.
- **The first machine runs an older Persi.** Update it, then start again.
- **A repository is in the middle of a merge or rebase.** For a worktree outside the copied folder,
  finish or abort that first.
- **Two names differ only by case.** macOS treats `Readme.md` and `README.md` as one file. The
  preview warns you, and the first one is kept.

## Limits

- Each machine has its own coordinator, with its own conversation. A copy never moves it. Pick the
  other machine in the machine menu to work with the one there.
- A copy does not include running chats. See [Move work between machines](./portable-handoffs.md).
- The files travel from one of your machines to the other, over Tailscale when both have it, or
  through the first machine's [Persi address](./remote-access.md#remote-access-through-persi).
- The project must be on a local disk: APFS on a Mac, ext4, XFS, Btrfs or tmpfs on Linux, NTFS on
  Windows. A network drive is refused. Copy a folder mounted from another disk separately.
- The first machine needs free space for a temporary copy of the files.
- This window must be allowed to change both machines. A window that can only read shows the
  comparison, with **Sync…** greyed out.
