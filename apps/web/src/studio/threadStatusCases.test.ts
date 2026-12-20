// @effect-diagnostics-next-line nodeBuiltinImport:off -- the test writes the shared cases file on request.
import * as NodeFS from "node:fs";
import * as NodeURL from "node:url";

import {
  CANONICAL_THREAD_GROUPS,
  CANONICAL_THREAD_STATES,
  canonicalStateToGroup,
} from "@specweave-studio/client-runtime/state/thread-status-engine";
import cases from "@specweave-studio/shared/threadStatus.cases.json";
import groups from "@specweave-studio/shared/threadStatusGroups.json";
import { describe, expect, it } from "vite-plus/test";

import { FAILED_FOLD_AFTER_MS } from "./failedThreadFold";
import { THREAD_GROUPS_FOLDED_BY_DEFAULT, threadGroupHeading } from "./shellModel";
import {
  CASES_COORDINATOR_ID,
  CASES_ENVIRONMENT_ID,
  CASES_NOW,
  CASES_PROJECT_ID,
  expectedFor,
  threadStatusScenarios,
} from "./threadStatusCases";

// The status and group of every listed thread, shared with the iPhone
// (apps/ios/SWCKit/Tests/SWCFeaturesTests/ThreadStatusCasesTests.swift) and
// Android (apps/android/sync/src/test/kotlin/com/specwithcode/sync/ThreadStatusCasesTest.kt).
// The desktop's Threads pane is the oracle: the expectations in the JSON are
// what it shows, and both phones must show the same.

const casesPath = NodeURL.fileURLToPath(
  new URL("../../../../packages/shared/src/threadStatus.cases.json", import.meta.url),
);

function built() {
  return {
    about:
      "Wire thread shells and the status the desktop's Threads pane gives each listed thread; a thread under Failed also carries failedAt, the time the fold of old failures dates it by (null: never folded). The desktop is the oracle (apps/web/src/studio/threadStatusCases.ts writes this file; UPDATE_THREAD_STATUS_CASES=1 with threadStatusCases.test.ts). iPhone: apps/ios/SWCKit/Tests/SWCFeaturesTests/ThreadStatusCasesTests.swift. Android: apps/android/sync/src/test/kotlin/com/specwithcode/sync/ThreadStatusCasesTest.kt. A thread a scenario does not expect is not listed.",
    environmentId: CASES_ENVIRONMENT_ID,
    projectId: CASES_PROJECT_ID,
    coordinatorThreadId: CASES_COORDINATOR_ID,
    now: CASES_NOW,
    scenarios: threadStatusScenarios.map((scenario) => ({
      name: scenario.name,
      offline: scenario.offline ?? false,
      shells: scenario.shells,
      expect: expectedFor(scenario),
    })),
  };
}

describe("thread status, shared cases", () => {
  it("the shared file says what the Threads pane shows", () => {
    const fresh = built();
    if (process.env.UPDATE_THREAD_STATUS_CASES === "1") {
      NodeFS.writeFileSync(casesPath, `${JSON.stringify(fresh, null, 2)}\n`);
      return;
    }
    expect(JSON.parse(JSON.stringify(fresh))).toEqual(cases);
  });

  it("reaches every canonical state", () => {
    const reached = new Set(
      cases.scenarios.flatMap((scenario) =>
        Object.values(scenario.expect as Record<string, { state: string }>).map(
          (entry) => entry.state,
        ),
      ),
    );
    expect([...reached].sort()).toEqual([...CANONICAL_THREAD_STATES].sort());
  });

  it("names every scenario once", () => {
    const names = cases.scenarios.map((scenario) => scenario.name);
    expect(new Set(names).size).toBe(names.length);
  });

  // packages/shared/src/threadStatusGroups.json is what the phones read. A
  // change to the desktop's order, headings or state map fails here until that
  // file says the same, and then fails on each phone until it follows.
  describe("the group file the phones read", () => {
    it("lists the desktop's groups in the desktop's order", () => {
      expect(groups.groups.map((entry) => entry.group)).toEqual([...CANONICAL_THREAD_GROUPS]);
    });

    it("gives each group the desktop's heading", () => {
      for (const entry of groups.groups) {
        expect(entry.heading).toBe(threadGroupHeading(entry.group));
      }
    });

    it("maps every state to the desktop's group", () => {
      const mapped = groups.groups.flatMap((entry) =>
        entry.states.map((state) => [state, entry.group] as const),
      );
      expect(mapped.map(([state]) => state).sort()).toEqual([...CANONICAL_THREAD_STATES].sort());
      for (const [state, group] of mapped) {
        expect(canonicalStateToGroup(state as (typeof CANONICAL_THREAD_STATES)[number])).toBe(
          group,
        );
      }
    });

    it("folds what the desktop folds", () => {
      expect(groups.foldedByDefault).toEqual([...THREAD_GROUPS_FOLDED_BY_DEFAULT]);
      expect(groups.failedFoldAfterDays * 86_400_000).toBe(FAILED_FOLD_AFTER_MS);
    });
  });
});
