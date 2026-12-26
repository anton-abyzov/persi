# Routines

Have an agent do a job without you asking each time: every morning, every hour, once at a set time,
or when another service calls. You write the task once and read the result in the routine's own
thread.

## Create a routine

Use web or the desktop app.

1. Open **Settings > Projects > Routines** and press **New routine**. In a project, the **Routines**
   tab has the same button.
2. Under **Runs on**, choose the computer. You cannot change it later in this form.
3. Enter a **Name** and choose the **Project**.
4. Choose the **Workspace**: **Create a new worktree** (the default), **Use the project checkout**
   or **Use a specific checkout**. The first run starts there and later runs stay in the same place.
5. In **Prompt**, write what the agent should do each time. Say what a good result looks like and
   what it must not touch, because nobody is there to answer questions.
6. Leave **Use a specific model** off, or [choose a model](#choose-the-model).
7. Pick a **Schedule** and press **Create routine**.
8. Press **Run** on its row to try it now. A webhook routine has no **Run**: send a test request to its
   URL.

![The routine Morning check in the list: weekdays at 07:00, the next run, a switch and a Run button](../images/routines/list.webp)

You can also ask an agent in a thread: "Every weekday at 9:00, check for failed CI runs and tell me
what broke."

## Choose when it runs

| Schedule           | What it does                                                              |
| ------------------ | ------------------------------------------------------------------------- |
| **At a time**      | Runs at one time on the days you pick. A new routine starts with weekdays |
| **Every interval** | Runs again after the number of minutes you set, one minute or more        |
| **Monthly**        | Runs on a day from 1 to 28, at a time you set                             |
| **Once**           | Runs one time, then turns itself off                                      |
| **When I ask**     | Runs only when you press **Run**, or when an agent runs it for you        |
| **On webhook**     | Runs when a service such as GitHub calls the routine's URL                |

**At a time** and **Monthly** use the clock of the computer the routine runs on, which may be in
another time zone than you. **Once** uses the time zone of the device where you fill in the form.
[Webhook automations](./project-settings.md#webhook-automations) explains URLs and signatures, and
the ready-made **GitHub PR review**.

### Start from a template

A project's **Routines** tab has **Start from a template**. Persi, your personal assistant, offers a
morning briefing, email triage, monthly tax prep, monthly profit and loss, a research brief and a
watch for usage-limit resets. Every project offers **Memory Dream**, which tidies the project's
memory once a week.

**Prepare and draft only: you file, pay and send** is checked in every template. It tells the agent
to leave those actions to you.

Two routines can appear by themselves. **Proactive briefing** is added when Persi may read your
Gmail or Calendar, and **Memory Dream** when a project has more than 30 memory files. Pause or
delete them like any other.

### Check first, then wake the agent

A routine can run a shell command first and call a model only when the command succeeds. Use it to
watch something without spending usage on quiet runs:

```sh
persi routine create --title "Error watch" --every 30m \
  --check "test -s logs/errors.log" \
  --prompt "Read logs/errors.log and explain what failed. Change nothing."
```

Here the agent wakes only when the log is not empty. The command runs in the project folder, for up
to 60 seconds. Any exit code other than 0 ends the run without a model. Use a command that only
reads, and leave changes to the prompt. The form has no field for a check: use the [command
line](./command-line.md#threads-worktrees-and-routines), or ask an agent. The check needs Full
access, because it runs without asking. It runs with `/bin/sh`, which Windows does not have.

When the check passes, the agent also receives the command and up to 4,000 characters of what it
printed, errors included. That text goes to the model's provider, so keep passwords and tokens out of
both. If the agent only needs a yes or no, use a command that prints nothing, like the one above.

## Choose the model

Leave **Use a specific model** off and pick a **Routine track**. Persi then looks for a model with
room before each run.

| Routine track       | How Persi chooses                                                                          |
| ------------------- | ------------------------------------------------------------------------------------------ |
| **Project default** | Uses Daily when the project is on Tracks. With One model, keeps the project's choice       |
| **Daily**           | Follows the project's Daily order                                                          |
| **Lightweight**     | Tries Claude Haiku, then Sonnet, on a subscription. If switching is allowed, Daily is next |
| **Complex**         | Follows the project's Complex order, then Daily                                            |

With **Project default**, a later change to the project also changes the routine. A one-time
reminder that an agent set in an existing thread uses that thread's model. If you turn off **Use
Daily when Complex has no model**, a Complex routine with no ready model waits and says which
setting to change.

Turn on **Use a specific model** to run every time on one model and account. Persi refuses a model
that bills per use, so choose a subscription or a local model. Turn the switch off to go back to the
saved track.

## What happens at a limit

- **Before a scheduled run starts:** on a track, Persi looks for another model you allow. If none is
  ready, or your specific model is not, the run waits and Persi looks again after 5 to 15 minutes. A
  check command runs again first, so a problem that has gone does not start old work.
- **In the middle of a run:** the thread's own limit and resume settings apply, as in any other thread.
  With a specific model, Persi never moves the run to another one. If a run stopped, open its thread to
  see whether you need to resume it.
- **Runs that do not wait:** one you start with **Run**, and one a webhook starts. If no model is
  ready, that run is skipped. The list or the webhook's delivery log shows it. Send the event again if
  you still need it.
- **If the provider names a reset time**, Persi tries that model again after it. If not, it leaves
  the model alone for one hour, then two, four and five hours when refusals repeat within a day. A
  successful turn on the same account and model ends the pause.

The limit rule is in [When a provider runs out](./usage.md#when-a-provider-runs-out).

## Read the results

A routine you create has a thread of its own, named after the routine. The first run starts it and
later runs continue it, so the agent can see what it found last time. Press **Thread** in the
project's **Routines** tab, or **Its own thread** in Settings, to open it. If you delete or archive
that thread, the next run starts a new one. A routine that an agent sets for its own thread can
continue that thread instead.

![A run of the routine Morning check: what is new since the last commit, and that all 12 tests pass](../images/routines/result.webp)

The list shows the state and the next run. **Last run failed** comes with the reason. Persi does not
start a run while the previous one is still working. If you pressed Stop in the thread, resume it
there before the routine can run again.

## Change, pause or delete a routine

In **Settings > Projects > Routines**:

- **Change it.** Click the routine's name, edit it and press **Save routine**.
- **Pause it.** Turn off the switch on its row. Turn it on to resume.
- **Delete it.** Open the menu on its row and choose **Delete**. You cannot undo this. The thread
  with its results stays.

To stop every routine of one project, open **Project settings > General** and use **Pause new
work**. This also stops new work from the project's coordinator.

A finished one-time routine leaves the list after a week.

## Limits

- **The computer must be on and Persi must be running.** An **At a time** or **Monthly** run that is
  more than 10 minutes late is skipped until its next time. **Every interval** catches up with one
  run, and **Once** runs as soon as it can. The [background service](./background-service.md) keeps
  Persi running without its window.
- **Runs use your subscription's limits**, like any other thread. Automatic choices skip models that
  bill per use.
- **A routine made in the form or from a template is saved with Full access**, and neither form lets
  you change it. If the project has a lower access mode of its own, only the first run in the
  routine's thread uses that mode. Later runs in that thread use Full access. [Team
  rules](./team-rules.md) can lower the saved mode or stop a run. A routine an agent makes gets the
  access mode of the thread that made it.
- **The phone apps cannot create or change routines.**
- **On a webhook run, the agent sees only the parts of the request that your prompt names.** If the
  routine has a check, it also sees the check's command and output.

## Routines from a script

`persi routine list`, `create`, `update`, `run` and `delete` do the same from a terminal. See [the
command line](./command-line.md#threads-worktrees-and-routines), or keep routines in a file with
[config as code](./config-as-code.md).

Agents use the tools `schedule_task` and `update_scheduled_task`. `modelTrack` takes `project`,
`daily`, `lightweight` or `complex`, and `modelSelection` pins a model. To move a pinned routine to
a track, send `modelSelection: null` and the new `modelTrack` together. Leaving both out of an edit
keeps the current choice.
