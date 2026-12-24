// @effect-diagnostics-next-line nodeBuiltinImport:off -- the test reads the shared cases folder and writes it on request.
import * as NodeFS from "node:fs";
import * as NodeURL from "node:url";

import {
  CANONICAL_THREAD_GROUPS,
  CANONICAL_THREAD_STATES,
  canonicalStateToGroup,
} from "@specweave-studio/client-runtime/state/thread-status-engine";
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

// packages/shared/src/threadStatusCases/ is one contract in several files:
// index.json holds the shared fields and lists the parts in order, and each
// part holds the next run of scenarios. Parts stay small enough for a person
// (and every file limit) to read; a part over the budget starts the next one.
const casesDir = NodeURL.fileURLToPath(
  new URL("../../../../packages/shared/src/threadStatusCases/", import.meta.url),
);
const INDEX_FILE = "index.json";
// JSON.stringify lines per part. The formatter only joins lines, so a part
// written under this budget stays well under 1,500 lines once formatted.
const PART_LINE_BUDGET = 1_200;

type CasesIndex = Omit<ReturnType<typeof built>, "scenarios"> & { files: string[] };
type CaseScenario = ReturnType<typeof built>["scenarios"][number];

function linesOf(value: unknown): number {
  return JSON.stringify(value, null, 2).split("\n").length;
}

function partName(position: number): string {
  return `${String(position + 1).padStart(2, "0")}.json`;
}

/** The scenarios in their order, cut into parts of at most PART_LINE_BUDGET lines. */
function packParts(scenarios: ReadonlyArray<CaseScenario>): CaseScenario[][] {
  const wrapper = linesOf({ scenarios: [] }) + 1;
  const parts: CaseScenario[][] = [];
  let current: CaseScenario[] = [];
  let lines = wrapper;
  for (const scenario of scenarios) {
    const size = linesOf(scenario);
    if (current.length > 0 && lines + size > PART_LINE_BUDGET) {
      parts.push(current);
      current = [];
      lines = wrapper;
    }
    current.push(scenario);
    lines += size;
  }
  if (current.length > 0) parts.push(current);
  return parts;
}

function writeCases(fresh: ReturnType<typeof built>): void {
  const { scenarios, ...shared } = fresh;
  const parts = packParts(scenarios);
  const files = parts.map((_, position) => partName(position));
  NodeFS.mkdirSync(casesDir, { recursive: true });
  for (const name of NodeFS.readdirSync(casesDir)) {
    if (name !== INDEX_FILE && !files.includes(name)) NodeFS.rmSync(`${casesDir}${name}`);
  }
  parts.forEach((part, position) => {
    const text = `${JSON.stringify({ scenarios: part }, null, 2)}\n`;
    if (text.split("\n").length > 1_400) {
      throw new Error(`${files[position]} would be ${text.split("\n").length} lines`);
    }
    NodeFS.writeFileSync(`${casesDir}${files[position]}`, text);
  });
  const index: CasesIndex = { ...shared, files };
  NodeFS.writeFileSync(`${casesDir}${INDEX_FILE}`, `${JSON.stringify(index, null, 2)}\n`);
}

function readJson(name: string): unknown {
  return JSON.parse(NodeFS.readFileSync(`${casesDir}${name}`, "utf8"));
}

/** The index, the part files on disk, and the scenarios of every listed part in order. */
function readCases() {
  const index = readJson(INDEX_FILE) as CasesIndex;
  const onDisk = NodeFS.readdirSync(casesDir)
    .filter((name) => name !== INDEX_FILE)
    .sort();
  const scenarios = index.files.flatMap(
    (name) => (readJson(name) as { scenarios: CaseScenario[] }).scenarios,
  );
  return { index, onDisk, scenarios };
}

function built() {
  return {
    about:
      "Wire thread shells and the status the desktop's Threads pane gives each listed thread; a thread under Failed also carries failedAt, the time the fold of old failures dates it by (null: never folded). This index holds the fields every scenario shares and lists, in order, the part files that together hold the scenarios. The desktop is the oracle (apps/web/src/studio/threadStatusCases.ts builds the cases; UPDATE_THREAD_STATUS_CASES=1 with threadStatusCases.test.ts writes this folder). iPhone: apps/ios/SWCKit/Tests/SWCFeaturesTests/ThreadStatusCasesTests.swift. Android: apps/android/sync/src/test/kotlin/com/specwithcode/sync/ThreadStatusCasesTest.kt. A thread a scenario does not expect is not listed.",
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
  it("the shared folder says what the Threads pane shows", () => {
    const fresh = built();
    if (process.env.UPDATE_THREAD_STATUS_CASES === "1") {
      writeCases(fresh);
      return;
    }
    const { index, scenarios } = readCases();
    const { files, ...shared } = index;
    expect(files.length).toBeGreaterThan(0);
    expect(JSON.parse(JSON.stringify(fresh))).toEqual({ ...shared, scenarios });
  });

  it("lists every part on disk and nothing else", () => {
    const { index, onDisk } = readCases();
    expect(onDisk).toEqual([...index.files].sort());
  });

  it("keeps every part within the line budget", () => {
    const { index } = readCases();
    for (const name of [INDEX_FILE, ...index.files]) {
      const lines = NodeFS.readFileSync(`${casesDir}${name}`, "utf8").split("\n").length;
      expect(lines, name).toBeLessThan(1_500);
    }
  });

  it("reaches every canonical state", () => {
    const reached = new Set(
      readCases().scenarios.flatMap((scenario) =>
        Object.values(scenario.expect as Record<string, { state: string }>).map(
          (entry) => entry.state,
        ),
      ),
    );
    expect([...reached].sort()).toEqual([...CANONICAL_THREAD_STATES].sort());
  });

  it("names every scenario once", () => {
    const names = readCases().scenarios.map((scenario) => scenario.name);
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
