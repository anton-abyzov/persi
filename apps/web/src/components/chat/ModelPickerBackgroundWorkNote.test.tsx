import type { OrchestrationV2PendingBackgroundTask } from "@specweave-studio/contracts";
import { describe, expect, it } from "vite-plus/test";

import { pickerBackgroundWorkLabel } from "./ModelPickerBackgroundWorkNote";

const subagent = {
  taskId: "task-1",
  kind: "subagent",
  description: "Build redesigned Machines join card",
} as OrchestrationV2PendingBackgroundTask;
const watch = {
  taskId: "pull-request-watch:o/r#1",
  kind: "monitor",
  description: "Watching pull request #1",
} as OrchestrationV2PendingBackgroundTask;

describe("pickerBackgroundWorkLabel", () => {
  it("names the work a settled Claude thread still hosts", () => {
    expect(
      pickerBackgroundWorkLabel({ driver: "claudeAgent", working: false, tasks: [subagent] }),
    ).toBe("Waiting on subagent Build redesigned Machines join card");
  });

  it("names each piece of work, up to three", () => {
    const label = (...names: string[]) =>
      pickerBackgroundWorkLabel({
        driver: "claudeAgent",
        working: false,
        tasks: names.map((description, index) => ({
          ...subagent,
          taskId: `task-${index}`,
          description,
        })),
      });
    expect(label("Review A", "Review B")).toBe("Waiting on 2 subagents: Review A, Review B");
    expect(label("A", "B", "C", "D", "E")).toBe("Waiting on 5 subagents: A, B, C, +2");
  });

  it("is silent without hosted work, during a turn and for other providers", () => {
    const label = (overrides: Partial<Parameters<typeof pickerBackgroundWorkLabel>[0]>) =>
      pickerBackgroundWorkLabel({
        driver: "claudeAgent",
        working: false,
        tasks: [subagent],
        ...overrides,
      });
    expect(label({ tasks: [] })).toBeNull();
    // A pull request watch is the app's own; it holds no provider process.
    expect(label({ tasks: [watch] })).toBeNull();
    expect(label({ working: true })).toBeNull();
    expect(label({ driver: "codex" })).toBeNull();
    expect(label({ driver: null })).toBeNull();
  });
});
