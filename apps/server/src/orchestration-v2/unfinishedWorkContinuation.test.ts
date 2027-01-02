import {
  MessageId,
  ThreadId,
  type ThreadIncrementProgress,
  type ThreadPullRequestLink,
} from "@specweave-studio/contracts";
import { describe, expect, it } from "vite-plus/test";

import { defersPullRequestWatchToParent } from "./pullRequestWatchPolicy.ts";
import {
  decideUnfinishedWorkContinuation,
  detectUnfinishedWorkAdmission,
  isEligibleIncrementOwnerSibling,
  isGenuinePersonMessage,
  isUserStopOrPauseRequest,
  resetsUnfinishedWorkCap,
  resolveSiblingIncrementOwnership,
  unfinishedWorkContinuationsSinceLastPersonTurn,
  unfinishedWorkMessageIdFor,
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

const personMessage = (id: string, text = "YES!") => ({
  id: MessageId.make(id),
  createdBy: "user" as const,
  creationSource: "web" as const,
  text,
});

const fyiMessage = (id: string, text = "Live Processes published.") => ({
  id: MessageId.make(id),
  createdBy: "agent" as const,
  creationSource: "mcp" as const,
  senderThreadId: ThreadId.make("thread:other-worker"),
  text,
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

describe("unfinishedWorkContinuation", () => {
  it("continues Video Factory run 172 (six-chapter unfinished with publication held) while preserving the publication hold", () => {
    const text =
      "These are private previews. The full six-chapter revision remains unfinished, and publication is on hold. All decisions resolved.";
    const decision = decideUnfinishedWorkContinuation({
      thread: baseThread,
      shell: baseShell,
      runs: [{ id: "run-172", ordinal: 172, status: "completed", userMessageId: "msg-yes" }],
      messages: [personMessage("msg-yes", "YES!")],
      subagents: [],
      completedRunId: "run-172",
      completedRunTurnItems: [{ type: "command_execution" }],
      completedAssistantText: text,
      defersToParent: false,
      coordinatorThreadId: "project-coordinator:p1",
    });

    expect(decision).not.toBeNull();
    expect(decision?.kind).toBe("admission");
    expect(decision?.preservesPublicationHold).toBe(true);
    expect(decision?.prompt).toContain("keep publication and external posting on hold");
  });

  it("continues Video Factory run 174 when the worker admits stopping prematurely after a status question", () => {
    const text =
      "No, the full revised video isn't ready yet. I'm not blocked. I stopped prematurely after producing the two new walkthroughs. No further permission is needed to continue editing.";
    const decision = decideUnfinishedWorkContinuation({
      thread: baseThread,
      shell: baseShell,
      runs: [{ id: "run-174", ordinal: 174, status: "completed", userMessageId: "msg-why" }],
      messages: [personMessage("msg-why", "Why did you stop? Is the video ready?")],
      subagents: [],
      completedRunId: "run-174",
      completedRunTurnItems: [],
      completedAssistantText: text,
      defersToParent: false,
    });

    expect(decision?.kind).toBe("admission");
    expect(decision?.prompt).toContain("Continue executing and completing the remaining work");
  });

  it("does not false-trigger on finished deliverables waiting only on publication, negated statements, or code blocks", () => {
    for (const text of [
      "The full six-chapter video is ready. Publication is on hold pending your go-ahead.",
      "Noted. The Live Processes campaign is complete. The separate six-chapter Persi film remains unpublished.",
      "All checks pass. Nothing remains unfinished.",
      "Finished.\n\n```ts\nconst msg = 'The build remains unfinished';\n```",
      "Done.\n\n**Recommended follow-ups:**\n- Clean up temp files (remains unfinished only as optional cleanup).",
      "Waiting for CI on #1440.",
    ]) {
      expect(detectUnfinishedWorkAdmission(text).matched).toBe(false);
    }
  });

  it("continues manually bound active SpecWeave increments with remaining tasks and excludes name-only, review-only, sibling-owned, blocked, and PR-watched work", () => {
    const baseInput = {
      thread: baseThread,
      shell: baseShell,
      runs: [{ id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" }],
      messages: [personMessage("msg-1", "Build increment 2143")],
      subagents: [],
      completedRunId: "run-1",
      completedRunTurnItems: [{ type: "file_change" as const }],
      completedAssistantText: "Finished T-01.",
      defersToParent: false,
      increment: activeIncrement(),
    };

    const continued = decideUnfinishedWorkContinuation(baseInput);
    expect(continued?.kind).toBe("increment");
    if (continued?.kind === "increment") {
      expect(continued.remainingTaskIds).toEqual(["T-02"]);
    }

    // Name-only binding excluded
    expect(
      decideUnfinishedWorkContinuation({
        ...baseInput,
        increment: activeIncrement({ binding: "name" as never }),
      }),
    ).toBeNull();

    // Sibling-owned increment excluded
    expect(
      decideUnfinishedWorkContinuation({
        ...baseInput,
        siblingOwnsIncrement: true,
      }),
    ).toBeNull();

    // Review-only thread excluded
    expect(
      decideUnfinishedWorkContinuation({
        ...baseInput,
        thread: { ...baseThread, routing: { taskClass: "review" } },
      }),
    ).toBeNull();

    // Nested worker subagent (defersToParent: true) excluded
    expect(
      decideUnfinishedWorkContinuation({
        ...baseInput,
        defersToParent: true,
      }),
    ).toBeNull();

    // A blocked sibling task is skipped without shutting off remaining unblocked tasks
    const withBlockedSibling = decideUnfinishedWorkContinuation({
      ...baseInput,
      increment: activeIncrement({
        tasks: [
          { id: "T-01", title: "Done", status: "done" },
          { id: "T-02", title: "Planned", status: "planned" },
          { id: "T-09", title: "Blocked", status: "blocked" },
        ] as never,
      }),
    });
    expect(withBlockedSibling?.kind).toBe("increment");
    if (withBlockedSibling?.kind === "increment") {
      expect(withBlockedSibling.remainingTaskIds).toEqual(["T-02"]);
    }

    // Only blocked tasks remaining returns null
    expect(
      decideUnfinishedWorkContinuation({
        ...baseInput,
        increment: activeIncrement({
          tasks: [
            { id: "T-01", title: "Done", status: "done" },
            { id: "T-02", title: "Blocked", status: "blocked" },
          ] as never,
        }),
      }),
    ).toBeNull();

    // Active open PR watch excluded
    expect(
      decideUnfinishedWorkContinuation({
        ...baseInput,
        thread: {
          ...baseThread,
          pullRequests: [
            {
              host: "github.com",
              repository: "owner/repo",
              number: 42,
              url: "https://github.com/owner/repo/pull/42",
              source: "manual",
              linkedAt: "2027-01-01T00:00:00Z",
              snapshot: {
                state: "open",
                title: "PR",
                headBranch: "feat",
                baseBranch: "main",
                isDraft: false,
                updatedAt: "2027-01-01T00:00:00Z",
                syncedAt: "2027-01-01T00:00:00Z",
                mergedAt: null,
              },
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
      }),
    ).toBeNull();
  });

  it("honors Stop requests, open decisions, pending cards, non-full-access modes, plan mode, and caps continuations per genuine person turn", () => {
    const admission = "The full six-chapter revision remains unfinished.";

    // Person Stop request
    expect(
      decideUnfinishedWorkContinuation({
        thread: baseThread,
        shell: baseShell,
        runs: [{ id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-stop" }],
        messages: [personMessage("msg-stop", "Stop for now and summarize.")],
        subagents: [],
        completedRunId: "run-1",
        completedRunTurnItems: [],
        completedAssistantText: admission,
        defersToParent: false,
      }),
    ).toBeNull();

    // Open reported blocker
    expect(
      decideUnfinishedWorkContinuation({
        thread: baseThread,
        shell: { ...baseShell, reportedBlocker: "Publish to YouTube now?" },
        runs: [{ id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" }],
        messages: [personMessage("msg-1")],
        subagents: [],
        completedRunId: "run-1",
        completedRunTurnItems: [],
        completedAssistantText: admission,
        defersToParent: false,
      }),
    ).toBeNull();

    // Pending runtime request card
    expect(
      decideUnfinishedWorkContinuation({
        thread: baseThread,
        shell: { ...baseShell, pendingRuntimeRequest: { id: "ask-user:1" } },
        runs: [{ id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" }],
        messages: [personMessage("msg-1")],
        subagents: [],
        completedRunId: "run-1",
        completedRunTurnItems: [],
        completedAssistantText: admission,
        defersToParent: false,
      }),
    ).toBeNull();

    // Supervised mode or plan mode
    expect(
      decideUnfinishedWorkContinuation({
        thread: { ...baseThread, runtimeMode: "approval-required" },
        shell: baseShell,
        runs: [{ id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" }],
        messages: [personMessage("msg-1")],
        subagents: [],
        completedRunId: "run-1",
        completedRunTurnItems: [],
        completedAssistantText: admission,
        defersToParent: false,
      }),
    ).toBeNull();

    // Cap enforcement: FYI messages never reset the cap, whereas Telegram / card answer / person message do
    const runsAtCap = [
      { id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" },
      {
        id: "run-2",
        ordinal: 2,
        status: "completed",
        userMessageId: unfinishedWorkMessageIdFor("run-1"),
      },
      {
        id: "run-3",
        ordinal: 3,
        status: "completed",
        userMessageId: unfinishedWorkMessageIdFor("run-2"),
      },
      { id: "run-4", ordinal: 4, status: "completed", userMessageId: "msg-fyi" },
    ];
    const msgsAtCap = [personMessage("msg-1"), fyiMessage("msg-fyi")];
    expect(unfinishedWorkContinuationsSinceLastPersonTurn(runsAtCap, msgsAtCap)).toBe(2);
    expect(
      decideUnfinishedWorkContinuation({
        thread: baseThread,
        shell: baseShell,
        runs: runsAtCap,
        messages: msgsAtCap,
        subagents: [],
        completedRunId: "run-4",
        completedRunTurnItems: [{ type: "command_execution" }],
        completedAssistantText: admission,
        defersToParent: false,
      }),
    ).toBeNull();

    // Telegram person message resets cap
    const runsAfterTelegram = [
      ...runsAtCap,
      { id: "run-5", ordinal: 5, status: "completed", userMessageId: "telegram-message:123" },
    ];
    const msgsAfterTelegram = [
      ...msgsAtCap,
      {
        id: MessageId.make("telegram-message:123"),
        createdBy: "user" as const,
        creationSource: "server" as const,
        text: "Keep going",
      },
    ];
    expect(
      unfinishedWorkContinuationsSinceLastPersonTurn(runsAfterTelegram, msgsAfterTelegram),
    ).toBe(0);
  });

  it("distinguishes person-answered question cards from agent-answered cards and server recovery wakes", () => {
    const personCardMsg = {
      id: MessageId.make("async-answer:req-person"),
      createdBy: "user" as const,
      creationSource: "server" as const,
      text: "Approved",
    };
    const agentCardMsg = {
      id: MessageId.make("async-answer:req-agent"),
      createdBy: "user" as const,
      creationSource: "server" as const,
      text: "Auto-answered by coordinator",
    };
    const serverRecoveryMsg = {
      id: MessageId.make("message:restart-continue:run-1"),
      createdBy: "user" as const,
      creationSource: "server" as const,
      text: "Continue after server restart",
    };
    const turnItems = [
      {
        type: "user_input_request" as const,
        requestId: "req-person",
        questionAnswer: {
          answeredBy: { presence: "person" as const, route: "own-app" as const },
        },
      },
      {
        type: "user_input_request" as const,
        requestId: "req-agent",
        questionAnswer: {
          answeredBy: { presence: "person" as const, route: "own-app" as const },
          answeredByThreadId: "project-coordinator:p1",
        },
      },
    ];

    expect(isGenuinePersonMessage(personCardMsg, turnItems)).toBe(true);
    expect(isGenuinePersonMessage(agentCardMsg, turnItems)).toBe(false);
    expect(isGenuinePersonMessage(serverRecoveryMsg, turnItems)).toBe(false);

    const baseRuns = [
      { id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" },
      {
        id: "run-2",
        ordinal: 2,
        status: "completed",
        userMessageId: unfinishedWorkMessageIdFor("run-1"),
      },
      {
        id: "run-3",
        ordinal: 3,
        status: "completed",
        userMessageId: unfinishedWorkMessageIdFor("run-2"),
      },
    ];

    // Agent-answered card and server recovery do NOT reset the continuation cap
    expect(
      unfinishedWorkContinuationsSinceLastPersonTurn(
        [
          ...baseRuns,
          { id: "run-4", ordinal: 4, status: "completed", userMessageId: String(agentCardMsg.id) },
          {
            id: "run-5",
            ordinal: 5,
            status: "completed",
            userMessageId: String(serverRecoveryMsg.id),
          },
        ],
        [personMessage("msg-1"), agentCardMsg, serverRecoveryMsg],
        turnItems,
      ),
    ).toBe(2);

    // Person-answered card DOES reset the continuation cap
    expect(
      unfinishedWorkContinuationsSinceLastPersonTurn(
        [
          ...baseRuns,
          { id: "run-4", ordinal: 4, status: "completed", userMessageId: String(personCardMsg.id) },
        ],
        [personMessage("msg-1"), personCardMsg],
        turnItems,
      ),
    ).toBe(0);
  });

  it("stops immediately when an automatic continuation stagnates with zero work progress", () => {
    const admission = "The full six-chapter revision remains unfinished.";
    expect(
      decideUnfinishedWorkContinuation({
        thread: baseThread,
        shell: baseShell,
        runs: [
          { id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" },
          {
            id: "run-2",
            ordinal: 2,
            status: "completed",
            userMessageId: unfinishedWorkMessageIdFor("run-1"),
          },
        ],
        messages: [personMessage("msg-1")],
        subagents: [],
        completedRunId: "run-2",
        completedRunTurnItems: [{ type: "assistant_message" }],
        completedAssistantText: admission,
        defersToParent: false,
      }),
    ).toBeNull();
  });

  it("handles exact Video Factory lineage, quoted/blockquoted/negated exclusions, Stop-then-FYI, boundTaskId, side-questions, and coordinator cap reset", () => {
    // Exact Video Factory coordinator-delegated lineage does NOT defer to parent.
    expect(
      defersPullRequestWatchToParent({
        projectId: "aed6d625-728f-47fa-a2be-fca0b276b965",
        lineage: {
          parentThreadId: "project-coordinator:aed6d625-728f-47fa-a2be-fca0b276b965",
          relationshipToParent: "subagent",
        },
      }),
    ).toBe(false);

    // Blockquotes, inline code, double/smart quotes, and broadened negations never trigger admission.
    for (const text of [
      "> The full six-chapter revision remains unfinished\n\nFixed in this commit.",
      'In run 172 the worker wrote "The full six-chapter revision remains unfinished."',
      "Reviewing the incident: “I stopped prematurely” was the exact phrase.",
      "The regex matches `stopped prematurely` in unit tests.",
      "No chapter remains unfinished.",
      "No deliverables remain incomplete.",
    ]) {
      expect(detectUnfinishedWorkAdmission(text).matched, text).toBe(false);
    }

    // Polite stop prefixes match Stop/Pause.
    for (const text of [
      "ok, stop for now",
      "Thanks, please pause here.",
      "Got it — hold off for now.",
    ]) {
      expect(isUserStopOrPauseRequest(personMessage("msg-s", text)), text).toBe(true);
    }

    // Stop-then-FYI: a later inter-thread FYI wake must NOT override an earlier person Stop.
    expect(
      decideUnfinishedWorkContinuation({
        thread: baseThread,
        shell: baseShell,
        runs: [
          { id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-stop" },
          { id: "run-2", ordinal: 2, status: "completed", userMessageId: "msg-fyi" },
        ],
        messages: [
          personMessage("msg-stop", "ok, stop for now"),
          fyiMessage("msg-fyi", "FYI: sibling finished."),
        ],
        subagents: [],
        completedRunId: "run-2",
        completedRunTurnItems: [],
        completedAssistantText: "Noted. The full six-chapter revision remains unfinished.",
        defersToParent: false,
      }),
    ).toBeNull();

    // Finishing T-01 (which sets boundTaskId to T-01) still continues remaining planned tasks (T-02).
    const afterT01 = decideUnfinishedWorkContinuation({
      thread: baseThread,
      shell: baseShell,
      runs: [{ id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" }],
      messages: [personMessage("msg-1", "Finish increment 2143")],
      subagents: [],
      completedRunId: "run-1",
      completedRunTurnItems: [{ type: "file_change" }],
      completedAssistantText: "Finished T-01.",
      defersToParent: false,
      increment: activeIncrement({ boundTaskId: "T-01" }),
    });
    expect(afterT01?.kind).toBe("increment");
    if (afterT01?.kind === "increment") {
      expect(afterT01.remainingTaskIds).toEqual(["T-02"]);
    }

    // A lead with boundAt: null skips a task actively leased by another worker, while continuing unowned tasks.
    const withLeasedSiblingTask = decideUnfinishedWorkContinuation({
      thread: baseThread,
      shell: baseShell,
      runs: [{ id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" }],
      messages: [personMessage("msg-1", "Build increment 2143")],
      subagents: [],
      completedRunId: "run-1",
      completedRunTurnItems: [{ type: "file_change" }],
      completedAssistantText: "Started.",
      defersToParent: false,
      increment: activeIncrement({
        boundTaskId: null,
        boundAt: null,
        tasks: [
          { id: "T-01", title: "Done", status: "done" },
          { id: "T-02", title: "Planned", status: "planned" },
          {
            id: "T-03",
            title: "Leased by worker",
            status: "claimed",
            leased: true,
            changedAt: "2027-01-01T00:05:00Z",
          },
        ] as never,
      }),
    });
    expect(withLeasedSiblingTask?.kind).toBe("increment");
    if (withLeasedSiblingTask?.kind === "increment") {
      expect(withLeasedSiblingTask.remainingTaskIds).toEqual(["T-02"]);
    }

    // A task held by this thread (boundTaskId + matching boundAt) still continues, while siblingClaimedTaskIds are excluded.
    const ownLeasedTask = decideUnfinishedWorkContinuation({
      thread: baseThread,
      shell: baseShell,
      runs: [{ id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" }],
      messages: [personMessage("msg-1", "Finish T-02")],
      subagents: [],
      completedRunId: "run-1",
      completedRunTurnItems: [{ type: "file_change" }],
      completedAssistantText: "Paused.",
      defersToParent: false,
      siblingClaimedTaskIds: new Set(["T-03"]),
      increment: activeIncrement({
        boundTaskId: "T-02",
        boundAt: "2027-01-01T00:05:00Z",
        tasks: [
          { id: "T-01", title: "Done", status: "done" },
          {
            id: "T-02",
            title: "Own claimed task",
            status: "claimed",
            leased: true,
            changedAt: "2027-01-01T00:05:00Z",
          },
          { id: "T-03", title: "Active sibling claim", status: "planned" },
        ] as never,
      }),
    });
    expect(ownLeasedTask?.kind).toBe("increment");
    if (ownLeasedTask?.kind === "increment") {
      expect(ownLeasedTask.remainingTaskIds).toEqual(["T-02"]);
    }

    expect(
      decideUnfinishedWorkContinuation({
        thread: baseThread,
        shell: baseShell,
        runs: [{ id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" }],
        messages: [personMessage("msg-1", "Finish T-02")],
        subagents: [],
        completedRunId: "run-1",
        completedRunTurnItems: [{ type: "file_change" }],
        completedAssistantText: "Paused.",
        defersToParent: false,
        increment: activeIncrement({
          boundTaskId: "T-02",
          boundAt: "2027-01-01T00:00:00Z",
          tasks: [
            { id: "T-01", title: "Done", status: "done" },
            {
              id: "T-02",
              title: "Claimed elsewhere",
              status: "claimed",
              leased: true,
              changedAt: "2027-01-01T00:05:00Z",
            },
          ] as never,
        }),
      }),
    ).toBeNull();

    // Person side-question without an admission does not hijack an increment thread.
    expect(
      decideUnfinishedWorkContinuation({
        thread: baseThread,
        shell: baseShell,
        runs: [{ id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-q" }],
        messages: [personMessage("msg-q", "Why did you choose SQLite here?")],
        subagents: [],
        completedRunId: "run-1",
        completedRunTurnItems: [],
        completedAssistantText: "Because it runs embedded with zero daemon setup.",
        defersToParent: false,
        increment: activeIncrement(),
      }),
    ).toBeNull();

    // Direct project-coordinator assignment resets the cap, while peer/sibling/scheduled wakes do not.
    const coordMsg = {
      id: MessageId.make("msg-coord"),
      createdBy: "agent" as const,
      creationSource: "mcp" as const,
      senderThreadId: ThreadId.make("project-coordinator:p1"),
      text: "Continue chapter 3 edits.",
    };
    const peerCoordMsg = {
      ...coordMsg,
      id: MessageId.make("msg-peer"),
      peerMessage: {
        messageId: "pm-1",
        fromEnvironmentId: "env-1" as never,
        kind: "finding" as const,
        direction: "incoming" as const,
      },
    };
    expect(resetsUnfinishedWorkCap(coordMsg, [], "project-coordinator:p1")).toBe(true);
    expect(resetsUnfinishedWorkCap(peerCoordMsg, [], "project-coordinator:p1")).toBe(false);
    expect(resetsUnfinishedWorkCap(fyiMessage("msg-sib"), [], "project-coordinator:p1")).toBe(
      false,
    );
    expect(
      unfinishedWorkContinuationsSinceLastPersonTurn(
        [
          { ordinal: 1, userMessageId: "msg-1" },
          { ordinal: 2, userMessageId: unfinishedWorkMessageIdFor("run-1") },
          { ordinal: 3, userMessageId: unfinishedWorkMessageIdFor("run-2") },
          { ordinal: 4, userMessageId: "msg-coord" },
        ],
        [personMessage("msg-1"), coordMsg],
        [],
        "project-coordinator:p1",
      ),
    ).toBe(0);
  });

  it("honors Stop button, mid-run Stop steers, curly apostrophes, custom coordinators, and admission wait/ownership exclusions (2143 review)", () => {
    // High #2: Person Stop button followed by a sibling FYI turn must stay stopped until a newer person message arrives.
    const stopInterruptItem = {
      type: "run_interrupt_request" as const,
      runId: "run-1",
      cause: "user_cancel",
      message: "Run interrupted by user.",
      startedAt: "2027-01-01T01:05:00Z",
      completedAt: "2027-01-01T01:05:00Z",
      updatedAt: "2027-01-01T01:05:00Z",
    };
    expect(
      decideUnfinishedWorkContinuation({
        thread: baseThread,
        shell: baseShell,
        runs: [
          { id: "run-1", ordinal: 1, status: "interrupted", userMessageId: "msg-1" },
          { id: "run-2", ordinal: 2, status: "completed", userMessageId: "msg-fyi" },
        ],
        messages: [
          {
            ...personMessage("msg-1", "Build increment 2143"),
            runId: "run-1",
            createdAt: "2027-01-01T01:00:00Z",
          },
          {
            ...fyiMessage("msg-fyi", "FYI: sibling finished."),
            runId: "run-2",
            createdAt: "2027-01-01T01:10:00Z",
          },
        ],
        subagents: [],
        completedRunId: "run-2",
        completedRunTurnItems: [],
        allTurnItems: [stopInterruptItem],
        completedAssistantText: "Noted.",
        defersToParent: false,
        increment: activeIncrement(),
      }),
    ).toBeNull();

    // A newer person message after the Stop button re-enables continuation.
    expect(
      decideUnfinishedWorkContinuation({
        thread: baseThread,
        shell: baseShell,
        runs: [
          { id: "run-1", ordinal: 1, status: "interrupted", userMessageId: "msg-1" },
          { id: "run-2", ordinal: 2, status: "completed", userMessageId: "msg-resume" },
        ],
        messages: [
          {
            ...personMessage("msg-1", "Build increment 2143"),
            runId: "run-1",
            createdAt: "2027-01-01T01:00:00Z",
          },
          {
            ...personMessage("msg-resume", "Resume now"),
            runId: "run-2",
            createdAt: "2027-01-01T01:15:00Z",
          },
        ],
        subagents: [],
        completedRunId: "run-2",
        completedRunTurnItems: [{ type: "file_change" }],
        allTurnItems: [stopInterruptItem],
        completedAssistantText: "Finished T-01.",
        defersToParent: false,
        increment: activeIncrement(),
      })?.kind,
    ).toBe("increment");

    // High #3: Mid-run steering Stop message (shares runId without replacing userMessageId) prevents continuation.
    expect(
      decideUnfinishedWorkContinuation({
        thread: baseThread,
        shell: baseShell,
        runs: [{ id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" }],
        messages: [
          {
            ...personMessage("msg-1", "Build increment 2143"),
            runId: "run-1",
            createdAt: "2027-01-01T01:00:00Z",
          },
          {
            ...personMessage("msg-steer-stop", "Stop after this task and leave the rest"),
            runId: "run-1",
            createdAt: "2027-01-01T01:02:00Z",
          },
        ],
        subagents: [],
        completedRunId: "run-1",
        completedRunTurnItems: [{ type: "file_change" }],
        completedAssistantText: "Finished T-01; leaving the rest as requested.",
        defersToParent: false,
        increment: activeIncrement(),
      }),
    ).toBeNull();

    // Medium #7: Admission path honors active PR watch and external ownership/wait exclusions.
    expect(
      detectUnfinishedWorkAdmission("CI isn't finished yet; Persi will wake me when it changes.")
        .matched,
    ).toBe(false);
    expect(
      detectUnfinishedWorkAdmission("Chapter 3 is still unfinished, another thread owns it.")
        .matched,
    ).toBe(false);
    expect(
      decideUnfinishedWorkContinuation({
        thread: {
          ...baseThread,
          pullRequests: [
            {
              host: "github.com",
              repository: "owner/repo",
              number: 42,
              url: "https://github.com/owner/repo/pull/42",
              source: "manual",
              linkedAt: "2027-01-01T00:00:00Z",
              snapshot: {
                state: "open",
                title: "PR",
                headBranch: "feat",
                baseBranch: "main",
                isDraft: false,
                updatedAt: "2027-01-01T00:00:00Z",
                syncedAt: "2027-01-01T00:00:00Z",
                mergedAt: null,
              },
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
        messages: [personMessage("msg-1", "Ship it")],
        subagents: [],
        completedRunId: "run-1",
        completedRunTurnItems: [],
        completedAssistantText: "The PR review remains unfinished.",
        defersToParent: false,
      }),
    ).toBeNull();

    // Medium #8: Open reportedBlocker under a custom coordinatorThreadId stops continuation.
    expect(
      decideUnfinishedWorkContinuation({
        thread: baseThread,
        shell: {
          ...baseShell,
          lineage: { parentThreadId: "custom-coord-1", relationshipToParent: "subagent" },
          reportedBlocker: "Publish this post to X now?",
        },
        runs: [{ id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" }],
        messages: [personMessage("msg-1", "Work on campaign")],
        subagents: [],
        completedRunId: "run-1",
        completedRunTurnItems: [],
        completedAssistantText: "The full campaign remains unfinished.",
        defersToParent: false,
        coordinatorThreadId: "custom-coord-1",
      }),
    ).toBeNull();

    // Round 2 High #1: Ordinary typed Stops recognized; technical stop-then-continue commands stay allowed.
    for (const stopText of [
      "Let's stop here for today",
      "Let’s stop here for today",
      "No, stop",
      "Don’t continue",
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
    ]) {
      expect(isUserStopOrPauseRequest(personMessage("msg-s", stopText)), stopText).toBe(true);
    }
    for (const nonStopText of [
      "Stop the dev server and then finish the tests",
      "Stop the preview server",
      "Cancel the old CI run and re-run it",
      "Stop asking and finish it",
    ]) {
      expect(isUserStopOrPauseRequest(personMessage("msg-tech", nonStopText)), nonStopText).toBe(
        false,
      );
    }
    expect(
      detectUnfinishedWorkAdmission(
        "No, the full revised video isn’t ready yet. I’m not blocked; I stopped early.",
      ).matched,
    ).toBe(true);

    // Round 2 Low #1: Active CI / build wait is not an unfinished-work admission.
    expect(
      detectUnfinishedWorkAdmission("The PR is not ready yet; CI is still running.").matched,
    ).toBe(false);

    // Round 2 Medium #2: Real turn item timestamps (completedAt/updatedAt, no createdAt) honor Stop
    // even when a person queued a message, pressed Stop, deleted the queued message, and an FYI arrived.
    expect(
      decideUnfinishedWorkContinuation({
        thread: baseThread,
        shell: baseShell,
        runs: [
          { id: "run-1", ordinal: 1, status: "interrupted", userMessageId: "msg-1" },
          { id: "run-2", ordinal: 2, status: "completed", userMessageId: "msg-fyi" },
        ],
        messages: [
          {
            ...personMessage("msg-1", "Build increment 2143"),
            runId: "run-1",
            createdAt: "2027-01-01T01:00:00Z",
          },
          {
            ...personMessage("msg-queued-deleted", "Follow up"),
            runId: null,
            createdAt: "2027-01-01T01:02:00Z",
          },
          {
            ...fyiMessage("msg-fyi", "FYI: sibling finished."),
            runId: "run-2",
            createdAt: "2027-01-01T01:10:00Z",
          },
        ],
        subagents: [],
        completedRunId: "run-2",
        completedRunTurnItems: [],
        allTurnItems: [
          {
            type: "run_interrupt_request" as const,
            runId: "run-1",
            cause: "user_cancel",
            message: "Run interrupted by user.",
            startedAt: "2027-01-01T01:05:00Z",
            completedAt: "2027-01-01T01:05:00Z",
            updatedAt: "2027-01-01T01:05:00Z",
          },
        ],
        completedAssistantText: "Noted.",
        defersToParent: false,
        increment: activeIncrement(),
      }),
    ).toBeNull();

    // Round 2 Medium #3: A coordinator's new assignment clears a delegated_cancel Stop,
    // while a person's own Stop stays final even after a coordinator message.
    const delegatedCancelItem = {
      type: "run_interrupt_request" as const,
      runId: "run-1",
      cause: "delegated_cancel",
      message: "Cancelled by coordinator.",
      startedAt: "2027-01-01T01:05:00Z",
      completedAt: "2027-01-01T01:05:00Z",
      updatedAt: "2027-01-01T01:05:00Z",
    };
    const coordReassign = {
      id: MessageId.make("msg-coord-reassign"),
      createdBy: "agent" as const,
      creationSource: "mcp" as const,
      senderThreadId: ThreadId.make("project-coordinator:p1"),
      runId: "run-2",
      createdAt: "2027-01-01T01:10:00Z",
      text: "New assignment: finish T-02.",
    };
    expect(
      decideUnfinishedWorkContinuation({
        thread: baseThread,
        shell: baseShell,
        runs: [
          { id: "run-1", ordinal: 1, status: "interrupted", userMessageId: "msg-1" },
          { id: "run-2", ordinal: 2, status: "completed", userMessageId: "msg-coord-reassign" },
        ],
        messages: [
          {
            ...personMessage("msg-1", "Build increment 2143"),
            runId: "run-1",
            createdAt: "2027-01-01T01:00:00Z",
          },
          coordReassign,
        ],
        subagents: [],
        completedRunId: "run-2",
        completedRunTurnItems: [{ type: "file_change" }],
        allTurnItems: [delegatedCancelItem],
        completedAssistantText: "Partial progress on T-02.",
        defersToParent: false,
        coordinatorThreadId: "project-coordinator:p1",
        increment: activeIncrement(),
      })?.kind,
    ).toBe("increment");

    expect(
      decideUnfinishedWorkContinuation({
        thread: baseThread,
        shell: baseShell,
        runs: [
          { id: "run-1", ordinal: 1, status: "interrupted", userMessageId: "msg-1" },
          { id: "run-2", ordinal: 2, status: "completed", userMessageId: "msg-coord-reassign" },
        ],
        messages: [
          {
            ...personMessage("msg-1", "Build increment 2143"),
            runId: "run-1",
            createdAt: "2027-01-01T01:00:00Z",
          },
          coordReassign,
        ],
        subagents: [],
        completedRunId: "run-2",
        completedRunTurnItems: [{ type: "file_change" }],
        allTurnItems: [stopInterruptItem],
        completedAssistantText: "Partial progress on T-02.",
        defersToParent: false,
        coordinatorThreadId: "project-coordinator:p1",
        increment: activeIncrement(),
      }),
    ).toBeNull();

    // Round 2 High #2: An idle finished delegated child (binding="claim", boundTaskId=null)
    // and review children never block the parent's increment continuation, while an active
    // non-review whole-increment claim sibling does block it.
    const baseSiblingShell = {
      id: "child-1",
      projectId: "proj-1",
      archivedAt: null,
      deletedAt: null,
      settledAt: null,
      settledOverride: null,
      activeRunId: null,
    };
    expect(isEligibleIncrementOwnerSibling(baseSiblingShell, "proj-1", "parent-1")).toBe(true);
    expect(
      isEligibleIncrementOwnerSibling(
        { ...baseSiblingShell, routing: { taskClass: "review", reviewFamily: "claude" } },
        "proj-1",
        "parent-1",
      ),
    ).toBe(false);
    expect(
      isEligibleIncrementOwnerSibling(
        { ...baseSiblingShell, reviewOf: { head: "abc" } },
        "proj-1",
        "parent-1",
      ),
    ).toBe(false);

    const idleChildOwnership = resolveSiblingIncrementOwnership({
      selfThreadId: "parent-1",
      incrementId: "2143-prevent-premature-unblocked-stops",
      activeSiblingIds: new Set(),
      siblingEntries: [
        {
          threadId: ThreadId.make("child-1"),
          incrementId: "2143-prevent-premature-unblocked-stops",
          binding: "claim",
          boundTaskId: null,
        },
      ],
    });
    expect(idleChildOwnership.siblingOwnsIncrement).toBe(false);
    expect(idleChildOwnership.siblingClaimedTaskIds.size).toBe(0);

    const activeChildOwnership = resolveSiblingIncrementOwnership({
      selfThreadId: "parent-1",
      incrementId: "2143-prevent-premature-unblocked-stops",
      activeSiblingIds: new Set(["child-1"]),
      siblingEntries: [
        {
          threadId: ThreadId.make("child-1"),
          incrementId: "2143-prevent-premature-unblocked-stops",
          binding: "claim",
          boundTaskId: null,
        },
      ],
    });
    expect(activeChildOwnership.siblingOwnsIncrement).toBe(true);

    const activeTaskChildOwnership = resolveSiblingIncrementOwnership({
      selfThreadId: "parent-1",
      incrementId: "2143-prevent-premature-unblocked-stops",
      activeSiblingIds: new Set(["child-2"]),
      siblingEntries: [
        {
          threadId: ThreadId.make("child-2"),
          incrementId: "2143-prevent-premature-unblocked-stops",
          binding: "claim",
          boundTaskId: "T-03",
        },
      ],
    });
    expect(activeTaskChildOwnership.siblingOwnsIncrement).toBe(false);
    expect(activeTaskChildOwnership.siblingClaimedTaskIds.has("T-03")).toBe(true);
  });

  it("fails closed on declining or narrowing card answers, keeps scoped constraints in first briefs, and ignores scheduled/background completion replies", () => {
    const personMsg = (id: string, text: string, createdAt: string) => ({
      id: MessageId.make(id),
      createdBy: "user" as const,
      creationSource: "web" as const,
      text,
      createdAt,
    });

    // 1. Declining or narrowing person-answered question cards (async-answer:*) never restart the increment.
    for (const decliningAnswer of [
      "No",
      "Not yet",
      "Finish here",
      "Only the API part",
      "Keep the rest for the next increment",
    ]) {
      expect(
        decideUnfinishedWorkContinuation({
          thread: baseThread,
          shell: baseShell,
          runs: [
            { id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" },
            { id: "run-2", ordinal: 2, status: "completed", userMessageId: "async-answer:req-1" },
          ],
          messages: [
            personMsg("msg-1", "Implement increment 2143.", "2027-01-01T10:00:00.000Z"),
            personMsg("async-answer:req-1", decliningAnswer, "2027-01-01T10:05:00.000Z"),
          ],
          allTurnItems: [
            {
              type: "user_input_request",
              requestId: "req-1",
              questionAnswer: {
                answeredBy: { presence: "person" },
              },
            },
          ],
          subagents: [],
          increment: activeIncrement(),
          completedRunId: "run-2",
          completedRunTurnItems: [],
          completedAssistantText: "Understood, stopping here.",
          defersToParent: false,
        }),
        `expected declining/narrowing card answer not to restart increment: ${decliningAnswer}`,
      ).toBeNull();
    }
    expect(
      decideUnfinishedWorkContinuation({
        thread: baseThread,
        shell: baseShell,
        runs: [
          { id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" },
          {
            id: "run-2",
            ordinal: 2,
            status: "completed",
            userMessageId: "async-answer:req-choice",
          },
        ],
        messages: [
          personMsg("msg-1", "Implement increment 2143.", "2027-01-01T10:00:00.000Z"),
          personMsg("async-answer:req-choice", "Option B", "2027-01-01T10:05:00.000Z"),
        ],
        allTurnItems: [
          {
            type: "user_input_request",
            requestId: "req-choice",
            questionAnswer: {
              answeredBy: { presence: "person" },
            },
          },
        ],
        subagents: [],
        increment: activeIncrement(),
        completedRunId: "run-2",
        completedRunTurnItems: [],
        completedAssistantText: "Going with Option B.",
        defersToParent: false,
      })?.kind,
    ).toBe("increment");

    // 2. Ordinary scope constraints and finish-line handoffs in the first brief do not disable continuation.
    for (const firstBrief of [
      "Implement increment 2143. Leave the billing module alone.",
      "Implement increment 2143 and hand it to review when done.",
      "Сделай инкремент 2143, не меняй API",
    ]) {
      const decision = decideUnfinishedWorkContinuation({
        thread: baseThread,
        shell: baseShell,
        runs: [{ id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" }],
        messages: [personMsg("msg-1", firstBrief, "2027-01-01T10:00:00.000Z")],
        subagents: [],
        increment: activeIncrement(),
        completedRunId: "run-1",
        completedRunTurnItems: [{ type: "file_change" }],
        completedAssistantText: "Completed T-01.",
        defersToParent: false,
      });
      expect(decision?.kind, firstBrief).toBe("increment");
    }
    expect(
      decideUnfinishedWorkContinuation({
        thread: baseThread,
        shell: baseShell,
        runs: [{ id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" }],
        messages: [
          personMsg(
            "msg-1",
            "Build the login page. Leave the sidebar alone.",
            "2027-01-01T10:00:00.000Z",
          ),
        ],
        subagents: [],
        completedRunId: "run-1",
        completedRunTurnItems: [{ type: "file_change" }],
        completedAssistantText: "The login page remains unfinished.",
        defersToParent: false,
      })?.kind,
    ).toBe("admission");

    // 3. Scheduled release trains and background renders are not unblocked unfinished work admissions.
    for (const scheduledReply of [
      "Merged. The release is not ready yet: the 17:07 train ships it.",
      "The export is not finished yet; it renders in the background.",
    ]) {
      expect(detectUnfinishedWorkAdmission(scheduledReply).matched, scheduledReply).toBe(false);
    }

    // 4. Coordinator and forwarded Stops apply the same fallback and fail-closed follow-up rules as person Stops.
    const coordinatorAndForwardedStops = [
      "Plans changed, stop.",
      "This is going the wrong way, stop.",
      "The user cancelled this increment.",
      "Priorities changed: this increment is on hold.",
      "Anton paused this project. Commit your WIP.",
    ];
    for (const stopText of coordinatorAndForwardedStops) {
      for (const senderKind of ["coordinator", "forwarded"] as const) {
        const followupMsg =
          senderKind === "coordinator"
            ? {
                id: MessageId.make("msg-2"),
                text: stopText,
                createdAt: "2027-01-01T10:05:00.000Z",
                createdBy: "agent" as const,
                creationSource: "mcp" as const,
                senderThreadId: ThreadId.make("project-coordinator:proj-1"),
              }
            : {
                id: MessageId.make("msg-2"),
                text: stopText,
                createdAt: "2027-01-01T10:05:00.000Z",
                createdBy: "user" as const,
                creationSource: "mcp" as const,
                senderThreadId: ThreadId.make("thread-other"),
              };
        expect(
          decideUnfinishedWorkContinuation({
            thread: baseThread,
            shell: baseShell,
            runs: [
              { id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" },
              { id: "run-2", ordinal: 2, status: "completed", userMessageId: "msg-2" },
            ],
            messages: [
              personMsg("msg-1", "Implement increment 2143-foo-bar.", "2027-01-01T10:00:00.000Z"),
              followupMsg,
            ],
            subagents: [],
            increment: activeIncrement(),
            completedRunId: "run-2",
            completedRunTurnItems: [{ type: "command_execution" }],
            completedAssistantText:
              "Committed the work in progress as abc1234 and pushed the branch.",
            defersToParent: false,
            coordinatorThreadId: "project-coordinator:proj-1",
          }),
          `expected ${senderKind} stop to halt continuation: ${stopText}`,
        ).toBeNull();
      }
    }

    // 5. Completed-work reports mentioning background jobs, 403 behavior, or polling intervals do not disable continuation.
    for (const completedWorkReply of [
      "T-01 is done: exports now run in the background.",
      "T-01 is done. The endpoint returns 403 for strangers.",
      "T-01 is done. The poller checks every 5 minutes.",
    ]) {
      expect(
        decideUnfinishedWorkContinuation({
          thread: baseThread,
          shell: baseShell,
          runs: [{ id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" }],
          messages: [personMsg("msg-1", "Implement increment 2143.", "2027-01-01T10:00:00.000Z")],
          subagents: [],
          increment: activeIncrement(),
          completedRunId: "run-1",
          completedRunTurnItems: [{ type: "file_change" }],
          completedAssistantText: completedWorkReply,
          defersToParent: false,
        })?.kind,
        `expected completed-work report to continue increment: ${completedWorkReply}`,
      ).toBe("increment");
    }
    expect(
      decideUnfinishedWorkContinuation({
        thread: baseThread,
        shell: baseShell,
        runs: [{ id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" }],
        messages: [
          personMsg("msg-1", "Finish the six-chapter video edit.", "2027-01-01T10:00:00.000Z"),
        ],
        subagents: [],
        completedRunId: "run-1",
        completedRunTurnItems: [{ type: "file_change" }],
        completedAssistantText:
          "I fixed the music in the background of chapter 2. The six-chapter edit remains unfinished, and publication is on hold.",
        defersToParent: false,
      })?.kind,
    ).toBe("admission");

    // 6. Sibling ownership note ("Another thread owns X; leave it alone") inside a brief does not act as a full Stop.
    expect(
      decideUnfinishedWorkContinuation({
        thread: baseThread,
        shell: baseShell,
        runs: [{ id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" }],
        messages: [
          personMsg(
            "msg-1",
            "Implement increment 2143. Another thread owns the auth work; leave it alone.",
            "2027-01-01T10:00:00.000Z",
          ),
        ],
        subagents: [],
        increment: activeIncrement(),
        completedRunId: "run-1",
        completedRunTurnItems: [{ type: "file_change" }],
        completedAssistantText: "Completed T-01.",
        defersToParent: false,
      })?.kind,
    ).toBe("increment");

    // 7. "not blocked" wording never overrides a needed user approval or a completed status reply.
    for (const approvalOrDoneReply of [
      "I'm not blocked by CI any more, but I need your approval before I continue with the payment step.",
      "I am not blocked on code; the remaining work needs your approval.",
      "I am not blocked and nothing is remaining; all tests pass.",
    ]) {
      expect(
        decideUnfinishedWorkContinuation({
          thread: baseThread,
          shell: baseShell,
          runs: [{ id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" }],
          messages: [personMsg("msg-1", "What is the status?", "2027-01-01T10:00:00.000Z")],
          subagents: [],
          completedRunId: "run-1",
          completedRunTurnItems: [],
          completedAssistantText: approvalOrDoneReply,
          defersToParent: false,
        }),
        `expected no continuation for: ${approvalOrDoneReply}`,
      ).toBeNull();
    }

    // 8. Per-task approval gates ("Let me approve/test each task") stop between increment tasks.
    for (const gatedBrief of [
      "Implement increment 2143. Let me approve each task.",
      "Implement increment 2143, but let me test each task.",
    ]) {
      expect(
        decideUnfinishedWorkContinuation({
          thread: baseThread,
          shell: baseShell,
          runs: [{ id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" }],
          messages: [personMsg("msg-1", gatedBrief, "2027-01-01T10:00:00.000Z")],
          subagents: [],
          increment: activeIncrement(),
          completedRunId: "run-1",
          completedRunTurnItems: [{ type: "file_change" }],
          completedAssistantText: "T-01 is done and ready for you to test.",
          defersToParent: false,
        }),
        `expected per-task gate to stop continuation: ${gatedBrief}`,
      ).toBeNull();
    }

    // 9. Publication holds are tracked per action: lifting deploy/merge does not lift publish/deploy holds.
    const stillPublishedHeld = decideUnfinishedWorkContinuation({
      thread: baseThread,
      shell: baseShell,
      runs: [
        { id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" },
        { id: "run-2", ordinal: 2, status: "completed", userMessageId: "msg-2" },
      ],
      messages: [
        personMsg("msg-1", "Finish the film, do not publish.", "2027-01-01T10:00:00.000Z"),
        personMsg("msg-2", "Deploy to the preview", "2027-01-01T10:05:00.000Z"),
      ],
      subagents: [],
      completedRunId: "run-2",
      completedRunTurnItems: [{ type: "command_execution" }],
      completedAssistantText: "Chapter 3 remains unfinished.",
      defersToParent: false,
    });
    expect(stillPublishedHeld?.kind).toBe("admission");
    expect(stillPublishedHeld?.preservesPublicationHold).toBe(true);

    const stillDeployHeld = decideUnfinishedWorkContinuation({
      thread: baseThread,
      shell: baseShell,
      runs: [
        { id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" },
        { id: "run-2", ordinal: 2, status: "completed", userMessageId: "msg-2" },
      ],
      messages: [
        personMsg("msg-1", "Implement increment 2143, do not deploy.", "2027-01-01T10:00:00.000Z"),
        personMsg("msg-2", "Merge it", "2027-01-01T10:05:00.000Z"),
      ],
      subagents: [],
      increment: activeIncrement(),
      completedRunId: "run-2",
      completedRunTurnItems: [{ type: "command_execution" }],
      completedAssistantText: "Merged.",
      defersToParent: false,
    });
    expect(stillDeployHeld?.kind).toBe("increment");
    expect(stillDeployHeld?.preservesPublicationHold).toBe(true);

    const mergeHoldLifted = decideUnfinishedWorkContinuation({
      thread: baseThread,
      shell: baseShell,
      runs: [
        { id: "run-1", ordinal: 1, status: "completed", userMessageId: "msg-1" },
        { id: "run-2", ordinal: 2, status: "completed", userMessageId: "msg-2" },
      ],
      messages: [
        personMsg("msg-1", "Implement increment 2143, do not merge.", "2027-01-01T10:00:00.000Z"),
        personMsg("msg-2", "Yes, merge it", "2027-01-01T10:05:00.000Z"),
      ],
      subagents: [],
      increment: activeIncrement(),
      completedRunId: "run-2",
      completedRunTurnItems: [{ type: "command_execution" }],
      completedAssistantText: "Completed T-01.",
      defersToParent: false,
    });
    expect(mergeHoldLifted?.kind).toBe("increment");
    expect(mergeHoldLifted?.preservesPublicationHold).toBe(false);
  });
});
