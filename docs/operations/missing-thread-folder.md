# A missing thread folder

A thread that works in its own worktree records two things: the folder path and the branch. If the folder disappears, the thread can't run until the folder is back or the thread moves.

## Symptom

Sending a message fails at once and the queue is held. The banner reads **Thread folder is missing**, with a message like:

> This thread's workspace folder no longer exists or is not a directory: /Users/me/.specwithcode/m4/worktrees/specweave-studio/fix-1041-design-create-reuse. Restore the folder at this path before retrying; switching models will fail the same way.

The timeline row is titled **Thread folder is missing**, also when the branch is gone (failure code `workspace_branch_missing`). Versions before this change titled the banner "Provider error" and offered Switch model, which can't help: every model runs in the same folder.

## Why it happens

The folder was removed outside the app. Typical causes are a manual `rm -rf` or `git worktree remove`, a disk cleanup, or a script that cleans up merged worktrees. The thread still points at the old path.

## What the app does on its own

Before every turn, when the thread has a folder path and a branch and the folder is missing, the app recreates it from the thread's own branch at the exact recorded path. It never recreates the folder from another branch. [The owner record, and how a removed folder comes back](./worktree-cleanup.md#the-owner-record-and-how-a-removed-folder-comes-back) has the full rules. In short:

1. It reads the folder's owner record (`.<folder>.worktree-origin.json` beside it) and tries that repository first. When that repository answers that the branch is not there, no other repository is tried. When it can't be reached (an unmounted drive, a moved clone), nothing else is tried and nothing is made: the turn keeps its retries, then settles as `workspace_missing` naming that repository. Reconnect it and send again.
2. With no record, it tries the repository of the other checkouts beside the folder, the project's main folder, the project's former folders named like the folder's parent, then the other repositories beside it and a folder next to the project named like the parent. A repository that was moved or deleted since, or a folder that holds no repository, is skipped.
3. In each repository it runs `git worktree prune`, then `git worktree add <path> <branch>`, and moves on only when that one does not have the branch.

When no repository has the branch:

- If the record's repository, the project folder, a matching former project folder or the single repository of the checkouts beside it answered, the thread never ran, and that repository is the project folder or sits inside it, the app makes the folder again in that repository, on a new branch with the same name from the ref the record names (or that repository's default branch), and the turn starts.
- If one of those answered and the thread has any history, the run settles as `workspace_branch_missing` and is not retried. The message names the repositories it checked and gives `git -C <repository> branch <branch> <commit>` to bring the branch back.
- If only a guess answered (a same-named folder next to the project, or one of several repositories sharing the parent folder), it settles as `workspace_missing`, which a later turn tries again.

A git failure for another reason (a lock, a branch checked out elsewhere) keeps the normal start retries.

## The banner actions

The banner and the failed timeline row offer these instead of Continue and Switch model:

| Action                                  | What it does                                                                                                                                             | Use it when                                                                                                                                        |
| --------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Recreate folder from &lt;branch&gt;** | Runs the same restore as above, on demand, then releases the held queue. Shown only when the branch may still exist and you can write to source control. | The folder was deleted but the branch is still there, for example after a cleanup.                                                                 |
| **Use the project folder**              | Points the thread at the project's main folder (its name is in the button's tooltip) and releases the held queue. The branch setting stays as it was.    | The branch is gone, or you want to continue in the main checkout. The thread then edits the main folder, so check which branch it has checked out. |
| **Resolve thread**                      | Resolves the thread, as Resolve does elsewhere.                                                                                                          | The work is finished or no longer needed.                                                                                                          |

If a file sits at the folder's path, **Recreate folder** says so instead: move the file, then try again. If the owner record's repository can't be reached, it says so and recreates nothing. For a coordinator thread, releasing the queue keeps queued requests on their own model, as **Resume** does.

The failed message never reached a model. After a repair, send it again.

## When the project's own folder is missing

A project's folder can go away on its own: it was deleted, or it is a link onto an external drive that is not connected. That never stops the project.

What the app does:

- The coordinator and every thread without a worktree run in the project's app folder, `~/Persi/Projects/<project>` for the installed app. The folder is checked again on every turn.
- Each turn tells the agent which folder is missing, why, and that repository files are not in the app folder and must not be recreated or cloned there.
- Routines keep running. A routine's check command does not run in the app folder; it is recorded as deferred.
- Runs that failed because the folder was missing do not count toward the failure breaker, and a queue held only by such a failure is released on the routine's next tick. A Stop or a Resolve keeps its hold.
- A thread in a worktree of its own keeps that worktree. A new thread that needs a new worktree is refused until the folder is back.
- Nothing is created at the missing path or at the target of the link. An empty folder there would hide the drive when it returns.

A folder the app is not allowed to read, or that answers with a disk error, is not missing: the turn fails and names that cause.

The project page names the folder, the reason and the app folder in use, and looks again every 30 seconds. To get back:

| Action          | Use it when                                                                                                                                                              |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Reconnect       | The drive is away. Connect it; the next turn runs in the project folder with the same conversation. **Try again** on the page checks at once.                              |
| **Relink**      | The folder moved. It opens Project settings at the folder row; choose the new place.                                                                                      |
| **Clone again** | The folder was deleted. Shown only when the project saved the repository it kept at that path and the parent folder is there, never for a link or a drive that is not connected. |

A failed coordinator or thread offers **Try again**, which sends the message again, and **Relink**. Another model is not offered: it would run in the same folder.

Files made while the folder was away stay in the app folder. Move the ones you want to keep; the app never merges them.

## Manual recovery from a shell

Use this when the app is not running, or to repair many threads at once.

1. List which folders open threads use. Never open `statev2.sqlite` yourself, not even read-only; see [The live database](./live-database.md).

   ```sh
   specweave-studio db query "SELECT thread_id, title, json_extract(payload_json,'$.worktreePath') AS path, json_extract(payload_json,'$.branch') AS branch FROM orchestration_v2_projection_threads WHERE deleted_at IS NULL AND archived_at IS NULL"
   ```

2. Find the repository that owns a missing folder. A surviving checkout in the same parent folder names it in its `.git` file:

   ```sh
   cat <parent>/<other-checkout>/.git          # gitdir: <repo>/.git/worktrees/<name>
   git -C <repo> branch --list <branch>        # the branch must exist here
   ```

   For the `<worktrees>/<repo>/<branch>` layout, `<repo>` is usually a checkout with that name next to the project's main folder.

3. Recreate the folder at the exact recorded path:

   ```sh
   git -C <repo> worktree prune
   git -C <repo> worktree add <path> <branch>
   ```

4. If the branch is gone too, recreate it at the commit it was on first (from `git -C <repo> reflog`, the pull request, or a remote), then add the worktree:

   ```sh
   git -C <repo> branch <branch> <commit>
   ```

Then open the thread and send the message again. If the queue stays held, use **Resume** on the queue.

## Rule for any cleanup

Any cleanup of worktrees, by hand or by script, must skip folders bound to open threads. Run the query above first and leave every listed path in place. Keep their branches too: the app rebuilds a missing folder only from its own branch.
