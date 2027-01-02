import {
  MessageId,
  ThreadId,
  type ThreadIncrementProgress,
  type ThreadPullRequestLink,
} from "@specweave-studio/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  decideUnfinishedWorkContinuation,
  detectUnfinishedWorkAdmission,
  isUserStopOrPauseRequest,
} from "./unfinishedWorkContinuation.ts";

const baseThread = {
  id: "thread:delegated-task:video-factory",
  archivedAt: null,
  deletedAt: null,
  settledAt: null,
  settledOverride: null,
  runtimeMode: "full-access" as const,
  interactionMode: "default" as const,
  pullRequests: [] as ThreadPullRequestLink[],
};

const baseShell = {
  lineage: {
    parentThreadId: "project-coordinator:p1",
    relationshipToParent: "subagent" as const,
  },
  creationSource: "mcp" as const,
  pendingRuntimeRequest: null,
  hasActionableProposedPlan: false,
  reportedBlocker: null,
  reportedWait: null,
  pendingBackgroundTasks: [],
  heldQueuedCount: 0,
  lastErrorClass: null,
};

const personMessage = (id: string, text = "YES!", extra: { readonly createdAt?: string } = {}) => ({
  id: MessageId.make(id),
  createdBy: "user" as const,
  creationSource: "web" as const,
  text,
  ...extra,
});

const activeIncrement = (
  overrides: Partial<ThreadIncrementProgress> = {},
): ThreadIncrementProgress =>
  ({
    incrementId: "2143-prevent-premature-unblocked-stops",
    binding: "manual",
    status: "active",
    readable: true,
    criteria: [{ id: "AC-01" }],
    tasks: [
      { id: "T-01", title: "Done task", status: "done" },
      { id: "T-02", title: "Remaining task", status: "planned" },
    ],
    ...overrides,
  }) as unknown as ThreadIncrementProgress;

