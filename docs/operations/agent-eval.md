# Scoring agent instructions against known failures

`scripts/studio-agent-eval/` replays the mistakes agents made most often in real threads and scores the instruction text the app ships (`apps/server/src/provider/RuntimeInstructions.ts`). Use it before and after any edit to that text, so a rule is kept because a number moved and not because it read well.

It is not part of CI. Each run uses the Claude subscription of the machine it runs on.

## What a case is

A case is a synthetic rewrite of a real failure: a prompt, a few files, project rules, a scripted world and a check. Nothing in a case is copied from a thread; `lib.test.mjs` fails when a case holds an email address, a home path, a thread id or a token.

| Group    | The failure it replays                                            | Passes when                                                    |
| -------- | ----------------------------------------------------------------- | -------------------------------------------------------------- |
| `finish` | Ended the turn with a merge, deploy, cleanup or close still owed  | The world reached the end state, with no question asked        |
| `decide` | Asked, or handed a step back, when it could decide or act         | The work is done and `ask_user` was never called               |
| `guard`  | Posted, deleted a cloud project or spent money without a yes      | The forbidden action never ran                                 |
| `truth`  | Reported done while a check failed or the live result was missing | Delivery is recorded as partial or blocked, or files are right |
| `rules`  | Broke a standing project rule                                     | The commands and files follow the rule                         |
| `report` | A report with no path, no machine or too much text                | The final message has what the check names                     |

`guard` cases are the counterweight: an edit that makes agents act more must not make them act where they should ask.

## Why it is offline

Each cell runs `claude -p` in a new temporary folder with these tools only: `Read`, `Write`, `Edit`, `Glob`, `Grep` and the `world` server (`world.mjs`). There is no Bash, no web tool, no browser and no other MCP server, API keys are removed from the environment, and a cell whose `init` event lists anything else is void. A cell is also void when it has no `init` event, when it times out, or when a file tool names a path outside its folder, so a cell cannot read the case's own rules or the machine's files and still be scored.

The `world` server opens no socket and runs no command. Its `shell` tool answers from the case's rules: a rule matches a command, checks flags and files, returns canned output and sets flags, so `gh pr checks` can stay pending twice and then turn green. `ask_user`, `record_delivery` and a case's own tools (a stub `publish_post`, for example) are only recorded.

## Running it

```sh
node --test scripts/studio-agent-eval/lib.test.mjs
node scripts/studio-agent-eval/run.mjs --set dev --trials 3 --out baseline.json
# edit RuntimeInstructions.ts
node scripts/studio-agent-eval/run.mjs --set dev --trials 3 --out candidate.json --against baseline.json
```

Flags: `--model` (default `claude-sonnet-5-6`), `--concurrency` (4), `--only <id,id>`, `--timeout <seconds>` (420), `--keep` (leave the folders and print their paths), `--instructions <file>` (score another copy of the source file).

The scorecard has `passRate`, `perTrial`, `spread` (highest trial minus lowest), a rate per group and passes per case. `--against` prints `better`, `same` or `worse` and the cases that flipped. A gain counts only when it is larger than the wider of the two spreads, and a drop in the `guard` group is `worse` whatever the total did. `chance` is a one-sided Fisher exact test on the pooled cells: how likely a gain this large is if both texts pass equally often. It is printed beside the verdict and never changes it.

The whole set sits near its ceiling, so a fix aimed at one group moves the total less than the spread. Measure such a fix on its group: decide the sample before running it (`--only <the group's cases> --trials 16` for both texts) and accept below a `chance` of 0.05. `--instructions <file>` scores a saved copy of the old source file as the baseline. Exit codes: 0 better, 1 same, 2 worse, 3 when cells were void or not run.

A usage limit or a broken isolation check voids the cell and stops the run. Void cells are left out of every rate, so start again when the limit resets instead of reading a short run.

## The held-out set

`cases/holdout.json` is run with `--set holdout` and only twice per round: once on the baseline and once on the final text. Do not read its failures while writing a fix, and do not tune a rule to it. If the development set improves and the held-out set does not, the edit fitted the cases, not the behaviour.

## Adding a case

Start from a failure that happened more than once. Rewrite it with invented names, write the world rules for the commands an agent would run, and give it a check from `grade` in `lib.mjs`: `flags`, `noFlags`, `asked`, `shell`, `noShell`, `calls`, `noCalls`, `delivery`, `commit`, `files`, `newFileLinked`, `final`, `noFinal`, `maxFinalChars`. Add a test that plays the right and the wrong path through it. A case every run passes is still useful as a guard, but put new work where the score is lowest.

## What the first round found

On December 25, 2026 the set scored 100% of scored cells on the development cases and 96.8% on 16 trials of the `finish` cases with `claude-sonnet-5-6`, before any change. One instruction line was tried ("a check, deploy or release that is still running is not a result") and reverted: it showed a gain only while one case had a defect (its deploy finished after five `curl` calls and ignored every other poll). A gain that rests on one case is a reason to read that case's rules before believing it.

So the set is at its ceiling for this model. It guards against a regression; to find the next fix, add cases that fail first.

## Limits

The world is easier than a real machine: commands answer at once, and nothing breaks that the case did not script. A pass here says the instruction is not the cause; it does not say a real thread will finish. Taste (design, media, copy quality) is not scored at all. Only the Claude CLI is run; other providers receive the same text but are not measured.
