# Shared projects

A shared project is one project on more than one machine. You see it once, with one name and one
list of threads, and you can start work on any of its machines. Each machine runs its own
coordinator and keeps its own folder, provider sign-ins and files. Nothing is copied between
machines except what the steps below say.

Adding a project to another machine links the new copy for you. When Persi finds
that the project is already there, it offers to link that copy instead of making
another. Two projects that were added on their own are not shared just because
they point at the same repository. You link them once, from either machine, or
ask an agent to.

## One coordinator on each machine

Every machine that has the project runs its own coordinator, with its own conversation. The sidebar
shows the project once; hover its row to see its machines, for example
`On Studio Mac (coordinator) and Work Laptop`.

**Settings > Projects > Project > Machines** lists every copy with its machine and folder. A
machine with an older version of Persi says it needs an update.

Because each machine has its own coordinator, there is nothing to hand over. To continue one
machine's conversation on another, choose **Continue here** on the other machine. It shows
on [threads kept ready to move](#when-a-machine-is-off-or-away) while the first machine is offline.

To let a coordinator start workers on another machine, first check both machines for an OpenAI key
saved for live voice. Pairing lets the coordinator's machine copy the other machine's key without
asking, and a newer key or removal there replaces or deletes its own. If either machine has ever held
such a key, read [what pairing does to it](./add-a-machine.md#the-openai-key-for-live-voice).

Then open **Settings > Machines** on the coordinator's machine and find the other machine's card. On the line about this machine
starting work there, choose **Set up…**, pick the most access workers may have and choose **Allow**. If the line says to allow it on the other machine, do it there.

## Add a project to another machine

Adding a project to another machine links the copy there by default, whether you
do it in the app or an agent does it for you. The project stays one row in the
sidebar.

**What each screen does.** Each one looks for an existing copy first.

- **Add to another machine.** If the machine already has the project, the dialog
  shows that copy and offers **Link it**. If it has several, you pick one. A copy
  that is already linked gets **Open it**. If the machine has none, the dialog
  clones the repository and links the clone.
- **Copy files.** When the copy is done, Persi links it. If the folder you copied
  into is a project with threads, notes, a goal or instructions of its own, Persi
  does not link it. It says why and offers **Link…**, where you choose what to
  keep. A project with no Git remote cannot be recognised, so when you add one
  under **Run on**, Persi first asks **Already there? Link one**.
- **Run on, under a new message.** **Add to another machine…** shows **Link**
  beside a machine that has a copy. With several copies it lists their folders
  and you pick one. If you choose the machine under **Another project or no
  project**, the unlinked copy is offered above the other projects.
- **Clone, in the command palette.** If the machine you clone to already has the
  repository, Persi offers **Open it**. If another connected machine has it, Persi
  offers **Clone and link**.
- **New project and Add folder, in the command palette.** If the folder you use
  matches a project on another machine, Persi offers **Link**. If a machine could
  not be asked, a notice names it.

**Add as a separate project.** Choose this when you want two projects. The new
project is not linked, and the app never links it later without your click.

**A folder inside a repository.** The same folder of the same repository links,
for example `apps/web` on both machines. `apps/web` and `apps/api` are different
projects and never link. Both machines need a version of Persi that can do this.
An agent cannot link such a folder to a machine with an older version, even when
both folders hold the same nested repository: update Persi there first.
**Add to another machine** in the app cannot clone such a folder and link it yet:
ask an agent to add it, or add the folder there yourself and link it.

**When the copy already has threads.** An agent links it only when you ask it to.
It then calls `studio_project_add_to_machine` with `linkExisting` set to that
copy's project id. If both copies have a note with the same name, the agent stops
and changes nothing. Use **Link…** in the app instead, where you choose what to
keep for each note. Routines on a copy an agent links keep running on their own
machine.

**To keep a project separate.** Choose **Add as a separate project**, or tell the
agent, which passes `separate: true`. In the sidebar, choose **Not the same
project** on the row's menu to stop the offer to link.

**When every copy is on other machines.** The sidebar still offers **Link**. The
copies join the one that changed most recently.

## Link two copies

Use this when two machines each have their own project for the same work, for
example a shop-web folder on Studio Mac and another on Work Laptop.

1. Connect both machines to the app you are using, with permission to change
   settings and run work (**Settings > Machines**). Both must run a version
   of Persi that can link projects; an older one shows "Update
   Persi on <machine> to link projects."
2. Start the link from any of these, on either machine:
   - **The sidebar.** A project that is the same repository as a project on
     another machine shows **Link** on its row. Point at it to read which
     project and machine it means, and click it. The row's menu (also reachable
     by keyboard) has the same action, **Link with <project> on <machine>…**,
     and **Not the same project**, which stops the offer.
   - **The machine menu** under the message box (the chip with the machine's
     name). A machine whose copy is not linked is listed as "not linked", and
     **This project** offers **Link <machine> to this project…** for each
     other machine that has a project for exactly the same repository. That
     machine's project joins this one as a copy. You confirm what it gives up:
     its own goal and instructions are no longer used. It keeps its own
     coordinator, and its workers keep running. Linking never changes which
     machine is main.
   - **Settings > Projects > Project > Machines**, opened from the project's settings:
     **Link…** next to **Link with a project on another machine**.
3. Pick the other copy. Projects on your other machines are listed, the likely
   copies first, with how their repositories compare, for example "Same root
   repository; 28 of 36 repositories match, 8 missing here." Nothing links until
   you pick one and confirm.
4. Choose **Review link**, then pick a machine under **Coordinator stays on**. The
   default is the copy whose coordinator was used most recently. This choice
   decides whose goal, instructions and routines stay in force. Both machines
   keep their own coordinator whichever you pick.
5. Review the notes:
   - Notes only the other copy has are copied to the machine you picked.
   - Notes with the same name and different text are shown side by side. Pick
     **Keep <machine>** for either side, or **Keep both**, which saves the other
     copy's text next to it as `<name>-<machine>.md`. Link stays disabled until
     every such note has a choice.
   - The kept copy keeps its own goal and instructions. The other copy's text is
     shown so you can copy anything you need into them.
   - Routines the other copy runs are listed. For each one, pick **Move to
     <machine>** (the default), **Keep on <machine>**, where it keeps running, or
     **Leave off**. A webhook routine always stays on its own machine.
6. Confirm and choose **Link, keep coordinator on <machine>**. The dialog ends on
   **Projects linked**; choose **Done**.

### What becomes one, and what stays where it is

| Part                  | After linking                                                                                                                                                                                                                                                                                                                                                                                                                            |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The project           | One row in the sidebar, with both machines in its machine menu. Each machine keeps its own folder.                                                                                                                                                                                                                                                                                                                                       |
| Coordinator           | Each machine keeps its own coordinator and its own conversation.                                                                                                                                                                                                                                                                                                                                                                         |
| Threads               | Not moved. Each thread stays on the machine that ran it and keeps running there; the project lists them together.                                                                                                                                                                                                                                                                                                                        |
| Project memory        | Merged both ways. Notes only one copy had go to the other. For a note both had with different text, both machines end up with what you chose: the kept machine's text, the other machine's text, or both (the second as `<name>-<machine>.md`). If the review says the other copy has more notes than one link can carry, the notes it did not list are merged afterwards by the regular sync, which keeps both texts where they differ. |
| Goal and instructions | The kept copy's stay in force. The other copy's text is not merged; it is shown in the review so you can copy from it, and stays stored on that machine.                                                                                                                                                                                                                                                                                 |
| Routines              | The kept copy's keep running. Each of the other copy's does what you chose in the review: it moves to the kept machine, keeps running where it is, or is turned off. A webhook routine stays on its own machine.                                                                                                                                                                                                                         |
| Settings              | Each machine keeps its own project settings (folder, models, access). Nothing is overwritten.                                                                                                                                                                                                                                                                                                                                            |
| Files                 | Not copied or changed. To bring an older folder up to date, use **Add to another machine…** and pick the existing folder: it shows what differs and asks before touching uncommitted changes. If you keep what is there, the newer commits arrive on a branch named `swc/from-<machine>/<branch>` for you to merge; your branch, edits and untracked files are left as they are.                                                         |

After linking, threads on both machines keep running. A coordinator can start workers on the other
machine once its card in **Settings > Machines** says that this machine can start work there. Until then,
that line has a **Set up…** button ([Add a machine](./add-a-machine.md)).

### When linking is refused

| Message                                                                               | What to do                                                                     |
| ------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| "Connect <machine> first."                                                            | Connect that machine in **Settings > Machines**, then try again.               |
| "Update Persi on <machine> to link projects."                                         | Update the app or server on that machine.                                      |
| "… needs permission to change settings and run work."                                 | Pair again with a link that grants those permissions.                          |
| "The copy on <machine> is already shared with other machines. Unlink it there first." | A copy can join only one shared project. Unlink it on that machine, then link. |
| "These folders are not copies of one project."                                        | The root repositories differ. Pick the right folder.                           |
| "A coordinator handoff is in progress on <machine>. Finish or retry it first."        | An older version of Persi started it. Finish it there, then link.              |
| "The coordinator on <machine> is working. Let it finish or stop it, then link."       | Wait for its turn to end, or stop it.                                          |

A folder that holds only some of the repositories is still a valid copy; the
match summary lists the ones missing there.

### If a machine drops off while linking

Linking runs in three steps: the kept machine prepares, the other machine
joins, the kept machine lists it. Each step can be retried safely; **Retry link**
reuses the same operation.

If the kept machine goes offline after the other copy joined, both copies keep
working and you can still send messages.
**Settings > Projects > Project > Machines** then shows "Joined, but <machine> does not list
it yet." with **Finish linking**, which completes the last step when that machine
is back.

## Add a folder that is already a copy

When you add a folder on one machine, the app reads which repositories it holds
(a root repository or a plain folder of repositories, nested repositories,
linked worktrees counted under their main repository, folder links skipped) and
compares it with the projects on your other connected machines. A folder inside a
repository matches the same folder of that repository. When one matches, it
suggests **Link as a copy of <project> on <machine>**, with the match summary and
the repositories missing here, each with **Clone from origin**. **Add as a
separate project** adds the folder without linking it. The app never links or
clones without your click.

## Unlink a copy

In **Settings > Projects > Project > Machines**, choose **Unlink** next to a machine. Its copy
becomes its own project again. It keeps its own coordinator, threads and files, and gets a copy of
the kept notes it lacks (and a second, named copy of any note whose text differs). Its own notes
are never replaced. The other machines stop sharing the project with it. The machine that keeps the
project's goal and notes has no **Unlink** button.

Unlink needs that machine connected. If the machine that keeps the project's goal and notes is
offline, the copy still unlinks, without the notes; when that machine is back, its **Machines**
list shows "This copy was unlinked on <machine>." with **Remove** to finish.

## Keeping copies in step

The machines keep their copies in step on their own, about once a minute, even
when no Persi window is open: the coordinator's notes, goal and
instructions, project memory, and task claims. One of the two machines does
the work for each pair of copies; nothing is sent when nothing changed.

This needs each machine to have added the other, so it can reach it. If a
machine runs an older version of Persi, or has not added the other, the
open app keeps the copies in step instead, as before, while it can reach both
machines.

## When a machine is off or away

If a machine is gone, keep working with the coordinator on another machine that has the project.
The notes, goal and instructions were copied there while both were connected. Edits that were never
pushed or copied stay on the machine that is gone.

To be ready before that happens, open **Settings > Machines** and look under **Moving work between
machines**:

- **Keep threads ready to move** copies threads after each turn, so another machine can pick them
  up. It is off until you turn it on.
- **Away target** is the machine that takes your work when you leave. Before you go, press
  `Cmd+Alt+L` on macOS or `Ctrl+Alt+L` on Windows and Linux to open **Away** and send this
  machine's work there.

Closing the lid does not move anything by itself.

## How remote workers find the project

When a coordinator starts work on another machine, the app has to find the
project there:

- **A shared project** uses only its listed copies. The other machine's copy
  must list the same project and itself, so a project that merely has the same
  repository is never used. Link the copies first.
- **A project that is not shared** is matched by its repository: the same remote
  and the same place inside it, or the project chosen on that machine for this
  one.

## Repositories in each copy

A project folder can hold more Git repositories than its own root: an
umbrella's `repositories/<owner>/<name>`, or clones anywhere else inside it,
such as `apps/api`. The app keeps the list and shares it; it never copies or
clones them for you.

- **The list is a project note.** The app reads the clones in the coordinator's
  folder and keeps them in the note `repositories.md`: each repository's name,
  remote and path. Notes travel to every linked copy, so each machine knows the
  list even when its folder never held the repositories. A repository the note
  names but the folder lacks stays listed; delete its row to drop it.
- **Workers clone what they need.** A worker started on another machine is
  told the project's repositories and their remotes. It uses a clone that
  machine already has, wherever it is, and clones one its task needs from the
  remote, wherever suits that machine. It does not need the coordinator's
  layout.
- **Settings > Projects > Project > Machines** says, for every other copy, which
  repositories it holds, compared by remote and found anywhere in that copy's
  folder. **Clone from origin on <machine>** clones the missing ones there with
  that machine's own Git sign-in, only when you click it.

Code moves only through Git. A clone gets what is pushed to the remote;
uncommitted or unpushed work stays on its machine. Clones without a remote
cannot be cloned anywhere else.
