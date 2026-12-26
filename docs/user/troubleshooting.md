# Troubleshooting

Get a stuck thread, project or connection working again. Start with the message you see. Most fixes
are one button in the app.

## Thread folder is missing

You send a message, it fails at once, and a banner says **Thread folder is missing**. The thread
works in a folder of its own, and that folder was deleted outside the app, for example by a disk
cleanup. Another model does not help, because every model works in the same folder.

Persi tries to bring the folder back from the thread's own branch before each turn. If you see the
banner, it could not. Choose one:

| Button                          | What it does                                                             | Choose it when                                       |
| ------------------------------- | ------------------------------------------------------------------------ | ---------------------------------------------------- |
| **Recreate folder from** branch | Makes the folder again from the thread's branch                          | Only the folder was deleted                          |
| **Use the project folder**      | Continues in the project's main folder. Check which branch is open there | The branch is gone, or you want to work there anyway |
| **Resolve thread**              | Marks the thread as finished                                             | You no longer need it                                |

After one of the first two, send your message again. The failed one never reached a model.

If you do not see **Recreate folder from**, the branch is gone too, or your connection may not
change source control on that machine. Edits that were only in the deleted folder and never
committed do not come back.

To repair many threads at once, or when the app does not run, see
[Manual recovery from a shell](../operations/missing-thread-folder.md#manual-recovery-from-a-shell).

## Project folder is missing

The project's own folder was deleted or moved, or it is on a drive that is not connected. The
project page and the banner name the folder and the reason. Your coordinator, chats and routines
keep running in a folder that belongs to the app, `~/Persi/Projects/<project>`, without the
repository's files.

- **The drive is not connected.** Connect it, then choose **Try again**.
- **The folder moved.** Choose **Relink…**. It opens the project's settings, where you pick the new
  place.
- **The folder was deleted.** Choose **Clone again** on the project page. It shows only when Persi
  knows the repository.

A new thread that needs a folder of its own has to wait until the project folder is back. Files made
in the meantime stay in the app's folder. Move the ones you want to keep.

Do not make an empty folder at the missing place. It would hide the drive when it comes back.

## Other problems

**Connections and machines**

- A phone or browser cannot reach your computer:
  [Remote access](./remote-access.md#troubleshoot-remote-access)
- A machine does not join or takes no work: [Add a machine](./add-a-machine.md#troubleshooting)
- A copy to another machine stopped: [Copy a project](./moving-a-project.md#if-a-copy-stops)
- You cannot see or control another screen:
  [Shared Desktop](./shared-desktop.md#if-it-does-not-work)
- A machine drops off while you link projects:
  [Shared projects](./shared-projects.md#if-a-machine-drops-off-while-linking)

**The app itself**

- An update fails: [Updating](./updating.md#if-an-update-fails)
- The background service does not start:
  [Background service](./background-service.md#troubleshooting)
- The computer is slow: [See what slows your computer down](./machine-resources.md)
- Agents on a Linux server run out of memory:
  [Linux worker](./linux-worker.md#when-agents-run-out-of-memory)
- The quick ask shortcut does nothing: [Quick ask](./quick-ask.md#if-the-shortcut-does-nothing)

**Work and files**

- GitHub or another Git host does not work: [Source control](./source-control.md#troubleshooting)
- A file does not open: [Files and links](./opening-files-and-links.md#when-a-file-cannot-be-opened)
- **Set up SpecWeave** fails:
  [Plans and the Board](./plans-and-board.md#when-the-press-does-not-work)
- A shared link stopped working: [Sharing](./sharing.md#if-a-link-stops-working)

**Agents**

- Antigravity: [Check access](./providers-antigravity.md#check-access-and-troubleshoot)
- Pi: [Troubleshooting](./providers-pi.md#troubleshooting)
