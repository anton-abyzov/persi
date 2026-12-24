/**
 * The way back from a fallback must not put a Tracks coordinator onto a model
 * only the Complex track lists (Fable 5.2) unless the project saved that
 * model for it (1997).
 */
import { type ModelSelection, ProviderInstanceId } from "@specweave-studio/contracts";
import { describe, expect, it } from "vite-plus/test";

import { coordinatorReturnBlocked } from "./preswitchReturn.ts";

const fable = { model: "claude-fable-5-2" };
const opus = { model: "claude-opus-5-5" };
const coordinator = { threadModelMode: "tracks", coordinatorThread: true } as const;

describe("coordinatorReturnBlocked", () => {
  it("keeps a Tracks coordinator off a Complex-only origin nobody saved", () => {
    expect(coordinatorReturnBlocked(fable, coordinator, null)).toBe(true);
    expect(coordinatorReturnBlocked(fable, coordinator, undefined)).toBe(true);
    expect(coordinatorReturnBlocked(fable, coordinator, opus)).toBe(true);
  });

  it("lets the coordinator go back to its own saved model, Fable included", () => {
    expect(coordinatorReturnBlocked(fable, coordinator, fable)).toBe(false);
  });

  it("lets the coordinator go back to a Daily model", () => {
    expect(coordinatorReturnBlocked(opus, coordinator, null)).toBe(false);
  });

  it("leaves workers and projects outside Tracks as before", () => {
    expect(coordinatorReturnBlocked(fable, { threadModelMode: "tracks" }, null)).toBe(false);
    expect(
      coordinatorReturnBlocked(fable, { threadModelMode: "model", coordinatorThread: true }, null),
    ).toBe(false);
  });

  it("reads the project's own tracks: Fable on Daily too is no Complex-only model", () => {
    const onBoth: ModelSelection = {
      instanceId: ProviderInstanceId.make("claude"),
      model: fable.model,
    };
    const lanes = { modelLanes: { complex: [onBoth], routine: [onBoth] } };
    expect(coordinatorReturnBlocked(fable, { ...coordinator, ...lanes }, null)).toBe(false);
  });
});
