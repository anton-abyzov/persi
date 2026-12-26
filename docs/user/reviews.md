# Review the work

See exactly what an agent changed, point at the line that is wrong, and send your comment back with
your next message. When you want another opinion, have a model from a different maker look for
mistakes, or let the agent ask a stronger model while it works.

| You want to                                 | Use                                                          | Runs by itself                              |
| ------------------------------------------- | ------------------------------------------------------------ | ------------------------------------------- |
| Read the changes                            | [The **Diff** panel](#read-the-changes)                      | No                                          |
| Tell the agent what to change               | [Comments on lines](#comment-on-a-line)                      | No                                          |
| Have finished work checked by another model | [**Adversarial review**](#have-another-model-check-the-work) | Only if you turn on automatic review        |
| Give a working agent a second opinion       | [**Advisor**](#let-the-agent-ask-a-stronger-model)           | Off. Once on, the agent decides when to ask |

## Read the changes

1. Open the thread.
2. Press `Cmd+D` on macOS or `Ctrl+D` on Windows and Linux. The **Diff** panel opens on the right. If
   the terminal has focus, these keys split the terminal instead.
3. Pick what to compare in the menu at the top left of the panel:
   - **Changes**: the whole branch against its base.
   - **Uncommitted**: work that is not in a commit yet.
   - **Latest turn**: what the agent changed the last time it worked.
   - **Turn**: any earlier turn.

You can also press **Open diff** on the list of changed files in the conversation.

The panel hides changes that only touch spaces until you press **Show whitespace changes**. Change
that, the layout and how files open in **Settings > Projects > Threads**, under **Diffs**.

## Comment on a line

1. In the **Diff** panel, move the pointer to a line and press the **+** beside it.
2. Write what should change and press **Comment**.
3. Repeat for other lines. Every comment waits in the message box.
4. Add a message if you like, then send. The agent gets each comment with its file, its lines and the
   code.

Nothing goes to the agent before you send. To drop a comment, point at it and press **Delete comment**
(the trash icon).

In a pull request, select a line in the **Code** tab. **Add to agent** puts your comment in a message
box. **Add to review** keeps it for a review on the Git host, where other people can read it.

## Have another model check the work

An adversarial review asks a model from a different maker to find bugs, risky assumptions, missed
requirements and security problems. Claude never reviews Claude's work.

1. Open the thread's menu, or the command palette with `Cmd/Ctrl+K`.
2. Choose **Adversarial review**.
3. A notice names the model that took the review. Press **Open** to read along.

The review is a thread of its own. It lists its findings by severity, each with the file and line. It
does not fix them: take the ones you agree with back to the thread that did the work.

![A finding names the file and line: a 10.10 dollar subtotal is rounded to 8.58 instead of 8.59](../images/reviews/finding.webp)

Here GPT checked code that Claude wrote and found a rounding error of one cent. After the fix, a second
review confirmed it and found one more thing:

![The second review says the fix agrees with the page and finds that an empty cart shows two different totals](../images/reviews/second-review.webp)

The reviewer comes from the **Review** track in **Settings > Models > Tracks**. Persi takes the first
model on that list that can run now and belongs to another family than the work. If none can, it tells
you why. You need access to models from at least two makers, through two sign-ins or through one provider
that offers both, such as GitHub Copilot.

### Automatic review

Automatic review is off by default. To turn it on, use **Review each finished increment** on the
**Review** track. One review then starts when a thread finishes and every task in its
[SpecWeave plan](./plans-and-board.md) is done or skipped. Work without such a plan gets no automatic
review.

- **For one project:** set **Automatic review** in [its model
  settings](./project-settings.md#models-for-one-project).
- **For one thread:** open the model options menu in its message box and set **Adversarial review** to
  **Follow project**, **On** or **Off**.

Turning it off does not stop reviews that you or an agent ask for, or the review that is part of closing
a plan.

## Let the agent ask a stronger model

The agent keeps its own model, asks a stronger one to look at its approach, then carries on. This helps
most where a wrong turn costs more than a second opinion.

1. Open **Settings > Models > Tracks** and find **Advisor**.
2. Turn on **Let threads ask a stronger model**.
3. Leave **Advisor model** on its default, the project's Complex track, or pick a model.

Persi tells the agent to ask before the real work starts, before it reports the work as done, and when
it is stuck. You can also write "ask the advisor" in a message. Open the row **Asked the advisor** in the
conversation to read the advice. The agent weighs it and does not have to follow it.

A Claude thread can use Claude's own advisor, which reads the whole conversation. It can be the same
model as the thread, and Claude sometimes hides its advice from you. To use only Persi's advisor, turn off
**Claude's own advisor**.

To turn it on or off for one project, use [its model
settings](./project-settings.md#models-for-one-project). For one thread, open the model options menu and
set **Advisor** to **Follow project**, **On** or **Off**. If a Claude thread asks an advisor while yours
is off, Claude Code has one in its own settings. **Off** on the thread stops that too.

## What it costs

These features use the models you are signed in to, on your own accounts.

- **Diffs and comments** use no model until you send the message.
- **An adversarial review** uses the allowance of the model that reviews. Accounts billed per token are
  passed over. The exception is a Gemini or Vertex model that you put on the **Review** track yourself: it
  runs, and you pay for it. The same holds for one you pick as **Advisor model**.
- **The advisor** uses the allowance of the advisor model. A thread can ask 3 times per run. Change that
  in **Consults per run**, from 1 to 10. This limit does not count questions to Claude's own advisor. When
  that advisor uses a Fable model, it is billed to Claude usage credits.

Both also take time. In measured runs, reviewed work took a median 2.6 times as long as the same work
before review. Each question to the advisor adds about 2 minutes.

## Limits

- The **Diff** panel and **Adversarial review** are on web and desktop. The panel needs a Git repository.
- A chat without a project has no **Adversarial review**.
- The switches for automatic review and the advisor are kept per machine.
- A turn that failed has no diff of its own. Use **Uncommitted** or **Changes** to see its work.
- A turn's diff over 10 MB is cut. The panel lists the files it left out.
- The reviewer is told to change nothing. That is an instruction, not a lock: it works in the same
  folder as the thread it reviews. If the project has a saved [access mode](./permission-modes.md),
  the reviewer gets that one, which can allow more than the thread it reviews. Otherwise it gets the
  thread's own mode. Team rules still apply.
- Automatic review covers threads a person starts and the work they hand to workers. It does not cover
  work that a routine started, unless that thread's own review is **On**.
- A review can miss things. Read the diff before you merge something that matters.

To have your GitHub pull requests reviewed as you push, see [Cross-model PR
review](./project-settings.md#cross-model-pr-review). To merge the result, see [From finished work to a
merged pull request](./pull-requests.md).
