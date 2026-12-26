/**
 * The shared thread status cases (packages/shared/src/threadStatusCases/):
 * wire thread shells as a machine sends them, and the canonical state and group
 * the desktop's Threads pane gives each listed thread. The desktop is the
 * oracle: `expectedFor` runs the pane's own pipeline, and the iPhone and
 * Android apps must give the same answers from the same shells.
 *
 * `threadStatusScenarios` is the source the JSON is written from
 * (UPDATE_THREAD_STATUS_CASES=1 with threadStatusCases.test.ts, then `vp fmt` the file).
 */
import { aggregateProjectAttention } from "@specweave-studio/client-runtime/state/projectAttention";
import { presentThreadShell } from "@specweave-studio/client-runtime/state/shell";
import {
  buildThreadDependencyGraph,
  classifyCanonicalThreadStatus,
} from "@specweave-studio/client-runtime/state/thread-status-engine";
import {
  EnvironmentId,
  OrchestrationV2ThreadShell,
  ProjectId,
  ThreadId,
} from "@specweave-studio/contracts";
import { Schema } from "effect";

import { failureTimeResolver } from "./failedThreadFold";
import { projectAttentionRoots } from "./projectAttentionScope";
import { projectThreads } from "./projectWorkspaceModel";
import { buildThreadPaneGroups } from "./shellModel";
import { listedRunningSubagents, listedThreadDelegation } from "./threadSubagents";

export const CASES_ENVIRONMENT_ID = "env_status";
export const CASES_PROJECT_ID = "proj_status";
export const CASES_COORDINATOR_ID = `project-coordinator:${CASES_PROJECT_ID}`;
export const CASES_NOW = "2026-12-01T12:00:00.000Z";

type Wire = Record<string, unknown>;

export interface ThreadStatusScenario {
  readonly name: string;
  /** The machine does not answer: every open thread reads Unknown. */
  readonly offline?: boolean;
  readonly shells: readonly Wire[];
}

export interface ThreadStatusExpectation {
  readonly state: string;
  readonly group: string;
  /**
   * For a thread under Failed: when it failed, as the fold of old failures
   * dates it (failedThreadFold.ts). Null when nothing dates it, so it is never
   * folded. Absent for every other group.
   */
  readonly failedAt?: string | null;
}

// The same JSON codec the RPC layer decodes a machine's shells with.
const decodeShell = Schema.decodeUnknownSync(Schema.toCodecJson(OrchestrationV2ThreadShell));

/**
 * What the desktop's Threads pane shows for one scenario: the listed thread
 * ids, and each one's canonical state and group.
 */
export function expectedFor(
  scenario: ThreadStatusScenario,
): Record<string, ThreadStatusExpectation> {
  const environmentId = EnvironmentId.make(CASES_ENVIRONMENT_ID);
  const projectId = ProjectId.make(CASES_PROJECT_ID);
  const coordinatorId = ThreadId.make(CASES_COORDINATOR_ID);
  const nowMs = Date.parse(CASES_NOW);
  const shells = scenario.shells.map((raw) => presentThreadShell(environmentId, decodeShell(raw)));
  const coordinatorIds = new Set<string>([coordinatorId]);
  const unreachable = new Set<string>(scenario.offline ? [environmentId] : []);
  const listed = projectThreads(shells, environmentId, projectId, coordinatorId);
  const members = [
    {
      environmentId,
      projectId,
      coordinatorThreadId: coordinatorId,
      freshness: scenario.offline ? ("offline" as const) : ("live" as const),
    },
  ];
  const attention = aggregateProjectAttention({
    members,
    roots: projectAttentionRoots(shells, members),
    threads: shells,
  });
  const runningSubagents = listedRunningSubagents({
    threads: listed,
    shells,
    coordinatorIds,
    unreachable,
    selected: null,
    selectedEntries: [],
  });
  const delegation = listedThreadDelegation({
    threads: listed,
    shells,
    coordinatorIds,
    unreachable,
    nowMs,
  });
  const dependencies = buildThreadDependencyGraph({
    roots: listed,
    shells,
    coordinatorIds,
    unreachable,
    nowMs,
  });
  const groups = buildThreadPaneGroups(
    listed,
    "activity",
    "",
    runningSubagents,
    unreachable,
    attention,
    delegation,
    dependencies,
    nowMs,
  );
  const failedAt = failureTimeResolver(shells, delegation);
  const expected: Record<string, ThreadStatusExpectation> = {};
  for (const { group, threads } of groups) {
    for (const thread of threads) {
      const key = `${thread.environmentId}:${thread.id}`;
      const status = classifyCanonicalThreadStatus({
        thread,
        hostOffline: unreachable.has(thread.environmentId),
        attentionRoot: attention.roots.find(
          (root) =>
            root.thread.environmentId === thread.environmentId && root.thread.id === thread.id,
        ),
        delegation: delegation.get(key),
        runningSubagents: runningSubagents.get(key),
        dependencies: dependencies.get(key),
        nowMs,
      });
      if (status.group !== group) {
        throw new Error(
          `${scenario.name}: ${thread.id} is ${status.group} by row and ${group} by pane`,
        );
      }
      const failedMs = group === "Failed" ? failedAt(thread) : undefined;
      expected[thread.id] = {
        state: status.state,
        group,
        ...(failedMs === undefined
          ? {}
          : { failedAt: Number.isFinite(failedMs) ? new Date(failedMs).toISOString() : null }),
      };
    }
  }
  return Object.fromEntries(Object.entries(expected).sort(([a], [b]) => a.localeCompare(b)));
}

