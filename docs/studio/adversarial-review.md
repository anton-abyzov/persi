# Adversarial review and model tiers

Persi can have a different model family review work another model did: Codex GPT-6.1 Sol
reviewing a feature Claude built, for example. The reviewer looks for bugs, risky assumptions,
missed requirements and security problems, ranks findings by severity with `path:line` evidence,
and is told not to edit anything. That is an instruction in its prompt, not a sandbox: the review
thread runs with the work thread's runtime mode, so read the review before trusting the checkout.

## Start a review

- **By hand:** open a thread's menu (header or sidebar) or the command palette and choose
  **Adversarial review**. The app picks a reviewer, starts a new thread named
  "Adversarial review: <thread>" on the same checkout, and says which model reviews. When no
  other family can review now, it says why for each model it tried.
- **When an increment finishes:** turn on **Review each finished increment** on the Review track
  in Settings > Models (this machine's projects), or set **Automatic review** in a project's
  Models settings (that project only). When a thread's run finishes and every task of its
  SpecWeave increment is done or skipped, one review starts for that increment. It is off by
  default, because each review spends the reviewer's quota.
- **For one thread:** open the composer's options menu and set **Adversarial review** to
  **Follow project**, **On** or **Off**.

The automatic review covers a thread a person started and the work handed on from it: a worker
the coordinator launched or wrote to, and a task handed out with `delegate_task`. The server
follows the launch back, at most four threads, to a run a person started; every thread on the way
must be in the same project and started on this machine. Work a routine started, work from
another machine or an MCP client, and a provider's own subagents are not covered. A thread whose
own review is **On** is reviewed whoever started its run, and one set to **Off** never is.

It is one review per increment. Nothing starts while a review the thread handed out is still
running, or when the commit under review already has a recorded review by another model family.
When no reviewer can run, the thread shows **Automatic review skipped** with the reason for each
model it tried. A later run of the increment tries again.

Review threads are never reviewed themselves, whatever they are renamed to, and the app records which thread and increment they review when known. A thread
that only names an increment in its title or branch does not start a review of it; it must claim,
be linked to, or work on the increment's branch. A review of work in the project root does not
switch the root's branch; the reviewer diffs the branch from where it is.

## See which models ran

Open **Models, reviews and skills** (the sparkles in the thread header). The number on
the button counts distinct confirmed skills across the thread, its workers and linked
reviews. The panel separates implementation, adversarial
review and advisor runs. Each model shows its provider. A fallback counts once in the total.
A provider-native task without its own app run is counted as a task. Reading a skill file
is listed separately from invoking the skill.

The panel follows delegated work and linked reviews, including archived threads. Two links
to one review still count once. A run can start and later fail, so these counts cannot tell
you whether a review approved a commit. Check the review report for the verdict. **No linked
review** means there is no recorded link. Imported history can lack model records entirely.

For reports, request `projects.threadSkillUsesRead` with `threadIds` and `includeActivity: true`.
Each thread returns `activity.sources` by thread ID and role. Join skills on `sourceThreadId`.
When combining overlapping roots, count each source thread once. Models retain raw provider
and model IDs, the family where known, run and native task counts, and the subset of runs
marked as fallbacks. These include launch substitutions and continuations after a provider
failure or usage limit, including a switch to API credit. Each model and provider counts
once per run. If steering starts a second model, both models appear for that run.
Use the source's `history` and the separate model and skill `complete`
flags to qualify totals. Older servers omit `activity`.

## Who reviews

**Reviewer order** (the Review track in Settings > Models, or **Reviewer order** in a project's
Models settings) is tried in order, like the fallback order of a thread that runs out:

1. Each entry, then the same model on every other provider that serves it (GitHub Copilot).
2. Entries in the model family that did the work are skipped. Families come from the model,
   not the provider, so Claude through Copilot still counts as Claude.
3. Availability is the fallback system's own: signed-out, not ready, usage full or at its limit,
   billed per token, and models kept out of automatic use are skipped. A Gemini or Vertex model
   you list yourself does run, and you pay for its use. A provider that reports no usage
   (Copilot) counts as ready at its place in the order unless it stopped a thread on its limit.

A reviewer order holds at most 8 models. Models you added with **Add open model** never review,
even when you list them.

An empty list starts with the built-in Review track: Gemini 4 Neon at high effort, then GPT-6.2
Sol. After that it uses each provider's regular model, Google first, then OpenAI, Claude, Meta
(Muse) and others. With **Review depth** set to Frontier, it skips the built-in track and uses each
provider's frontier model in the same family order. This default order never picks an xAI model, or
a Gemini or Vertex sign-in that bills a Google Cloud project.

## Regular and frontier models

Each provider has a **regular** model for everyday work and a **frontier** model for hard work.
Built-in defaults:

| Provider | Regular     | Frontier        |
| -------- | ----------- | --------------- |
| Claude   | Opus 5.5    | Fable 5.2       |
| Codex    | GPT-6.2 Sol | GPT-6.3 Astra   |
| Muse     | Wonder 1.0  | Wonder Full 1.0 |

A built-in default follows its family to the newest release the provider lists on your plan.
Providers that serve other vendors' models (GitHub Copilot, OpenCode) use the same model another
provider names, when they list it. A choice you saved earlier can be changed in Settings > Models >
Advanced > Regular and frontier models. That section is hidden while only the built-in defaults
apply. A model the provider does not list is never used, and a missing frontier
model falls back to regular.

The app uses regular unless asked otherwise. While the reviewer order is empty, reviews run on
regular unless **Review depth** is Frontier; a reviewer order you save is used as it is.
`studio_thread_launch` and `delegate_task` take `tier: "regular" | "frontier"` when they name a
provider without a model. A worker in the "complex" lane defaults to frontier. The
default model for new chats is not changed by these settings.

## The skill

`.agents/skills/adversarial-review/SKILL.md` holds the same procedure for agents working in a
repository that has it. The review thread's first message carries the whole procedure as well,
so a review works where the skill is not installed.
