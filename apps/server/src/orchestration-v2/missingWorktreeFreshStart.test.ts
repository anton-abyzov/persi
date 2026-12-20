import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  canStartOnFreshBranch,
  missingWorktreeBranchMessage,
  unreachableOwnerMessage,
} from "./missingWorktreeFreshStart.ts";

const started = DateTime.makeUnsafe("2026-12-20T10:00:00Z");

type Facts = Parameters<typeof canStartOnFreshBranch>[0];

const base: Facts = {
  thread: {
    branch: "specweave-studio/acc47006",
    forkedFrom: null,
    lineage: { parentThreadId: null },
  },
  currentRunId: "run_now",
  runs: [{ id: "run_now", startedAt: null }],
  providerThreads: [{ nativeThreadRef: null }],
  contextHandoffs: [],
  contextTransfers: [],
};

const withThread = (thread: Partial<Facts["thread"]>): Facts => ({
  ...base,
  thread: { ...base.thread, ...thread },
});

describe("canStartOnFreshBranch", () => {
  const cases: ReadonlyArray<readonly [string, Facts, boolean]> = [
    ["a thread whose only run is this one", base, true],
    [
      "a thread whose earlier run failed before it started",
      { ...base, runs: [{ id: "run_old", startedAt: null }, ...base.runs] },
      true,
    ],
    [
      "this run already marked started (a retry of the same start)",
      { ...base, runs: [{ id: "run_now", startedAt: started }] },
      true,
    ],
    ["a legacy studio/<hex> branch", withThread({ branch: "studio/0a1b2c3d" }), true],
    [
      "an earlier run that started",
      { ...base, runs: [{ id: "run_old", startedAt: started }, ...base.runs] },
      false,
    ],
    [
      "a provider thread with a native session",
      {
        ...base,
        providerThreads: [
          { nativeThreadRef: null },
          { nativeThreadRef: { nativeId: "session-1" } as never },
        ],
      },
      false,
    ],
    [
      "a provider thread whose native ref has no id yet",
      { ...base, providerThreads: [{ nativeThreadRef: { nativeId: null } as never }] },
      false,
    ],
    ["a renamed branch", withThread({ branch: "feature/login" }), false],
    ["no branch", withThread({ branch: null }), false],
    [
      "a fork",
      withThread({ forkedFrom: { type: "run", threadId: "t", runId: "r" } as never }),
      false,
    ],
    ["a child thread", withThread({ lineage: { parentThreadId: "parent" as never } }), false],
    ["a thread with imported history", withThread({ historyOrigin: "v1_import" }), false],
    ["a personal continuation", withThread({ continuationOrigin: "personal_continuation" }), false],
    [
      "work handed over from another machine",
      withThread({ origin: { kind: "fleet_machine" } }),
      false,
    ],
    [
      "a thread received from another machine without team rules",
      withThread({ execution: { history: [] } as never }),
      false,
    ],
    ["an execution record cleared to null", withThread({ execution: null }), true],
    [
      "a thread handed off here whose execution record was not written",
      withThread({ movedFrom: { kind: "handoff" } as never }),
      false,
    ],
    ["a thread moved from another project", withThread({ movedFrom: {} as never }), false],
    ["a move link cleared to null", withThread({ movedFrom: null }), true],
    ["a context handoff", { ...base, contextHandoffs: [{ status: "ready" }] as never }, false],
    ["a context transfer", { ...base, contextTransfers: [{ type: "fork" }] as never }, false],
  ];

  it.each(cases)("%s", (_name, facts, expected) => {
    expect(canStartOnFreshBranch(facts)).toBe(expected);
  });

  it("keeps a thread an MCP client started eligible", () => {
    expect(canStartOnFreshBranch(withThread({ origin: { kind: "mcp_client" } }))).toBe(true);
  });
});

describe("missingWorktreeBranchMessage", () => {
  it("names the folder, the branch and every repository checked, and blames no one", () => {
    const message = missingWorktreeBranchMessage({
      worktreePath: "/w/specweave/specweave-studio-acc47006",
      branch: "specweave-studio/acc47006",
      checkedRepositories: ["/p/specweave-umb", "/old/specweave", "/p/specweave"],
      ownerRecord: null,
    });

    expect(message).toContain("/w/specweave/specweave-studio-acc47006");
    expect(message).toContain("/p/specweave-umb, /old/specweave or /p/specweave");
    expect(message).toContain("could not find");
    expect(message).toContain("git -C /p/specweave-umb branch specweave-studio/acc47006 <commit>");
    expect(message).toContain("send again");
    expect(message).toContain("use the project folder");
    expect(message).toContain("new thread");
    expect(message).not.toMatch(/outside Persi|no longer exists|deleted/u);
    expect(message).not.toContain("\u2014");
  });

  it("points the repair at the repository the folder was made from", () => {
    const message = missingWorktreeBranchMessage({
      worktreePath: "/w/x/specweave-studio-acc47006",
      branch: "specweave-studio/acc47006",
      checkedRepositories: ["/p/x"],
      ownerRecord: "/p/x",
    });
    expect(message).toContain("in /p/x.");
    expect(message).toContain("git -C /p/x branch");
  });
});

describe("unreachableOwnerMessage", () => {
  it("names the repository it could not reach and says sending again retries", () => {
    const message = unreachableOwnerMessage({
      worktreePath: "/w/repo/fix-auth",
      branch: "fix/auth",
      repository: "/Volumes/WorkDrive/repo",
    });
    expect(message).toContain("/w/repo/fix-auth");
    expect(message).toContain("/Volumes/WorkDrive/repo");
    expect(message).toContain("could not be reached");
    expect(message).toContain("fix/auth");
    expect(message).toContain("send again");
    expect(message).not.toMatch(/outside Persi|no longer exists|deleted/u);
    expect(message).not.toContain("\u2014");
  });
});