// ── Scenario source ──────────────────────────────────────────────────────────

const T = {
  created: "2026-11-30T09:00:00.000Z",
  requested: "2026-11-30T10:00:00.000Z",
  started: "2026-11-30T10:00:05.000Z",
  completed: "2026-11-30T10:30:00.000Z",
  later: "2026-11-30T11:00:00.000Z",
  recent: "2026-12-01T11:59:30.000Z",
  past: "2026-11-30T12:00:00.000Z",
  future: "2026-12-02T12:00:00.000Z",
};

function shell(id: string, overrides: Wire = {}): Wire {
  return {
    createdBy: "agent",
    creationSource: "mcp",
    id,
    projectId: CASES_PROJECT_ID,
    title: id,
    providerInstanceId: "claudeAgent",
    modelSelection: { instanceId: "claudeAgent", model: "claude-opus-5-5" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
    forkedFrom: null,
    activeProviderThreadId: null,
    latestRunId: null,
    activeRunId: null,
    status: "idle",
    pendingRuntimeRequest: null,
    latestVisibleMessage: null,
    latestUserMessageAt: null,
    hasActionableProposedPlan: false,
    pendingBackgroundTasks: [],
    providerInstanceHistory: [],
    itemCount: 0,
    visibleItemCount: 0,
    createdAt: T.created,
    updatedAt: T.completed,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    deletedAt: null,
    ...overrides,
  };
}

/** A thread whose latest run ended with `status`. */
function ran(id: string, status: string, overrides: Wire = {}): Wire {
  return shell(id, {
    latestRunId: `run_${id}`,
    latestRunRequestedAt: T.requested,
    latestRunStartedAt: T.started,
    latestRunCompletedAt: T.completed,
    status,
    ...overrides,
  });
}

/** A thread whose run is active with `status`. */
function active(id: string, status: string, overrides: Wire = {}): Wire {
  return shell(id, {
    latestRunId: `run_${id}`,
    activeRunId: `run_${id}`,
    latestRunRequestedAt: T.requested,
    latestRunStartedAt: T.started,
    latestRunCompletedAt: null,
    activityRunStartedAt: T.started,
    activityRunStatus: status === "queued" ? "preparing" : status,
    activeRunActivityAt: T.recent,
    updatedAt: T.recent,
    status,
    ...overrides,
  });
}

function child(parent: string, wire: Wire): Wire {
  return {
    ...wire,
    lineage: { parentThreadId: parent, relationshipToParent: "subagent", rootThreadId: parent },
  };
}

function request(kind: string): Wire {
  return { id: `req_${kind}`, kind, createdAt: T.later };
}

const settled = { settledOverride: "settled", settledAt: T.later };

function receipt(id: string, overrides: Wire = {}): Wire {
  return {
    runId: `run_${id}`,
    acceptanceRevision: `run_${id}`,
    requestedAt: T.requested,
    recordedAt: T.later,
    validUntil: T.future,
    kind: "code",
    scope: "Pull request merged",
    reportedBy: "worker",
    gates: {
      push: "verified",
      merge: "verified",
      deployment: "verified",
      deliverable: "verified",
      verification: "verified",
    },
    pendingGates: [],
    obligations: [],
    obligationCount: 0,
    goalObligations: [],
    goalObligationCount: 0,
    ...overrides,
  };
}

function obligation(kind: string, needsUserOutput = false): Wire {
  return {
    kind,
    reason: "Review of the pull request",
    owner: "reviewer",
    nextEvent: "The review is posted",
    needsUserOutput,
  };
}

function pullRequest(state: string, watched: boolean): Wire {
  return {
    host: "github.com",
    repository: "example/app",
    number: 42,
    url: "https://github.com/example/app/pull/42",
    source: "agent",
    linkedAt: T.completed,
    snapshot: {
      state,
      title: "Add login",
      headBranch: "add-login",
      baseBranch: "main",
      isDraft: false,
      updatedAt: T.completed,
      syncedAt: T.completed,
    },
    stack: null,
    ...(watched
      ? {
          watch: {
            startedAt: T.completed,
            headSha: null,
            failedChecks: [],
            passed: false,
            passedChecks: [],
            remarksThrough: T.completed,
            remarkIds: [],
            conflicting: false,
            wakes: 0,
          },
        }
      : {}),
  };
}

const one = (name: string, wire: Wire, offline = false): ThreadStatusScenario => ({
  name,
  ...(offline ? { offline } : {}),
  shells: [wire],
});

export const threadStatusScenarios: readonly ThreadStatusScenario[] = [
  // Own run
  one("never run", shell("thr_planned")),
  one("queued", active("thr_queued", "queued")),
  one("preparing", active("thr_preparing", "preparing")),
  one("starting", active("thr_starting", "starting")),
  one("running", active("thr_running", "running")),
  one("run in a waiting step", active("thr_waiting_step", "waiting")),
  one(
    "running and blocked on another thread",
    active("thr_peer_wait", "running", {
      activeWork: { label: "Waiting on thr_other", startedAt: T.recent, waitThreadId: "thr_other" },
    }),
  ),
  one("completed without a receipt", ran("thr_finished", "completed")),
  one(
    "failed",
    ran("thr_failed", "failed", { lastError: "Provider error", lastErrorClass: "provider_error" }),
  ),
  one(
    "failed out of memory",
    ran("thr_oom", "failed", {
      lastError: "Process exited with code 137",
      lastErrorClass: "provider_error",
    }),
  ),
  one("interrupted", ran("thr_interrupted", "interrupted")),
  one("cancelled", ran("thr_cancelled", "cancelled")),
  one("rolled back", ran("thr_rolled_back", "rolled_back")),
  // Usage limits
  one("usage limit stop", ran("thr_limit", "failed", { lastErrorClass: "usage_limit" })),
  one(
    "usage limit on a copy handed to another machine",
    ran("thr_limit_fenced", "failed", { lastErrorClass: "usage_limit", executionState: "fenced" }),
  ),
  one(
    "running again after a usage limit",
    active("thr_limit_resumed", "running", { lastErrorClass: "usage_limit" }),
  ),
  // Held queue
  one("held queue after Stop", ran("thr_held_stopped", "interrupted", { heldQueuedCount: 1 })),
  one(
    "held queue after a completed run",
    ran("thr_held_done", "completed", { heldQueuedCount: 2 }),
  ),
  one("held queue after a failure", ran("thr_held_failed", "failed", { heldQueuedCount: 1 })),
  one("held queue while running", active("thr_held_running", "running", { heldQueuedCount: 1 })),
  one(
    "held queue in a waiting step",
    active("thr_held_waiting", "waiting", { heldQueuedCount: 1 }),
  ),
  // The person is asked
  one(
    "approval requested",
    active("thr_approval", "waiting", { pendingRuntimeRequest: request("command") }),
  ),
  one(
    "answer needed",
    active("thr_answer", "waiting", { pendingRuntimeRequest: request("user_input") }),
  ),
  one(
    "sign-in needed",
    active("thr_signin", "waiting", { pendingRuntimeRequest: request("auth_refresh") }),
  ),
  one("plan ready", ran("thr_plan", "completed", { hasActionableProposedPlan: true })),
  one(
    "plan with a held queue",
    ran("thr_plan_held", "interrupted", { hasActionableProposedPlan: true, heldQueuedCount: 1 }),
  ),
  one(
    "plan on a resolved thread",
    ran("thr_plan_settled", "completed", { hasActionableProposedPlan: true, ...settled }),
  ),
  one(
    "decision asked in a report",
    ran("thr_blocker", "completed", { reportedBlocker: "Which file should I keep?" }),
  ),
  one(
    "decision survives a failure",
    ran("thr_blocker_failed", "failed", {
      lastErrorClass: "provider_error",
      reportedBlocker: "Which file should I keep?",
    }),
  ),
  one(
    "report says no blockers",
    ran("thr_no_blocker", "completed", {
      reportedBlocker: "none for the requested raw walkthrough capture.",
    }),
  ),
  one(
    "decision on a resolved thread",
    ran("thr_blocker_settled", "completed", {
      reportedBlocker: "Which file should I keep?",
      ...settled,
    }),
  ),
  // Resolved
  one("resolved after completing", ran("thr_settled", "completed", settled)),
  one(
    "resolved after failing",
    ran("thr_settled_failed", "failed", { lastErrorClass: "provider_error", ...settled }),
  ),
  one("resolved while running", active("thr_settled_running", "running", settled)),
  one(
    "settled time without the override",
    ran("thr_settled_at_only", "completed", { settledAt: T.later }),
  ),
  one(
    "reopened",
    ran("thr_reopened", "completed", {
      settledOverride: "active",
      settledAt: null,
      unsettledAt: T.later,
    }),
  ),
  // Waits
  one(
    "report names a dependency",
    ran("thr_reported_wait", "completed", { reportedWait: "Waiting for CI" }),
  ),
  one(
    "blocker that is a wait",
    ran("thr_blocker_wait", "completed", { reportedBlocker: "Waiting for CI to finish" }),
  ),
  one(
    "background task pending",
    ran("thr_background", "completed", {
      pendingBackgroundTasks: [
        { taskId: "task_1", kind: "command", description: "Run the test suite" },
      ],
    }),
  ),
  one(
    "workflow pending",
    ran("thr_workflow", "completed", {
      pendingBackgroundTasks: [
        { taskId: "task_2", kind: "workflow", description: "Review changes" },
      ],
    }),
  ),
  one(
    "stopped with a background task",
    ran("thr_stopped_background", "interrupted", {
      pendingBackgroundTasks: [
        { taskId: "task_3", kind: "command", description: "Run the test suite" },
      ],
    }),
  ),
  one(
    "failed with a background task",
    ran("thr_failed_background", "failed", {
      lastErrorClass: "provider_error",
      pendingBackgroundTasks: [
        { taskId: "task_4", kind: "command", description: "Run the test suite" },
      ],
    }),
  ),
  one(
    "watching an open pull request",
    ran("thr_pr_watch", "completed", { pullRequests: [pullRequest("open", true)] }),
  ),
  one(
    "open pull request without a watch",
    ran("thr_pr_open", "completed", { pullRequests: [pullRequest("open", false)] }),
  ),
  one(
    "watch on a merged pull request",
    ran("thr_pr_merged", "completed", { pullRequests: [pullRequest("merged", true)] }),
  ),
  one(
    "stopped while watching a pull request",
    ran("thr_pr_stopped", "interrupted", { pullRequests: [pullRequest("open", true)] }),
  ),
  // Lost work, pauses
  one(
    "background work lost to a restart",
    ran("thr_lost", "completed", { lostBackgroundWork: ["Run the test suite"] }),
  ),
  one("snoozed", ran("thr_snoozed", "completed", { snoozedUntil: T.future, snoozedAt: T.later })),
  one(
    "snooze that has ended",
    ran("thr_snooze_over", "completed", { snoozedUntil: T.past, snoozedAt: T.created }),
  ),
  one(
    "never run and snoozed",
    shell("thr_planned_snoozed", { snoozedUntil: T.future, snoozedAt: T.later }),
  ),
  one(
    "goal paused",
    ran("thr_goal_paused", "completed", {
      goal: { objective: "Ship the release", status: "paused" },
    }),
  ),
  // Delivery receipts
  one(
    "delivery verified",
    ran("thr_receipt", "completed", { lifecycleSummary: receipt("thr_receipt") }),
  ),
  one(
    "delivery verified, deployment not applicable",
    ran("thr_receipt_scoped", "completed", {
      lifecycleSummary: receipt("thr_receipt_scoped", { scopedDeploymentExempt: true }),
    }),
  ),
  one(
    "receipt with a pending gate",
    ran("thr_gate", "completed", {
      lifecycleSummary: receipt("thr_gate", {
        pendingGates: [{ gate: "merge", reason: "Required checks are running" }],
      }),
    }),
  ),
  one(
    "receipt with an open obligation",
    ran("thr_obligation", "completed", {
      lifecycleSummary: receipt("thr_obligation", {
        obligations: [obligation("review")],
        obligationCount: 1,
      }),
    }),
  ),
  one(
    "receipt that asks the person",
    ran("thr_obligation_user", "completed", {
      lifecycleSummary: receipt("thr_obligation_user", {
        obligations: [obligation("user_action", true)],
        obligationCount: 1,
      }),
    }),
  ),
  one(
    "receipt with a stop hold",
    ran("thr_obligation_stopped", "completed", {
      lifecycleSummary: receipt("thr_obligation_stopped", {
        obligations: [obligation("stopped")],
        obligationCount: 1,
      }),
    }),
  ),
  one(
    "receipt with an unknown obligation",
    ran("thr_obligation_unknown", "completed", {
      lifecycleSummary: receipt("thr_obligation_unknown", {
        obligations: [obligation("unknown")],
        obligationCount: 1,
      }),
    }),
  ),
  one(
    "goal obligation from an earlier turn",
    ran("thr_goal_obligation", "completed", {
      lifecycleSummary: receipt("thr_goal_obligation", {
        runId: "run_earlier",
        acceptanceRevision: "run_earlier",
        goalObligations: [obligation("review")],
        goalObligationCount: 1,
      }),
    }),
  ),
  one(
    "outdated delivery record that asks the person",
    ran("thr_obligation_user_stale", "completed", {
      lifecycleSummary: receipt("thr_obligation_user_stale", {
        runId: "run_earlier",
        acceptanceRevision: "run_earlier",
        obligations: [obligation("user_action", true)],
        obligationCount: 1,
      }),
    }),
  ),
  one(
    "delivery record expired",
    ran("thr_receipt_expired", "completed", {
      lifecycleSummary: receipt("thr_receipt_expired", { validUntil: T.past }),
    }),
  ),
  one(
    "delivery record from an earlier turn",
    ran("thr_receipt_superseded", "completed", {
      lifecycleSummary: receipt("thr_receipt_superseded", {
        runId: "run_earlier",
        acceptanceRevision: "run_earlier",
      }),
    }),
  ),
  one(
    "outdated delivery record with a background task pending",
    ran("thr_record_outdated_wait", "completed", {
      lifecycleSummary: receipt("thr_record_outdated_wait", {
        runId: "run_earlier",
        acceptanceRevision: "run_earlier",
      }),
      pendingBackgroundTasks: [
        { taskId: "task_5", kind: "command", description: "Run the test suite" },
      ],
    }),
  ),
  {
    name: "outdated delivery record with a subagent that went quiet",
    shells: [
      ran("thr_record_outdated_stall", "completed", {
        lifecycleSummary: receipt("thr_record_outdated_stall", {
          runId: "run_earlier",
          acceptanceRevision: "run_earlier",
        }),
      }),
      child(
        "thr_record_outdated_stall",
        active("sub_record_quiet", "running", {
          activeRunActivityAt: T.created,
          updatedAt: T.created,
        }),
      ),
    ],
  },
  one(
    "receipt on a stopped thread",
    ran("thr_receipt_stopped", "interrupted", {
      lifecycleSummary: receipt("thr_receipt_stopped", {
        obligations: [obligation("review")],
        obligationCount: 1,
      }),
    }),
  ),
  one(
    "receipt on a resolved thread",
    ran("thr_receipt_settled", "completed", {
      lifecycleSummary: receipt("thr_receipt_settled", {
        obligations: [obligation("user_action", true)],
        obligationCount: 1,
      }),
      ...settled,
    }),
  ),
  // Machine does not answer
  one("offline, running when last seen", active("thr_offline_running", "running"), true),
  one(
    "offline, failed when last seen",
    ran("thr_offline_failed", "failed", { lastErrorClass: "provider_error" }),
    true,
  ),
  one(
    "offline, asked for approval",
    active("thr_offline_approval", "waiting", { pendingRuntimeRequest: request("command") }),
    true,
  ),
  one("offline and resolved", ran("thr_offline_settled", "completed", settled), true),
  // Subagents
  {
    name: "waiting on a running subagent",
    shells: [
      ran("thr_lead_waiting", "completed"),
      child("thr_lead_waiting", active("sub_running", "running")),
    ],
  },
  {
    name: "running with a running subagent",
    shells: [
      active("thr_lead_running", "running"),
      child("thr_lead_running", active("sub_running_2", "running")),
    ],
  },
  {
    name: "subagent finished after its lead",
    shells: [
      ran("thr_lead_unread", "completed"),
      child("thr_lead_unread", ran("sub_done", "completed", { latestRunCompletedAt: T.later })),
    ],
  },
  {
    name: "subagent finished inside its lead's run",
    shells: [
      ran("thr_lead_read", "completed", { latestRunCompletedAt: T.later }),
      child("thr_lead_read", ran("sub_done_early", "completed")),
    ],
  },
  {
    name: "subagent asks for approval",
    shells: [
      ran("thr_lead_child_asks", "completed"),
      child(
        "thr_lead_child_asks",
        active("sub_approval", "waiting", { pendingRuntimeRequest: request("command") }),
      ),
    ],
  },
  {
    name: "subagent asks a question its running lead answers",
    shells: [
      active("thr_lead_answers", "running"),
      child(
        "thr_lead_answers",
        active("sub_question", "waiting", { pendingRuntimeRequest: request("user_input") }),
      ),
    ],
  },
  {
    name: "the coordinator's own subagent asks a question",
    shells: [
      active(CASES_COORDINATOR_ID, "running"),
      child(
        CASES_COORDINATOR_ID,
        active("sub_coordinator_question", "waiting", {
          creationSource: "provider",
          pendingRuntimeRequest: request("user_input"),
        }),
      ),
    ],
  },
  {
    name: "a worker of the coordinator asks a question",
    shells: [
      active(CASES_COORDINATOR_ID, "running"),
      child(
        CASES_COORDINATOR_ID,
        active("thr_worker_question", "waiting", { pendingRuntimeRequest: request("user_input") }),
      ),
    ],
  },
  {
    name: "subagent went quiet",
    shells: [
      ran("thr_lead_stalled", "completed"),
      child(
        "thr_lead_stalled",
        active("sub_quiet", "running", { activeRunActivityAt: T.created, updatedAt: T.created }),
      ),
    ],
  },
  {
    name: "subagent lost its background work",
    shells: [
      ran("thr_lead_lost", "completed"),
      child(
        "thr_lead_lost",
        ran("sub_lost", "completed", { lostBackgroundWork: ["Run the test suite"] }),
      ),
    ],
  },
  {
    name: "subagent failed",
    shells: [
      ran("thr_lead_child_failed", "completed"),
      child(
        "thr_lead_child_failed",
        ran("sub_failed", "failed", {
          lastErrorClass: "provider_error",
          latestRunCompletedAt: T.created,
        }),
      ),
    ],
  },
  {
    name: "work two levels down",
    shells: [
      ran("thr_lead_deep", "completed"),
      child("thr_lead_deep", ran("sub_middle", "completed")),
      child("sub_middle", active("sub_deep", "running")),
    ],
  },
  {
    name: "stopped lead with a running subagent",
    shells: [
      ran("thr_lead_stopped", "interrupted"),
      child("thr_lead_stopped", active("sub_running_3", "running")),
    ],
  },
  {
    name: "failed lead with a running subagent",
    shells: [
      ran("thr_lead_failed", "failed", { lastErrorClass: "provider_error" }),
      child("thr_lead_failed", active("sub_running_4", "running")),
    ],
  },
  {
    name: "resolved lead with a running subagent",
    shells: [
      ran("thr_lead_settled", "completed", settled),
      child("thr_lead_settled", active("sub_running_5", "running")),
    ],
  },
  {
    name: "subagent watches a pull request",
    shells: [
      ran("thr_lead_child_pr", "completed"),
      child(
        "thr_lead_child_pr",
        ran("sub_pr", "completed", { pullRequests: [pullRequest("open", true)] }),
      ),
    ],
  },
  {
    name: "offline with a running subagent",
    offline: true,
    shells: [
      ran("thr_lead_offline", "completed"),
      child("thr_lead_offline", active("sub_running_6", "running")),
    ],
  },
  // Edges the phones' ports were checked against
  one("empty reported wait", ran("thr_empty_wait", "completed", { reportedWait: "" })),
  one(
    "peer wait named only by its kind",
    active("thr_kind_thread", "running", {
      activeWork: { label: "Waiting on a thread", startedAt: T.recent, kind: "thread" },
    }),
  ),
  one(
    "snooze ending exactly now",
    ran("thr_snooze_now", "completed", { snoozedUntil: CASES_NOW, snoozedAt: T.later }),
  ),
  one(
    "receipt valid until exactly now",
    ran("thr_receipt_now", "completed", {
      lifecycleSummary: receipt("thr_receipt_now", { validUntil: CASES_NOW }),
    }),
  ),
  one(
    "reopened question asked before Resolve",
    ran("thr_reopen_old", "completed", {
      ...settled,
      pendingRuntimeRequest: {
        id: "update-reopen:req_q",
        kind: "user_input",
        createdAt: T.recent,
        reopenedFromAskedAt: T.completed,
      },
    }),
  ),
  one(
    "reopened question asked after Resolve",
    ran("thr_reopen_new", "completed", {
      ...settled,
      pendingRuntimeRequest: {
        id: "update-reopen:req_q2",
        kind: "user_input",
        createdAt: T.recent,
        reopenedFromAskedAt: T.recent,
      },
    }),
  ),
  one(
    "approval asked after Resolve",
    active("thr_ask_after_settle", "waiting", {
      ...settled,
      pendingRuntimeRequest: { ...request("command"), createdAt: T.recent },
    }),
  ),
  one(
    "failure older than the fold",
    ran("thr_failed_old", "failed", {
      lastErrorClass: "provider_error",
      createdAt: "2026-11-01T09:00:00.000Z",
      latestRunRequestedAt: "2026-11-02T10:00:00.000Z",
      latestRunStartedAt: "2026-11-02T10:00:05.000Z",
      latestRunCompletedAt: "2026-11-02T10:30:00.000Z",
      updatedAt: "2026-11-02T10:30:00.000Z",
    }),
  ),
  one(
    "old failure the person wrote to since",
    ran("thr_failed_old_written", "failed", {
      lastErrorClass: "provider_error",
      createdAt: "2026-11-01T09:00:00.000Z",
      latestRunRequestedAt: "2026-11-02T10:00:00.000Z",
      latestRunStartedAt: "2026-11-02T10:00:05.000Z",
      latestRunCompletedAt: "2026-11-02T10:30:00.000Z",
      latestUserMessageAt: T.later,
      updatedAt: T.later,
    }),
  ),
  {
    name: "subagent quiet for 15 minutes with nothing in flight",
    shells: [
      ran("thr_lead_null_work", "completed"),
      child(
        "thr_lead_null_work",
        active("sub_null_work", "running", {
          activeWork: null,
          activeRunActivityAt: "2026-12-01T11:45:00.000Z",
          updatedAt: "2026-12-01T11:45:00.000Z",
        }),
      ),
    ],
  },
  {
    name: "subagent quiet for 15 minutes on a server that names no step",
    shells: [
      ran("thr_lead_no_work_key", "completed"),
      child(
        "thr_lead_no_work_key",
        active("sub_no_work_key", "running", {
          activeRunActivityAt: "2026-12-01T11:45:00.000Z",
          updatedAt: "2026-12-01T11:45:00.000Z",
        }),
      ),
    ],
  },
  {
    name: "quiet subagent that waits on another thread",
    shells: [
      ran("thr_lead_peer", "completed"),
      child(
        "thr_lead_peer",
        active("sub_peer", "running", {
          activeWork: { label: "Waiting on thr_x", startedAt: T.created, waitThreadId: "thr_x" },
          activeRunActivityAt: T.created,
          updatedAt: T.created,
        }),
      ),
    ],
  },
  {
    name: "subagent question settled by a later lead turn",
    shells: [
      ran("thr_lead_later_turn", "completed", {
        latestRunRequestedAt: T.later,
        latestRunStartedAt: T.later,
        latestRunCompletedAt: T.recent,
      }),
      child(
        "thr_lead_later_turn",
        ran("sub_asked", "completed", { pendingRuntimeRequest: request("user_input") }),
      ),
    ],
  },
  {
    name: "stall two levels down",
    shells: [
      ran("thr_lead_deep_stall", "completed"),
      child("thr_lead_deep_stall", ran("sub_mid", "completed")),
      child(
        "sub_mid",
        active("sub_deep_quiet", "running", {
          activeRunActivityAt: T.created,
          updatedAt: T.created,
        }),
      ),
    ],
  },
  {
    name: "resolved subagent that lost its background work",
    shells: [
      ran("thr_lead_put_away", "completed"),
      child(
        "thr_lead_put_away",
        ran("sub_lost_resolved", "completed", {
          lostBackgroundWork: ["Run the test suite"],
          ...settled,
        }),
      ),
    ],
  },
  {
    name: "subagent asks after its lead was resolved",
    shells: [
      ran("thr_lead_resolved_ask", "completed", settled),
      child(
        "thr_lead_resolved_ask",
        active("sub_late_ask", "waiting", {
          pendingRuntimeRequest: { ...request("command"), createdAt: T.recent },
        }),
      ),
    ],
  },
  {
    name: "subagent asked before its lead was resolved",
    shells: [
      ran("thr_lead_resolved_asked", "completed", settled),
      child(
        "thr_lead_resolved_asked",
        active("sub_early_ask", "waiting", {
          pendingRuntimeRequest: { ...request("command"), createdAt: T.completed },
        }),
      ),
    ],
  },
  {
    name: "advisor that hit an unreadable page",
    shells: [
      ran("thr_lead_adv", "completed"),
      child(
        "thr_lead_adv",
        active("sub_adv", "waiting", {
          purpose: "advisor",
          pendingRuntimeRequest: { ...request("user_input"), unreadablePage: true },
        }),
      ),
    ],
  },
  {
    name: "old lead whose subagent stalled today",
    shells: [
      ran("thr_old_stall", "completed", {
        createdAt: "2026-11-01T09:00:00.000Z",
        latestRunRequestedAt: "2026-11-02T10:00:00.000Z",
        latestRunStartedAt: "2026-11-02T10:00:05.000Z",
        latestRunCompletedAt: "2026-11-02T10:30:00.000Z",
        updatedAt: "2026-11-02T10:30:00.000Z",
      }),
      child(
        "thr_old_stall",
        active("sub_quiet_today", "running", {
          activeRunActivityAt: "2026-12-01T09:00:00.000Z",
          updatedAt: "2026-12-01T09:00:00.000Z",
        }),
      ),
    ],
  },
  // What a project lists
  {
    name: "a coordinator, its workers and their subagents",
    shells: [
      active(CASES_COORDINATOR_ID, "running"),
      child(CASES_COORDINATOR_ID, active("thr_worker", "running")),
      child("thr_worker", active("sub_of_worker", "running")),
      child(CASES_COORDINATOR_ID, ran("thr_worker_done", "completed")),
      child("thr_worker_done", shell("sub_advisor", { purpose: "advisor" })),
      ran("thr_deleted", "completed", { deletedAt: T.later }),
    ],
  },
  {
    name: "waiting on another listed thread",
    shells: [
      active("thr_waits_on_peer", "running", {
        activeWork: {
          label: "Waiting on thr_peer",
          startedAt: T.recent,
          waitThreadId: "thr_peer",
          kind: "thread",
        },
      }),
      active("thr_peer", "running"),
    ],
  },

  one(
    "negative list",
    ran("thr_negative_list", "completed", { reportedBlocker: "- None for now.\n- None yet." }),
  ),
  one(
    "mixed list",
    ran("thr_mixed_list", "completed", {
      reportedBlocker: "- None for now. Apple notarization key expired.\n- None yet.",
    }),
  ),
  one(
    "unlock request",
    ran("thr_unlock_request", "completed", {
      reportedBlocker: "No user action needed. Unlock M5.",
    }),
  ),
  one(
    "mixed scoped request",
    ran("thr_mixed_scope", "completed", {
      reportedBlocker: "none for the walkthrough and sign in on M5.",
    }),
  ),

  one(
    "nested status note",
    ran("thr_nested_note", "completed", {
      reportedBlocker: "- No user action needed.\n  - Merge and live verification remain pending.",
    }),
  ),
  one(
    "status note after prose",
    ran("thr_prose_note", "completed", {
      reportedBlocker: "No user action needed.\n- Merge and live verification remain pending.",
    }),
  ),
];
