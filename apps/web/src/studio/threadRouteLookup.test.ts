import type { EnvironmentThreadShell } from "@specweave-studio/client-runtime/state/shell";
import { EnvironmentId, ThreadId } from "@specweave-studio/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

vi.mock("../rpc/atomRegistry", () => ({ appAtomRegistry: {} }));
vi.mock("../state/orchestration", () => ({ orchestrationEnvironment: {} }));

import { type MachineThreadAnswer, lookUpThreadRoute } from "./threadRouteLookup";

const here = EnvironmentId.make("env-here");
const other = EnvironmentId.make("env-other");
const old = EnvironmentId.make("env-old");
const away = EnvironmentId.make("env-away");
const threadId = ThreadId.make("thread-1");
const shell = { id: threadId } as EnvironmentThreadShell;

const look = (answers: Record<string, MachineThreadAnswer>) => {
  const ask = vi.fn(async (id: EnvironmentId) => answers[id] ?? { kind: "unavailable" as const });
  return lookUpThreadRoute({
    environmentId: here,
    threadId,
    reachable: [here, other, old],
    unreachable: [away],
    ask,
  }).then((result) => ({ result, asked: ask.mock.calls.map((call) => call[0]) }));
};

describe("lookUpThreadRoute", () => {
  it("opens a thread its machine has without asking another machine", async () => {
    const { result, asked } = await look({ [here]: { kind: "found", shell } });
    expect(result).toEqual({ kind: "here", shell });
    expect(asked).toEqual([here]);
  });

  it("does not look elsewhere for a thread deleted on its machine", async () => {
    const { result, asked } = await look({
      [here]: { kind: "deleted" },
      [other]: { kind: "found", shell },
    });
    expect(result).toEqual({ kind: "deleted" });
    expect(asked).toEqual([here]);
  });

  it("goes to the machine that has the thread", async () => {
    const { result } = await look({
      [here]: { kind: "missing" },
      [other]: { kind: "found", shell },
    });
    expect(result).toEqual({ kind: "elsewhere", environmentId: other });
  });

  it("finds it elsewhere even when the route's machine cannot answer", async () => {
    const { result } = await look({ [other]: { kind: "found", shell } });
    expect(result).toEqual({ kind: "elsewhere", environmentId: other });
  });

  it("says who was asked and who could not be", async () => {
    const { result } = await look({ [here]: { kind: "missing" }, [other]: { kind: "missing" } });
    expect(result).toEqual({ kind: "missing", asked: [other], unasked: [old, away] });
  });

  it("never reports missing for a machine that gave no answer", async () => {
    const { result } = await look({ [other]: { kind: "missing" } });
    expect(result).toEqual({ kind: "unavailable", unasked: [old, away] });
  });
});
