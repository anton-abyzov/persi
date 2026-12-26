# Guardrails

Guardrails are checks written from bugs that reached `main`. Each one states a general rule that would have stopped at least two of those bugs in the pull request that brought them in. The `Guardrails` step of the required PR gate runs them.

```sh
node scripts/studio-guardrails/check.mjs   # this branch against its merge base with origin/main
```

The step compares the merge base with your change and fails on findings that are new. What `main` already has does not block you. Findings are matched one to one, so there is no count to raise, and swapping an old finding for a new one still fails. Moving or lightly editing flagged code does not.

## What runs

| Guardrail                              | What it stops                                                                                         |
| -------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `studio/no-bare-windows-system-tool`   | Starting `powershell.exe`, `reg` or another Windows tool by bare name, or from `ComSpec`. Warns only. |
| `studio/no-posix-only-path-test`       | Path tests that hold for `/` paths only.                                                              |
| `studio/redact-url-login`              | Redaction that hides an address's query and leaves its login.                                         |
| `studio/open-untrusted-file-safely`    | `O_NOFOLLOW` without an `lstat` for Windows or `O_NONBLOCK` for pipes.                                |
| `studio/guard-refuses-unknown`         | A permission or limit check that passes when it was not told the value.                               |
| `studio/require-settled-machine-lists` | Leaving a page because a project is missing while machines still answer.                              |
| `provider-spawn-sites-listed`          | A provider file that starts a process and is not in `providerSpawnSites.ts`.                          |
| `native-wire-parity`                   | A Swift or Kotlin list that leaves out a member of the contract list it repeats.                      |

The test-signal rules have [a step of their own](testing.md).

## When a finding is wrong

Suppress one line with the reason: `// oxlint-disable-next-line studio/<rule> -- why this is safe`. For `native-wire-parity`, name the member in a comment of the same file. If a guardrail is wrong more than once, narrow it or remove it; a check people learn to skip protects nothing.

## Adding one

1. Start from two or more real bugs from different changes. A type that makes the bug impossible is better than a rule.
2. Add a rule in `oxlint-plugin-studio/rules/` or a cross-file check in `scripts/studio-guardrails/invariants/`, list it in `guardrails.mjs`, and test it on code that is not from the fix.
3. Replay it over past changes with `replay.mjs`. A candidate counts only when the finding names the defect, the real fix removes it, and it is new in the change that brought the bug in.
4. Keep it when it stops two bugs from different changes and at most 1% of the changes it reads get a false alarm.