describe("unfinishedWorkContinuation regressions", () => {
  it("preserves Stop as the default across all Round 1-3 stop phrases, technical targets, queue releases, and admissions", () => {
    const mustStopPhrases = [
      "Stop",
      "Stop.",
      "Stop this",
      "Stop it",
      "Stop everything",
      "Stop all work",
      "Stop what you're doing",
      "Stop after T-01",
      "Pause the increment",
      "Cancel it",
      "Abort everything",
      "Stop, don't continue",
      "Stop. Check with me first.",
      "Stop here and verify with me before you go on",
      "Stop, build is broken",
      "Stop, continue tomorrow",
      "Pause, resume on Monday",
      "Stop, proceed only when I say so",
      "Stop the database migration",
      "Stop the service rewrite",
      "Stop the server work, I'll take over",
      "Just stop",
      "Wait, stop",
      "Yes, stop",
      "Actually, stop",
      "Can you please stop",
      "Stop the dev server and wait for me",
      "Stop asking me and just stop",
      "Stop asking, stop working",
      "Stop using mocks and wait",
      "Stop waiting for CI and leave the PR open",
      "Stop waiting for checks. I'll merge it myself.",
      "Stop the dev server. Stop everything.",
      "Stop the server. We are done.",
      "Stop the dev server, don't touch anything else",
      "Stop asking. I got it from here.",
      "Stop the server. Enough.",
      "Stop the server. I'll take it from here.",
      "Stop the dev server, I'll do the rest.",
      "Stop asking, I'll decide.",
      "Stop the dev server. I'll test it myself.",
      "Stop asking. I've had enough.",
      "Stop asking, enough for now, thanks.",
      "Do T-01 only, then stop.",
      "Wait.",
      "Just write the plan, do not implement yet.",
      "Don't start T-02 yet",
      "Do not touch the code",
      "Implement T-01, then wait for my review before T-02",
      "That is enough for today",
      "I'd like you to stop working on this",
      "You should stop",
      "Put this on hold",
    ];
    for (const phrase of mustStopPhrases) {
      expect(
        isUserStopOrPauseRequest({
          id: MessageId.make("msg-stop-table"),
          createdBy: "user",
          creationSource: "web",
          text: phrase,
        }),
        `expected Stop for: ${phrase}`,
      ).toBe(true);
    }

    const nonStopPhrases = [
      "Stop the dev server and then finish the tests",
      "Stop the preview server",
      "Cancel the old CI run and re-run it",
      "Stop asking and finish it",
      "Stop asking for approval",
      "Stop using mocks",
      "Stop waiting for CI",
      "Stop asking and keep going, I'll review at the end",
      "Stop the dev server, then finish. I'll be away.",
      "Stop asking me and don't stop until it's done",
      "Stop asking, you have enough information",
      "Don't publish yet, finish the six-chapter video.",
      "Wait, don't stop until the tests pass.",
      "Implement increment 2143 end to end. Don't change the public API.",
      "Finish the increment, but do not touch the billing module.",
      "Fix the login page. Do not start the dev server, use the running one.",
      "Don't proceed past failing tests, fix them",
      "Continue",
    ];
    for (const phrase of nonStopPhrases) {
      expect(
        isUserStopOrPauseRequest({
          id: MessageId.make("msg-nonstop-table"),
          createdBy: "user",
          creationSource: "web",
          text: phrase,
        }),
        `expected non-Stop for: ${phrase}`,
      ).toBe(false);
    }

    // Round 3 Medium #3: real admissions are not hidden by local preview/build/verification wording.
    expect(
      detectUnfinishedWorkAdmission(
        "I stopped prematurely. The full video isn't ready yet. The preview build is running on port 3000.",
      ).matched,
    ).toBe(true);
    expect(
      detectUnfinishedWorkAdmission("T-03 is still unfinished. Verification is pending.").matched,
    ).toBe(true);
    expect(
      detectUnfinishedWorkAdmission("The PR is not ready yet; CI is still running.").matched,
    ).toBe(false);
    expect(
      detectUnfinishedWorkAdmission("The PR is not ready yet; checks are pending.").matched,
    ).toBe(false);
    expect(detectUnfinishedWorkAdmission("None of the chapters remain unfinished.").matched).toBe(
      false,
    );
    expect(
      detectUnfinishedWorkAdmission("Nothing in this increment remains unfinished.").matched,
    ).toBe(false);
    expect(
      detectUnfinishedWorkAdmission(
        "Fixed the bug where the spinner showed when a download is not complete yet.",
      ).matched,
    ).toBe(false);
    expect(
      detectUnfinishedWorkAdmission(
        "The login page is still unfinished. Should I build it or drop it?",
      ).matched,
    ).toBe(false);

    // Round 3 Medium #4: releasing a queued person message (pre-Stop createdAt) onto a later run clears Stop.
    const releasedDecision = decideUnfinishedWorkContinuation({
      thread: baseThread,
      shell: baseShell,
      runs: [
        { id: "run-1", ordinal: 1, status: "interrupted", userMessageId: "msg-1" },
        { id: "run-2", ordinal: 2, status: "completed", userMessageId: "msg-queued" },
      ],
      messages: [
        {
          id: MessageId.make("msg-1"),
          runId: "run-1",
          createdBy: "user",
          creationSource: "web",
          createdAt: "2027-01-01T10:00:00.000Z",
          text: "Implement increment 2143",
        },
        {
          id: MessageId.make("msg-queued"),
          runId: "run-2",
          createdBy: "user",
          creationSource: "web",
          createdAt: "2027-01-01T10:01:00.000Z",
          text: "Continue with T-02 after that",
        },
      ],
      allTurnItems: [
        {
          type: "run_interrupt_request",
          runId: "run-1",
          cause: "user_stop",
          completedAt: "2027-01-01T10:02:00.000Z",
          message: "Stopped by user",
        },
      ],
      subagents: [],
      completedRunId: "run-2",
      completedRunTurnItems: [{ type: "command_execution" }],
      defersToParent: false,
      increment: activeIncrement(),
      completedAssistantText: "Completed T-01.",
    });
    expect(releasedDecision?.kind).toBe("increment");

    // Round 3 Low #1: a later coordinator delegated_cancel + reassignment cannot erase an earlier person Stop.
    const personStopPreserved = decideUnfinishedWorkContinuation({
      thread: baseThread,
      shell: baseShell,
      runs: [
        { id: "run-1", ordinal: 1, status: "interrupted", userMessageId: "msg-1" },
        { id: "run-2", ordinal: 2, status: "interrupted", userMessageId: "msg-coord-1" },
        { id: "run-3", ordinal: 3, status: "completed", userMessageId: "msg-coord-2" },
      ],
      messages: [
        {
          id: MessageId.make("msg-1"),
          runId: "run-1",
          createdBy: "user",
          creationSource: "web",
          createdAt: "2027-01-01T10:00:00.000Z",
          text: "Implement increment 2143",
        },
        {
          id: MessageId.make("msg-coord-1"),
          runId: "run-2",
          createdBy: "agent",
          creationSource: "mcp",
          senderThreadId: ThreadId.make("project-coordinator:p1"),
          createdAt: "2027-01-01T10:05:00.000Z",
          text: "Coordinator task 1",
        },
        {
          id: MessageId.make("msg-coord-2"),
          runId: "run-3",
          createdBy: "agent",
          creationSource: "mcp",
          senderThreadId: ThreadId.make("project-coordinator:p1"),
          createdAt: "2027-01-01T10:10:00.000Z",
          text: "Coordinator reassignment",
        },
      ],
      allTurnItems: [
        {
          type: "run_interrupt_request",
          runId: "run-1",
          cause: "user_stop",
          completedAt: "2027-01-01T10:02:00.000Z",
          message: "Stopped by user",
        },
        {
          type: "run_interrupt_request",
          runId: "run-2",
          cause: "delegated_cancel",
          completedAt: "2027-01-01T10:06:00.000Z",
          message: "Cancelled by coordinator",
        },
      ],
      subagents: [],
      completedRunId: "run-3",
      completedRunTurnItems: [{ type: "command_execution" }],
      defersToParent: false,
      coordinatorThreadId: "project-coordinator:p1",
      increment: activeIncrement(),
      completedAssistantText: "Completed T-01.",
    });
    expect(personStopPreserved).toBeNull();

    // Round 4 Medium #2: deleting a queued message after pressing Stop leaves its run cancelled
    // and must NOT clear the person's Stop when another agent later wakes the thread.
    const deletedQueueStopPreserved = decideUnfinishedWorkContinuation({
      thread: baseThread,
      shell: baseShell,
      runs: [
        { id: "run-1", ordinal: 1, status: "interrupted", userMessageId: "msg-1" },
        { id: "run-2", ordinal: 2, status: "cancelled", userMessageId: "msg-queued-deleted" },
        { id: "run-3", ordinal: 3, status: "completed", userMessageId: "msg-agent-wake" },
      ],
      messages: [
        {
          id: MessageId.make("msg-1"),
          runId: "run-1",
          createdBy: "user",
          creationSource: "web",
          createdAt: "2027-01-01T10:00:00.000Z",
          text: "Implement increment 2143",
        },
        {
          id: MessageId.make("msg-queued-deleted"),
          runId: "run-2",
          createdBy: "user",
          creationSource: "web",
          createdAt: "2027-01-01T10:01:00.000Z",
          text: "Follow up on T-02",
        },
        {
          id: MessageId.make("msg-agent-wake"),
          runId: "run-3",
          createdBy: "agent",
          creationSource: "mcp",
          senderThreadId: ThreadId.make("sibling-worker"),
          createdAt: "2027-01-01T10:10:00.000Z",
          text: "FYI update",
        },
      ],
      allTurnItems: [
        {
          type: "run_interrupt_request",
          runId: "run-1",
          cause: "user_stop",
          completedAt: "2027-01-01T10:02:00.000Z",
          message: "Stopped by user",
        },
      ],
      subagents: [],
      completedRunId: "run-3",
      completedRunTurnItems: [{ type: "command_execution" }],
      defersToParent: false,
      coordinatorThreadId: "project-coordinator:p1",
      increment: activeIncrement(),
      completedAssistantText: "Completed T-01.",
    });
    expect(deletedQueueStopPreserved).toBeNull();

    // Round 5 Medium #1: if the person said Continue after Stop and the app restarted
    // mid-run (marking that run cancelled WITH a non-null startedAt), the old Stop stays cleared.
    const restartedContinueClearsStop = decideUnfinishedWorkContinuation({
      thread: baseThread,
      shell: baseShell,
      runs: [
        { id: "run-1", ordinal: 1, status: "interrupted", userMessageId: "msg-1" },
        {
          id: "run-2",
          ordinal: 2,
          status: "cancelled",
          userMessageId: "msg-continue",
          startedAt: "2027-01-01T10:05:00.000Z",
        },
        { id: "run-3", ordinal: 3, status: "completed", userMessageId: "limit-resume:run-2" },
      ],
      messages: [
        {
          id: MessageId.make("msg-1"),
          runId: "run-1",
          createdBy: "user",
          creationSource: "web",
          createdAt: "2027-01-01T10:00:00.000Z",
          text: "Implement increment 2143",
        },
        {
          id: MessageId.make("msg-continue"),
          runId: "run-2",
          createdBy: "user",
          creationSource: "web",
          createdAt: "2027-01-01T10:05:00.000Z",
          text: "Continue",
        },
        {
          id: MessageId.make("limit-resume:run-2"),
          runId: "run-3",
          createdBy: "user",
          creationSource: "server",
          createdAt: "2027-01-01T10:08:00.000Z",
          text: "Continue where you left off.",
        },
      ],
      allTurnItems: [
        {
          type: "run_interrupt_request",
          runId: "run-1",
          cause: "user_stop",
          completedAt: "2027-01-01T10:02:00.000Z",
          message: "Stopped by user",
        },
      ],
      subagents: [],
      completedRunId: "run-3",
      completedRunTurnItems: [{ type: "command_execution" }],
      defersToParent: false,
      coordinatorThreadId: "project-coordinator:p1",
      increment: activeIncrement(),
      completedAssistantText: "Completed T-01.",
    });
    expect(restartedContinueClearsStop?.kind).toBe("increment");

    // Coordinator stops and agent-forwarded person stops block continuation, while sibling agent FYIs do not.
    const coordStopDecision = decideUnfinishedWorkContinuation({
      thread: baseThread,
      shell: baseShell,
      runs: [{ id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-coord-stop" }],
      messages: [
        {
          id: MessageId.make("msg-coord-stop"),
          runId: "run-1",
          createdBy: "agent",
          creationSource: "mcp",
          senderThreadId: ThreadId.make("project-coordinator:p1"),
          text: "Stop work on this increment now. Another lane takes over T-03; do not edit anything else.",
        },
      ],
      subagents: [],
      completedRunId: "run-1",
      completedRunTurnItems: [],
      completedAssistantText: "Stopped. No further edits.",
      defersToParent: false,
      coordinatorThreadId: "project-coordinator:p1",
      increment: activeIncrement(),
    });
    expect(coordStopDecision).toBeNull();
    expect(
      isUserStopOrPauseRequest(
        {
          id: MessageId.make("msg-fwd-stop"),
          createdBy: "user",
          creationSource: "mcp",
          senderThreadId: ThreadId.make("other-thread"),
          text: "Stop work for now.",
        },
        [],
        "project-coordinator:p1",
      ),
    ).toBe(true);
    expect(
      isUserStopOrPauseRequest(
        {
          id: MessageId.make("msg-fyi-stop"),
          createdBy: "agent",
          creationSource: "mcp",
          senderThreadId: ThreadId.make("sibling-worker"),
          text: "Stop work for now.",
        },
        [],
        "project-coordinator:p1",
      ),
    ).toBe(false);

    // Newly watched PR with snapshot: null still counts as an active PR watch.
    expect(
      decideUnfinishedWorkContinuation({
        thread: {
          ...baseThread,
          pullRequests: [
            {
              host: "github.com",
              repository: "owner/repo",
              number: 99,
              url: "https://github.com/owner/repo/pull/99",
              source: "manual",
              linkedAt: "2027-01-01T00:00:00Z",
              snapshot: null,
              watch: {
                startedAt: "2027-01-01T00:00:00Z",
                headSha: null,
                failedChecks: [],
                passed: false,
                passedChecks: [],
                remarksThrough: "2027-01-01T00:00:00Z",
                remarkIds: [],
                conflicting: false,
                wakes: 0,
              },
              stack: null,
            },
          ],
        },
        shell: baseShell,
        runs: [{ id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" }],
        messages: [personMessage("msg-1", "Implement increment 2143")],
        subagents: [],
        completedRunId: "run-1",
        completedRunTurnItems: [],
        completedAssistantText: "Opened PR #99 and watching CI.",
        defersToParent: false,
        increment: activeIncrement(),
      }),
    ).toBeNull();

    // External wait/ownership stated in the final reply blocks increment continuation too, and user-only dependencies are not admissions.
    expect(
      decideUnfinishedWorkContinuation({
        thread: baseThread,
        shell: baseShell,
        runs: [{ id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" }],
        messages: [personMessage("msg-1", "Work on increment 2143")],
        subagents: [],
        completedRunId: "run-1",
        completedRunTurnItems: [],
        completedAssistantText:
          "T-03 is handled by another thread; Persi will wake me when it lands.",
        defersToParent: false,
        increment: activeIncrement(),
      }),
    ).toBeNull();
    expect(
      detectUnfinishedWorkAdmission("The feature isn't complete yet because it needs your API key.")
        .matched,
    ).toBe(false);
  });

  it("enforces common scope limits, keeps Stop/limits across clarifications, stops on agent questions, and ignores non-agent-owned admissions (review round 3)", () => {
    const scopeLimitedMessages = [
      "Just do T-02",
      "Only T-02 for now",
      "Do T-02 and nothing else",
      "Only do task 2",
      "Do T-02. Please don't do anything else",
      "Just investigate the crash, no code changes",
    ];
    for (const prompt of scopeLimitedMessages) {
      expect(
        decideUnfinishedWorkContinuation({
          thread: baseThread,
          shell: baseShell,
          runs: [{ id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" }],
          messages: [personMessage("msg-1", prompt)],
          subagents: [],
          completedRunId: "run-1",
          completedRunTurnItems: [],
          completedAssistantText: "T-02 is done and its tests pass.",
          defersToParent: false,
          increment: activeIncrement(),
        }),
        `expected scope limit to suppress continuation: ${prompt}`,
      ).toBeNull();
    }

    // Scoped technical constraint and investigate-and-fix still allow continuation.
    for (const prompt of [
      "Fix the auth bug with no changes to the public API",
      "Just investigate the crash and fix it",
    ]) {
      expect(
        decideUnfinishedWorkContinuation({
          thread: baseThread,
          shell: baseShell,
          runs: [{ id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" }],
          messages: [personMessage("msg-1", prompt)],
          subagents: [],
          completedRunId: "run-1",
          completedRunTurnItems: [],
          completedAssistantText: "T-02 is done and its tests pass.",
          defersToParent: false,
          increment: activeIncrement(),
        })?.kind,
        `expected continuation allowed for: ${prompt}`,
      ).toBe("increment");
    }

    // Clarifications and acknowledgments do not cancel an earlier Stop or scope limit.
    const persistentLimitSequences: ReadonlyArray<readonly [string, string]> = [
      ["Do T-02 only", "Use pnpm, not yarn"],
      ["Stop after T-02", "thanks"],
      ["Do T-02 only", "Fix the typo in T-02"],
    ];
    for (const [first, second] of persistentLimitSequences) {
      expect(
        decideUnfinishedWorkContinuation({
          thread: baseThread,
          shell: baseShell,
          runs: [
            { id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" },
            { id: "run-2", ordinal: 2, status: "completed", userMessageId: "msg-2" },
          ],
          messages: [
            personMessage("msg-1", first, { createdAt: "2027-01-01T10:00:00.000Z" }),
            personMessage("msg-2", second, { createdAt: "2027-01-01T10:05:00.000Z" }),
          ],
          subagents: [],
          completedRunId: "run-2",
          completedRunTurnItems: [],
          completedAssistantText: "T-02 is done and its tests pass.",
          defersToParent: false,
          increment: activeIncrement(),
        }),
        `expected earlier limit to stay active: "${first}" -> "${second}"`,
      ).toBeNull();
    }

    // A coordinator "Continue" cannot lift a person's own Stop/scope limit.
    expect(
      decideUnfinishedWorkContinuation({
        thread: baseThread,
        shell: baseShell,
        runs: [
          { id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" },
          { id: "run-2", ordinal: 2, status: "completed", userMessageId: "msg-2" },
        ],
        messages: [
          personMessage("msg-1", "Stop after T-02", { createdAt: "2027-01-01T10:00:00.000Z" }),
          {
            id: MessageId.make("msg-2"),
            createdBy: "agent",
            creationSource: "server",
            senderThreadId: ThreadId.make("project-coordinator:proj-1"),
            createdAt: "2027-01-01T10:05:00.000Z",
            text: "Continue with the remaining tasks",
          },
        ],
        subagents: [],
        completedRunId: "run-2",
        completedRunTurnItems: [],
        completedAssistantText: "T-02 is done.",
        defersToParent: false,
        coordinatorThreadId: "project-coordinator:proj-1",
        increment: activeIncrement(),
      }),
    ).toBeNull();

    // An explicit resume/widen directive from the person lifts the earlier limit.
    for (const resumePrompt of ["Now do T-03", "Go ahead and finish the rest", "Continue"]) {
      expect(
        decideUnfinishedWorkContinuation({
          thread: baseThread,
          shell: baseShell,
          runs: [
            { id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" },
            { id: "run-2", ordinal: 2, status: "completed", userMessageId: "msg-2" },
          ],
          messages: [
            personMessage("msg-1", "Do T-02 only", { createdAt: "2027-01-01T10:00:00.000Z" }),
            personMessage("msg-2", resumePrompt, { createdAt: "2027-01-01T10:05:00.000Z" }),
          ],
          subagents: [],
          completedRunId: "run-2",
          completedRunTurnItems: [],
          completedAssistantText: "Working through the increment.",
          defersToParent: false,
          increment: activeIncrement({
            tasks: [
              { id: "T-01", title: "Done task", status: "done" },
              { id: "T-02", title: "Remaining task", status: "planned" },
              { id: "T-03", title: "Third task", status: "planned" },
            ] as never,
          }),
        })?.kind,
        `expected resume directive to lift limit: ${resumePrompt}`,
      ).toBe("increment");
    }

    // Increment path does not override a direct question the agent just asked the person.
    expect(
      decideUnfinishedWorkContinuation({
        thread: baseThread,
        shell: baseShell,
        runs: [{ id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" }],
        messages: [personMessage("msg-1", "Work on increment 2143")],
        subagents: [],
        completedRunId: "run-1",
        completedRunTurnItems: [],
        completedAssistantText: "T-02 is done. Which database should T-03 use, Postgres or SQLite?",
        defersToParent: false,
        increment: activeIncrement(),
      }),
    ).toBeNull();

    // Admission detector ignores work owned by the person, a third party, or marked out of scope.
    const nonAgentOwnedReplies = [
      "PR #12 is not ready yet: you need to approve it.",
      "The feature is complete. Your billing setup is not complete yet, so add a card.",
      "The fix is done; Elena's design is not finished yet.",
      "Done. The old export page is still unfinished upstream, out of scope.",
    ];
    for (const reply of nonAgentOwnedReplies) {
      expect(
        detectUnfinishedWorkAdmission(reply).matched,
        `expected non-agent-owned reply to not match admission: ${reply}`,
      ).toBe(false);
    }
  });

  it("upholds Stops across negated/deferred follow-ups and Stop buttons, allows new work and non-stop briefs, and ignores blocked or requested-stop replies (review round 4)", () => {
    // Negated, deferred, or conditional follow-ups after "Stop." keep Stop active.
    for (const followup of [
      "Don't resume yet",
      "I'll tell you when to continue",
      "Do not resume until I say so",
      "Don't go ahead yet",
      "You can continue tomorrow",
      "I don't want you to continue",
      "No need to continue",
    ]) {
      expect(
        decideUnfinishedWorkContinuation({
          thread: baseThread,
          shell: baseShell,
          runs: [
            { id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" },
            { id: "run-2", ordinal: 2, status: "completed", userMessageId: "msg-2" },
          ],
          messages: [
            personMessage("msg-1", "Stop.", { createdAt: "2027-01-01T10:00:00.000Z" }),
            personMessage("msg-2", followup, { createdAt: "2027-01-01T10:05:00.000Z" }),
          ],
          subagents: [],
          completedRunId: "run-2",
          completedRunTurnItems: [],
          completedAssistantText: "Understood. I have stopped.",
          defersToParent: false,
          increment: activeIncrement(),
        }),
        `expected Stop upheld after: ${followup}`,
      ).toBeNull();
    }

    // Standalone "You can stop now" and "No need to continue" are recognized as Stops.
    for (const stopPhrase of [
      "You can stop now",
      "No need to continue",
      "I don't want you to continue",
    ]) {
      expect(isUserStopOrPauseRequest(personMessage("msg-stop-r4", stopPhrase)), stopPhrase).toBe(
        true,
      );
    }

    // Stop button stays active after acknowledgments or negated follow-ups, but clears on a new work directive.
    const stopButtonItem = {
      type: "run_interrupt_request" as const,
      runId: "run-1",
      cause: "user_stop",
      completedAt: "2027-01-01T10:02:00.000Z",
      message: "Stopped by user",
    };
    for (const followup of ["Thanks", "Don't resume yet", "I don't want you to continue"]) {
      expect(
        decideUnfinishedWorkContinuation({
          thread: baseThread,
          shell: baseShell,
          runs: [
            { id: "run-1", ordinal: 1, status: "interrupted", userMessageId: "msg-1" },
            { id: "run-2", ordinal: 2, status: "completed", userMessageId: "msg-2" },
          ],
          messages: [
            {
              ...personMessage("msg-1", "Implement increment 2143", {
                createdAt: "2027-01-01T10:00:00.000Z",
              }),
              runId: "run-1",
            },
            {
              ...personMessage("msg-2", followup, { createdAt: "2027-01-01T10:05:00.000Z" }),
              runId: "run-2",
            },
          ],
          allTurnItems: [stopButtonItem],
          subagents: [],
          completedRunId: "run-2",
          completedRunTurnItems: [],
          completedAssistantText: "Understood.",
          defersToParent: false,
          increment: activeIncrement(),
        }),
        `expected Stop button upheld after: ${followup}`,
      ).toBeNull();
    }

    // Unrelated new work instructions after an earlier Stop or read-only scope limit allow their
    // own turn (catching unfinished-work admissions on the new work) without restarting the old stopped increment.
    for (const [first, second] of [
      ["Only review T-01", "Implement the login page"],
      ["Stop.", "Fix the login bug in the header"],
    ] as const) {
      expect(
        decideUnfinishedWorkContinuation({
          thread: baseThread,
          shell: baseShell,
          runs: [
            { id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" },
            { id: "run-2", ordinal: 2, status: "completed", userMessageId: "msg-2" },
          ],
          messages: [
            personMessage("msg-1", first, { createdAt: "2027-01-01T10:00:00.000Z" }),
            personMessage("msg-2", second, { createdAt: "2027-01-01T10:05:00.000Z" }),
          ],
          subagents: [],
          completedRunId: "run-2",
          completedRunTurnItems: [{ type: "file_change" }],
          completedAssistantText: "Done with the new request.",
          defersToParent: false,
          increment: activeIncrement(),
        }),
        `expected unrelated new work not to restart old stopped increment: "${first}" -> "${second}"`,
      ).toBeNull();
      expect(
        decideUnfinishedWorkContinuation({
          thread: baseThread,
          shell: baseShell,
          runs: [
            { id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" },
            { id: "run-2", ordinal: 2, status: "completed", userMessageId: "msg-2" },
          ],
          messages: [
            personMessage("msg-1", first, { createdAt: "2027-01-01T10:00:00.000Z" }),
            personMessage("msg-2", second, { createdAt: "2027-01-01T10:05:00.000Z" }),
          ],
          subagents: [],
          completedRunId: "run-2",
          completedRunTurnItems: [{ type: "file_change" }],
          completedAssistantText: "Started the new work, but it is not finished yet.",
          defersToParent: false,
          increment: activeIncrement(),
        })?.kind,
        `expected premature stop on new work to continue via admission: "${first}" -> "${second}"`,
      ).toBe("admission");
    }

    // Ordinary briefs with publication limits or UI noun lists are not Stops.
    for (const brief of [
      "Implement the whole increment. No PR.",
      "Add start, stop, and pause buttons to the player",
      "Fix the bug; cancel, retry and close must work",
    ]) {
      expect(
        decideUnfinishedWorkContinuation({
          thread: baseThread,
          shell: baseShell,
          runs: [{ id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" }],
          messages: [personMessage("msg-1", brief)],
          subagents: [],
          completedRunId: "run-1",
          completedRunTurnItems: [{ type: "file_change" }],
          completedAssistantText: "Finished T-01.",
          defersToParent: false,
          increment: activeIncrement(),
        })?.kind,
        `expected ordinary brief to allow continuation: ${brief}`,
      ).toBe("increment");
    }

    // Blocked causes (credits, HTTP 403) and requested-stop acknowledgments are not unblocked admissions.
    for (const reply of [
      "The PR remains unfinished because Codex credits ran out.",
      "This feature is not complete yet because the API returns 403.",
      "I stopped, as you asked. T-03 remains unfinished.",
    ]) {
      expect(
        detectUnfinishedWorkAdmission(reply).matched,
        `expected blocked or requested-stop reply not to match: ${reply}`,
      ).toBe(false);
    }
  });

  it("honors mid-message stops, handoffs, and deferrals, ignores review/status answers, and detects plural admissions (review round 5)", () => {
    // Explicit stops, handoffs, and review-before-continuing deferrals suppress continuation.
    for (const stopOrHandoff of [
      "Implement T-01, then stop and show me.",
      "Thanks, I'll take it from here.",
      "No more work on this.",
      "Let me review before you continue.",
      "Let me check this first.",
      "We're done here.",
    ]) {
      expect(
        decideUnfinishedWorkContinuation({
          thread: baseThread,
          shell: baseShell,
          runs: [{ id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" }],
          messages: [personMessage("msg-1", stopOrHandoff)],
          subagents: [],
          completedRunId: "run-1",
          completedRunTurnItems: [{ type: "file_change" }],
          completedAssistantText: "Finished T-01 and prepared a summary.",
          defersToParent: false,
          increment: activeIncrement(),
        }),
        `expected stop/handoff to suppress continuation: ${stopOrHandoff}`,
      ).toBeNull();
    }

    // Review requests and status questions never turn review findings into self-edit continuations.
    for (const [prompt, reply] of [
      [
        "Review PR #12 and tell me what you think.",
        "I reviewed the PR. The migration is not complete yet, and the tests miss the error path.",
      ],
      ["Is PR #12 ready?", "The PR is not ready yet: the migration lacks a rollback."],
      [
        "Review PR #12 and summarize findings.",
        "Two chapters of the migration guide are unfinished and the tests aren't ready yet.",
      ],
      ["Review the fix in PR #12.", "The migration is not complete yet."],
      ["Check if the migration is complete.", "No, the migration is not complete yet."],
      ["Give me a status update on PR #12.", "PR #12 is not ready yet."],
    ] as const) {
      expect(
        decideUnfinishedWorkContinuation({
          thread: baseThread,
          shell: baseShell,
          runs: [{ id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" }],
          messages: [personMessage("msg-1", prompt)],
          subagents: [],
          completedRunId: "run-1",
          completedRunTurnItems: [],
          completedAssistantText: reply,
          defersToParent: false,
        }),
        `expected review/status answer not to trigger continuation: "${prompt}" -> "${reply}"`,
      ).toBeNull();
    }

    // Plain plural admissions on assigned editing work are detected.
    for (const reply of [
      "Chapters 1-3 are edited. Chapters 4-6 are not done yet.",
      "Chapters 1-3 are edited. Two chapters are unfinished.",
      "Chapters 1-3 are edited. Chapters 4-6 aren't ready yet.",
    ]) {
      expect(
        decideUnfinishedWorkContinuation({
          thread: baseThread,
          shell: baseShell,
          runs: [{ id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" }],
          messages: [personMessage("msg-1", "Edit all chapters.")],
          subagents: [],
          completedRunId: "run-1",
          completedRunTurnItems: [{ type: "file_change" }],
          completedAssistantText: reply,
          defersToParent: false,
        })?.kind,
        `expected plural admission to trigger continuation: ${reply}`,
      ).toBe("admission");
    }

    // Negated plural forms do not false-trigger.
    for (const reply of [
      "None of the chapters are unfinished.",
      "No chapters are unfinished.",
      "The chapters are no longer unfinished.",
    ]) {
      expect(detectUnfinishedWorkAdmission(reply).matched, reply).toBe(false);
    }
  });

  it("keeps Stop active across one-off post-Stop requests, avoids false Stops on UI/product instructions, runs in linear time, and catches phrasing variants (review round 6)", () => {
    // One-off requests after a typed Stop or Stop button never restart the stopped increment.
    const stopButtonItem = {
      type: "run_interrupt_request" as const,
      runId: "run-1",
      cause: "user_stop",
      completedAt: "2027-01-01T10:02:00.000Z",
      message: "Stopped by user",
    };
    for (const oneOff of [
      "Please write down where you got to.",
      "Write a summary of where you are.",
      "Run git status",
      "Update me on where you are.",
    ]) {
      expect(
        decideUnfinishedWorkContinuation({
          thread: baseThread,
          shell: baseShell,
          runs: [
            { id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" },
            { id: "run-2", ordinal: 2, status: "completed", userMessageId: "msg-2" },
          ],
          messages: [
            personMessage("msg-1", "Stop.", { createdAt: "2027-01-01T10:00:00.000Z" }),
            personMessage("msg-2", oneOff, { createdAt: "2027-01-01T10:05:00.000Z" }),
          ],
          subagents: [],
          completedRunId: "run-2",
          completedRunTurnItems: [],
          completedAssistantText: "Here is where things stand.",
          defersToParent: false,
          increment: activeIncrement(),
        }),
        `expected typed Stop to stay active after: ${oneOff}`,
      ).toBeNull();

      expect(
        decideUnfinishedWorkContinuation({
          thread: baseThread,
          shell: baseShell,
          runs: [
            { id: "run-1", ordinal: 1, status: "interrupted", userMessageId: "msg-1" },
            { id: "run-2", ordinal: 2, status: "completed", userMessageId: "msg-2" },
          ],
          messages: [
            {
              ...personMessage("msg-1", "Implement increment 2143", {
                createdAt: "2027-01-01T10:00:00.000Z",
              }),
              runId: "run-1",
            },
            {
              ...personMessage("msg-2", oneOff, { createdAt: "2027-01-01T10:05:00.000Z" }),
              runId: "run-2",
            },
          ],
          allTurnItems: [stopButtonItem],
          subagents: [],
          completedRunId: "run-2",
          completedRunTurnItems: [],
          completedAssistantText: "Here is where things stand.",
          defersToParent: false,
          increment: activeIncrement(),
        }),
        `expected Stop button to stay active after: ${oneOff}`,
      ).toBeNull();
    }

    // Ordinary product/UI instructions and "I will merge it when green" are not Stops.
    for (const instruction of [
      "Build the importer. I will merge it when green.",
      "Cancel button is broken, fix it",
      "Stop showing the banner on the login page",
    ]) {
      expect(
        isUserStopOrPauseRequest(personMessage("msg-inst", instruction)),
        `expected non-stop instruction: ${instruction}`,
      ).toBe(false);
      expect(
        decideUnfinishedWorkContinuation({
          thread: baseThread,
          shell: baseShell,
          runs: [{ id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" }],
          messages: [personMessage("msg-1", instruction)],
          subagents: [],
          completedRunId: "run-1",
          completedRunTurnItems: [{ type: "file_change" }],
          completedAssistantText: "Finished T-01.",
          defersToParent: false,
          increment: activeIncrement(),
        })?.kind,
        `expected continuation for instruction: ${instruction}`,
      ).toBe("increment");
    }

    // Repeated filler tokens do not trigger backtracking or false positives.
    expect(isUserStopOrPauseRequest(personMessage("msg-redos", `${"no ".repeat(40)}x`))).toBe(
      false,
    );

    // Additional admission phrasings (and negated guard).
    for (const admission of [
      "I have not finished the migration yet.",
      "T-03 is not yet complete.",
      "Work remains on T-04.",
    ]) {
      expect(detectUnfinishedWorkAdmission(admission).matched, admission).toBe(true);
    }
    expect(detectUnfinishedWorkAdmission("No work remains on T-04.").matched).toBe(false);
  });

  it("keeps Stop across read-only task-list/self-resume replies, preserves before-you-start briefs, and treats did/is/has build questions as side questions (review round 7)", () => {
    const stopButtonItem = {
      type: "run_interrupt_request" as const,
      runId: "run-1",
      cause: "user_stop",
      completedAt: "2027-01-01T10:02:00.000Z",
      message: "Stopped by user",
    };
    for (const postStop of [
      "List all tasks and their status.",
      "Show me the remaining tasks.",
      "Thanks, all tasks look good so far.",
      "I will resume this myself on my laptop.",
    ]) {
      expect(
        decideUnfinishedWorkContinuation({
          thread: baseThread,
          shell: baseShell,
          runs: [
            { id: "run-1", ordinal: 1, status: "interrupted", userMessageId: "msg-1" },
            { id: "run-2", ordinal: 2, status: "completed", userMessageId: "msg-2" },
          ],
          messages: [
            {
              ...personMessage("msg-1", "Implement increment 2143", {
                createdAt: "2027-01-01T10:00:00.000Z",
              }),
              runId: "run-1",
            },
            {
              ...personMessage("msg-2", postStop, { createdAt: "2027-01-01T10:05:00.000Z" }),
              runId: "run-2",
            },
          ],
          allTurnItems: [stopButtonItem],
          subagents: [],
          completedRunId: "run-2",
          completedRunTurnItems: [],
          completedAssistantText: "T-01 is done; T-02 is planned.",
          defersToParent: false,
          increment: activeIncrement(),
        }),
        `expected Stop button to stay active after: ${postStop}`,
      ).toBeNull();
    }

    // Ordinary "before you start / make changes" briefs and "Nothing else needs to change" are not Stops.
    for (const brief of [
      "Implement increment 2143. Read AGENTS.md before you start.",
      "Run the focused tests before you make changes to the store.",
      "Implement T-01 and T-02. Nothing else needs to change.",
    ]) {
      expect(isUserStopOrPauseRequest(personMessage("msg-brief", brief)), brief).toBe(false);
      expect(
        decideUnfinishedWorkContinuation({
          thread: baseThread,
          shell: baseShell,
          runs: [{ id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" }],
          messages: [personMessage("msg-1", brief)],
          subagents: [],
          completedRunId: "run-1",
          completedRunTurnItems: [{ type: "file_change" }],
          completedAssistantText: "Finished T-01.",
          defersToParent: false,
          increment: activeIncrement(),
        })?.kind,
        `expected continuation for brief: ${brief}`,
      ).toBe("increment");
    }

    // Status questions containing noun forms like "build", "fix", or "merge" stay side questions.
    for (const question of [
      "Did the build pass?",
      "Is the fix merged?",
      "Has the merge completed?",
      "Why did the build fail?",
    ]) {
      expect(
        decideUnfinishedWorkContinuation({
          thread: baseThread,
          shell: baseShell,
          runs: [{ id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" }],
          messages: [personMessage("msg-1", question)],
          subagents: [],
          completedRunId: "run-1",
          completedRunTurnItems: [],
          completedAssistantText: "Yes, the build passed.",
          defersToParent: false,
          increment: activeIncrement(),
        }),
        `expected side question not to start increment work: ${question}`,
      ).toBeNull();
    }
  });

  it("honors typed gerund/Cyrillic stops and requested-stop replies, preserves publication-only holds in user prompts, and lifts Stop on new work directives (review round 8)", () => {
    // Typed stops including gerunds, "I said/want you to stop", and Cyrillic stops suppress continuation.
    for (const stopPhrase of [
      "Stop coding.",
      "Stop using credits.",
      "Stop posting.",
      "Stop rendering",
      "I said stop",
      "Stop committing",
      "Stop sending emails",
      "Stop deleting my files",
      "I want you to stop",
      "Стоп",
    ]) {
      expect(isUserStopOrPauseRequest(personMessage("msg-r8-stop", stopPhrase)), stopPhrase).toBe(
        true,
      );
      expect(
        decideUnfinishedWorkContinuation({
          thread: baseThread,
          shell: baseShell,
          runs: [{ id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" }],
          messages: [personMessage("msg-1", stopPhrase)],
          subagents: [],
          completedRunId: "run-1",
          completedRunTurnItems: [],
          completedAssistantText: "Stopped as you asked. T-02 is left.",
          defersToParent: false,
          increment: activeIncrement(),
        }),
        `expected Stop to suppress continuation: ${stopPhrase}`,
      ).toBeNull();
    }

    // Even if a prior message didn't match a Stop phrase, an explicit requested-stop acknowledgment suppresses increment continuation too.
    expect(
      decideUnfinishedWorkContinuation({
        thread: baseThread,
        shell: baseShell,
        runs: [{ id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" }],
        messages: [personMessage("msg-1", "Okay")],
        subagents: [],
        completedRunId: "run-1",
        completedRunTurnItems: [],
        completedAssistantText: "Stopped as you asked. T-02 is left.",
        defersToParent: false,
        increment: activeIncrement(),
      }),
    ).toBeNull();

    // Publication-only holds inside the user prompt do not disable continuation and carry preservesPublicationHold.
    const pubHoldAdmission = decideUnfinishedWorkContinuation({
      thread: baseThread,
      shell: baseShell,
      runs: [{ id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" }],
      messages: [
        personMessage("msg-1", "Finish all six chapters. Hold off on publishing until I approve."),
      ],
      subagents: [],
      completedRunId: "run-1",
      completedRunTurnItems: [{ type: "file_change" }],
      completedAssistantText:
        "The full six-chapter revision remains unfinished, and publication is on hold.",
      defersToParent: false,
    });
    expect(pubHoldAdmission?.kind).toBe("admission");
    expect(pubHoldAdmission?.preservesPublicationHold).toBe(true);

    const pubHoldIncrement = decideUnfinishedWorkContinuation({
      thread: baseThread,
      shell: baseShell,
      runs: [{ id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" }],
      messages: [personMessage("msg-1", "Implement everything. Ask me before publishing.")],
      subagents: [],
      completedRunId: "run-1",
      completedRunTurnItems: [{ type: "file_change" }],
      completedAssistantText: "Finished T-01.",
      defersToParent: false,
      increment: activeIncrement(),
    });
    expect(pubHoldIncrement?.kind).toBe("increment");
    expect(pubHoldIncrement?.preservesPublicationHold).toBe(true);

    // Ordinary new work directives lift an earlier Stop button or typed Stop, while "fix for that already exists, thanks" does not.
    const stopButtonItem = {
      type: "run_interrupt_request" as const,
      runId: "run-1",
      cause: "user_stop",
      completedAt: "2027-01-01T10:02:00.000Z",
      message: "Stopped by user",
    };
    for (const newWork of [
      "Add dark mode to settings",
      "Create a page",
      "Update the README",
      "Write the tests",
    ]) {
      expect(
        decideUnfinishedWorkContinuation({
          thread: baseThread,
          shell: baseShell,
          runs: [
            { id: "run-1", ordinal: 1, status: "interrupted", userMessageId: "msg-1" },
            { id: "run-2", ordinal: 2, status: "completed", userMessageId: "msg-2" },
          ],
          messages: [
            {
              ...personMessage("msg-1", "Implement increment 2143", {
                createdAt: "2027-01-01T10:00:00.000Z",
              }),
              runId: "run-1",
            },
            {
              ...personMessage("msg-2", newWork, { createdAt: "2027-01-01T10:05:00.000Z" }),
              runId: "run-2",
            },
          ],
          allTurnItems: [stopButtonItem],
          subagents: [],
          completedRunId: "run-2",
          completedRunTurnItems: [{ type: "file_change" }],
          completedAssistantText: "Finished the new request.",
          defersToParent: false,
          increment: activeIncrement(),
        }),
        `expected unrelated new work not to restart old stopped increment: ${newWork}`,
      ).toBeNull();
      expect(
        decideUnfinishedWorkContinuation({
          thread: baseThread,
          shell: baseShell,
          runs: [
            { id: "run-1", ordinal: 1, status: "interrupted", userMessageId: "msg-1" },
            { id: "run-2", ordinal: 2, status: "completed", userMessageId: "msg-2" },
          ],
          messages: [
            {
              ...personMessage("msg-1", "Implement increment 2143", {
                createdAt: "2027-01-01T10:00:00.000Z",
              }),
              runId: "run-1",
            },
            {
              ...personMessage("msg-2", newWork, { createdAt: "2027-01-01T10:05:00.000Z" }),
              runId: "run-2",
            },
          ],
          allTurnItems: [stopButtonItem],
          subagents: [],
          completedRunId: "run-2",
          completedRunTurnItems: [{ type: "file_change" }],
          completedAssistantText: "Started the work, but it is not finished yet.",
          defersToParent: false,
          increment: activeIncrement(),
        })?.kind,
        `expected new work directive after Stop button to catch premature stops via admission: ${newWork}`,
      ).toBe("admission");
    }

    // Round 9: publication hold + stop in the same sentence still stops.
    for (const holdAndStop of [
      "Finish T-01. Don't merge and stop here.",
      "Implement T-01. Don't merge it, wait for my review.",
      "Implement T-01. Don't deploy, and don't start T-02.",
    ]) {
      expect(
        decideUnfinishedWorkContinuation({
          thread: baseThread,
          shell: baseShell,
          runs: [{ id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" }],
          messages: [personMessage("msg-1", holdAndStop)],
          subagents: [],
          completedRunId: "run-1",
          completedRunTurnItems: [{ type: "file_change" }],
          completedAssistantText: "Finished T-01.",
          defersToParent: false,
          increment: activeIncrement(),
        }),
        `expected stop after publication hold to stay active: ${holdAndStop}`,
      ).toBeNull();
    }

    // Round 9: plan edits stay inside a plan-only limit; unrelated fix after Stop does not restart increment.
    expect(
      decideUnfinishedWorkContinuation({
        thread: baseThread,
        shell: baseShell,
        runs: [
          { id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" },
          { id: "run-2", ordinal: 2, status: "completed", userMessageId: "msg-2" },
        ],
        messages: [
          personMessage("msg-1", "Plan only, no code changes.", {
            createdAt: "2027-01-01T10:00:00.000Z",
          }),
          personMessage("msg-2", "Update the plan with the risks.", {
            createdAt: "2027-01-01T10:05:00.000Z",
          }),
        ],
        subagents: [],
        completedRunId: "run-2",
        completedRunTurnItems: [],
        completedAssistantText: "Updated the plan with the risks.",
        defersToParent: false,
        increment: activeIncrement(),
      }),
    ).toBeNull();

    // Round 9: closing question or user-approval need stops both increment and admission paths.
    for (const reply of [
      "T-01 is done. Which database should T-02 use? I recommend Postgres.",
      "T-01 is done. I need your approval before I change the schema in T-02.",
      "The migration is unfinished. I need your approval on the schema.",
    ]) {
      expect(
        decideUnfinishedWorkContinuation({
          thread: baseThread,
          shell: baseShell,
          runs: [{ id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" }],
          messages: [personMessage("msg-1", "Work on increment 2143")],
          subagents: [],
          completedRunId: "run-1",
          completedRunTurnItems: [{ type: "file_change" }],
          completedAssistantText: reply,
          defersToParent: false,
          increment: activeIncrement(),
        }),
        `expected question/approval reply not to continue: ${reply}`,
      ).toBeNull();
    }

    const decideBrief = (
      msgs: ReadonlyArray<string>,
      reply = "T-01 done.",
      inc: ThreadIncrementProgress | null = activeIncrement(),
      turnItems: ReadonlyArray<{ readonly type: "file_change" }> = [{ type: "file_change" }],
    ) =>
      decideUnfinishedWorkContinuation({
        thread: baseThread,
        shell: baseShell,
        runs: msgs.map((_, i) => ({
          id: `run-${i + 1}`,
          ordinal: i + 1,
          status: "completed" as const,
          userMessageId: `msg-${i + 1}`,
        })),
        messages: msgs.map((text, i) =>
          personMessage(`msg-${i + 1}`, text, { createdAt: `2027-01-01T10:0${i}:00.000Z` }),
        ),
        subagents: [],
        completedRunId: `run-${msgs.length}`,
        completedRunTurnItems: turnItems,
        completedAssistantText: reply,
        defersToParent: false,
        increment: inc ?? undefined,
      });

    // Round 9: Russian negated, mid-message, and "только" stops suppress continuation.
    for (const ruStop of [
      "Не продолжай",
      "Сделай T-01 и остановись",
      "Сделай T-01 и больше ничего",
      "Не продолжай дальше, только T-01.",
    ]) {
      expect(isUserStopOrPauseRequest(personMessage("msg-ru", ruStop)), ruStop).toBe(true);
      expect(decideBrief([ruStop], "T-01 выполнен."), ruStop).toBeNull();
    }
    expect(
      decideBrief(
        ["Stop.", "fix for that already exists, thanks"],
        "Noted.",
        activeIncrement(),
        [],
      ),
    ).toBeNull();

    // Round 33: review/pacing gates and handoffs stop; product/past/stop-and-fix briefs continue; UI by-design reports do not trigger admission.
    for (const stopped of [
      ["Implement increment 2143. Get T-01 reviewed by me before T-02."],
      ["Implement increment 2143 but show me T-01 first"],
      [
        "Implement increment 2143",
        "Fix the README typo. I will run the remaining tasks in another thread.",
      ],
      ["Implement increment 2143, one task at a time, checking in with me"],
      ["Implement increment 2143", "Fix the typo in README, then we are finished"],
    ]) {
      expect(decideBrief(stopped), stopped.join(" -> ")).toBeNull();
    }
    for (const allowed of [
      "Implement increment 2143: the app must suspend idle threads and resume them.",
      "Implement increment 2143. The previous worker stopped the sync job by mistake; see notes.",
      "Goal: implement increment 2143. If a check fails, stop and fix it, then go on.",
    ]) {
      expect(decideBrief([allowed])?.kind, allowed).toBe("increment");
    }
    expect(
      decideBrief(
        ["Build the worker: suspend idle threads and resume them"],
        "The migration remains unfinished.",
        null,
      )?.kind,
    ).toBe("admission");
    expect(
      decideBrief(
        ["Build the PR list view"],
        "Done and merged. Draft PRs are still incomplete in the list view by design.",
        null,
      ),
    ).toBeNull();
  });
});
