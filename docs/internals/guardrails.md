# Guardrails

Guardrails are checks written from bugs that reached `main`. Each one states a general rule that would have stopped two or more of those bugs in the change that brought them in. The `Guardrails` step of the required PR gate runs them.

```sh
node scripts/studio-guardrails/check.mjs   # this branch against its merge base with origin/main
```

The step compares the merge base with your change and fails on findings that are new; three guardrails only warn. What `main` already has does not block you. Each old finding covers one new finding: the same rule, message, declaration and flagged code. So swapping one for another fails, and so does editing the flagged code itself, while moving it with its file or renaming its declaration does not. In a pull request the comparison is with the branch it targets.

## What runs

| Guardrail                              | On a new finding | What it stops                                                                                                         |
| -------------------------------------- | ---------------- | --------------------------------------------------------------------------------------------------------------------- |
| `studio/no-bare-windows-system-tool`   | Fails            | Starting `powershell.exe`, `reg` or another Windows tool by bare name, or from `ComSpec`.                             |
| `studio/redact-url-login`              | Fails            | Redaction that hides an address's query and leaves its login.                                                         |
| `studio/guard-refuses-unknown`         | Fails            | A permission or limit check that passes when it was not told the value.                                               |
| `studio/require-settled-machine-lists` | Fails            | Leaving a page because a project is missing while machines still answer.                                              |
| `provider-spawn-sites-listed`          | Fails            | A provider file that starts a process and is not in `providerSpawnSites.ts`.                                          |
| `native-wire-parity`                   | Fails            | A Swift or Kotlin list that leaves out a member of the contract list it repeats.                                      |
| `studio/no-posix-only-path-test`       | Warns            | Path tests that hold for `/` paths only. False on code that runs on macOS only.                                       |
| `studio/open-untrusted-file-safely`    | Warns            | `O_NOFOLLOW` without a link check for Windows, or without `O_NONBLOCK` for pipes. False on files only the app writes. |
| `studio/mask-account-in-ui`            | Warns            | An account's email or login shown without its mask. False when the value was masked earlier.                          |

The test-signal rules have [a step of their own](testing.md).

## When a finding is wrong

Suppress one line with the reason: `// oxlint-disable-next-line studio/<rule> -- why this is safe`. For `native-wire-parity`, put `// member: why` at the list. If a guardrail is wrong more than once, narrow it or remove it; a check people learn to skip protects nothing.

## Adding one

1. Start from two or more real bugs from different changes. A type that makes the bug impossible is better than a rule.
2. Add a rule in `oxlint-plugin-studio/rules/` or a cross-file check in `scripts/studio-guardrails/invariants/`, list it in `guardrails.mjs`, and test it on code that is not from the fix.
3. Replay it over past changes with `replay.mjs`, which uses the gate's own comparison. It lists candidates and raised changes; read each one, write the answers to a verdicts file and count again with `--from` and `--verdicts`. A candidate counts only when the finding names the defect or its direct cause, the real fix removes it, and it was new in the change that brought the bug in.
4. Let it fail the gate when it stops two bugs from different changes and at most 1% of the changes it reads get a false alarm. All guardrails together stay at or below 5%. A finding nobody has judged counts as a false alarm. Measure again on changes you did not look at while writing it; a guardrail that goes over 1% there only warns.
5. A rule that falls short but guards something serious can go in with `advisory: true`, which warns and never fails.
