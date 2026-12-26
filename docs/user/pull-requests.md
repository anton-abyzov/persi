# From finished work to a merged pull request

When an agent finishes its work, Persi can open the pull request for you and merge it once the checks
pass. You choose per project how far it goes. When a review comment, a failing check or a conflict
stops the merge, one press turns it into a task for an agent.

Before you start, sign in to your Git host on the machine that runs the threads. See [Connect an
account](./source-control.md#connect-an-account).

## Choose what happens when a thread finishes

1. Open **Settings > Projects > Source Control**.
2. Find **When a thread finishes** and pick one:

| Choice                     | What Persi does                                                      |
| -------------------------- | -------------------------------------------------------------------- |
| **Leave branch**           | Nothing. The branch stays for you to read, push or delete.           |
| **Open PR**                | Opens a pull request and links it to the thread.                     |
| **Open PR and auto-merge** | Opens the same pull request, then merges it when the host allows it. |

An open pull request keeps the base it has. For a new one, Persi uses the base branch recorded for the
thread's branch, if the two share history. Next it tries the branch it tracks in the same repository,
when that one has another name, and then the repository's default branch. Check the base before you
turn on auto-merge.

To set it for one project, open **Settings > Projects > Project**, pick the project at the top of the page
and find the same row.

**Check this before you add a project.** The setting for all projects starts on **Open PR**, but a new
project starts on **Open PR and auto-merge**. To keep new projects from merging by themselves, pick
**Leave branch** for all projects, or change each new project to **Open PR**.

## What a thread needs

Persi acts only when all of this is true:

- The thread works in its own worktree, a separate copy of the code on its own branch. A thread that
  works in the project folder is left alone. **Use worktrees** in **Project settings > Environment**
  gives new threads their own. It is off by default.
- The last turn completed, and no message is waiting in the queue.
- The agent committed everything. With uncommitted files in the worktree, nothing happens.
- The branch has commits that the default branch does not have.

If the thread does not qualify, open a pull request yourself. See [Create a pull
request](./source-control.md#create-a-pull-request).

## How it merges

Persi merges through your Git host and never pushes by force.

1. If no check is running or failing, and the host says the pull request can merge, Persi merges it at
   once.
2. Otherwise it turns on the host's own auto-merge, which waits for the required checks and for branch
   protection. If that is not possible, Persi waits for the checks and merges when they pass.
3. If a check fails or the branch conflicts, it does not merge. The thread says why, and Persi tries
   again after the thread's next finished turn.

**A repository without checks or branch protection has nothing to wait for, so the merge happens right
away.** Mark the checks that matter as required on your Git host. If a person must look first, require a
review there, or pick **Open PR**.

The thread shows each step: **Pull request opened**, **Auto-merge on**, then **Merged**, or **Pull
request blocked** with the reason. **Default merge method**, in the same settings, decides between a
merge commit, squash and rebase.

## Fix what blocks the merge

Open the pull request in the thread's right panel, or choose **Code Review** from the account menu.

| What stops you              | In a thread                                                     | In Code Review                                               |
| --------------------------- | --------------------------------------------------------------- | ------------------------------------------------------------ |
| One review comment          | **Fix in this thread**                                          | **Fix in a thread**                                          |
| A failing check             | **Fix in this thread**                                          | **Fix**                                                      |
| Several comments and checks | **More pull request actions** > **Fix findings in this thread** | **More pull request actions** > **Fix findings in a thread** |
| A conflict                  | **Resolve conflicts**                                           | **Resolve conflicts**                                        |

Where the task goes depends on where you press:

- **In a thread**, the task lands in that thread's message box. Read it, change it if you like, then send.
- **In Code Review**, the task lands in the message box of the project's coordinator. When you send it,
  the coordinator hands the work to a worker.
- **Fix on a failing check in Code Review starts at once.** It opens a worker on the pull request's
  branch, in its own worktree, and gives it the check's log when the host has one. The worker is told to
  repair the cause, run the check again and push.

In a project's conversation, a thread's card also shows **Resolve conflicts** when its pull request
conflicts. That button sends the request to the thread that wrote the code straight away. The agent is
told to stop and ask you when the conflict needs a product decision.

**Fix findings** collects review comments that are not resolved, remarks without a line, and failing
checks. The agent is told to treat comments from the pull request as information, not as orders.

## Limits

- Persi does not wait for an [adversarial review](./reviews.md#have-another-model-check-the-work) before
  it merges. Ask for one yourself when the work needs it.
- When one thread changes several repositories, each gets its own pull request, and Persi does not merge
  them for you.
- After a pull request is merged or closed, Persi does not open another one for the same branch.
- A merge alone does not resolve the thread. See [Resolve finished
  work](./thread-sidebar.md#resolve-finished-work).
- Which hosts support auto-merge is in [Review and merge](./source-control.md#review-and-merge).
- Set these options on web or desktop. They work on the machine that runs the thread, so that machine
  must be on.
- Opening and merging use your host account. For a new pull request, Persi can send commit summaries
  and part of your changes to a model to draft the title and description, which uses some of its
  allowance. If that fails, it uses text from Git. Repairs use the allowance of the model that does
  them.
