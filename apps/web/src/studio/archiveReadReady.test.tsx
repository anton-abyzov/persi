// @vitest-environment jsdom
import { act, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { EnvironmentId, ThreadId } from "@specweave-studio/contracts";

const state = vi.hoisted(() => ({ status: "empty" as string }));
vi.mock("../state/entities", () => ({
  useThreadStatus: () => state.status,
  useThreadLinkTargets: () => [],
  useThreadShells: () => [],
  useThreadShellsForProjectRefs: () => [],
}));
vi.mock("../lib/archivedThreadsState", () => ({
  presentArchivedSnapshot: () => [],
  useArchivedThreadSnapshots: () => ({}),
}));
import {
  ARCHIVE_READ_WAIT_MS,
  resetArchiveReadWait,
  useArchiveReadReady,
} from "./useProjectThreadInventory";

const machine = EnvironmentId.make("m4");
const machines = [machine];
const coordinator = { environmentId: machine, threadId: ThreadId.make("coordinator") };
let root: Root;
let ready = false;
let props: { coordinator: typeof coordinator | null; now: boolean };
function Probe() {
  const value = useArchiveReadReady(machines, props.coordinator, props.now);
  useEffect(() => {
    ready = value;
  });
  return null;
}
const render = () => act(async () => root.render(<Probe />));

beforeEach(() => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  vi.useFakeTimers();
  resetArchiveReadWait();
  state.status = "empty";
  props = { coordinator, now: false };
  root = createRoot(document.createElement("div"));
});
afterEach(() => {
  act(() => root.unmount());
  vi.useRealTimers();
});

describe("useArchiveReadReady", () => {
  it("holds the archive read until the coordinator is live", async () => {
    await render();
    expect(ready).toBe(false);
    state.status = "synchronizing";
    await render();
    expect(ready).toBe(false);
    state.status = "live";
    await render();
    expect(ready).toBe(true);
  });

  it("reads at once without a coordinator, or when the view needs archived rows", async () => {
    props = { coordinator: null, now: false };
    await render();
    expect(ready).toBe(true);
    resetArchiveReadWait();
    act(() => root.unmount());
    root = createRoot(document.createElement("div"));
    props = { coordinator, now: true };
    await render();
    expect(ready).toBe(true);
  });

  it("stops waiting after the limit", async () => {
    await render();
    await act(async () => vi.advanceTimersByTimeAsync(ARCHIVE_READ_WAIT_MS - 1));
    expect(ready).toBe(false);
    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(ready).toBe(true);
  });

  it("never holds a machine whose archive was asked for once", async () => {
    state.status = "live";
    await render();
    act(() => root.unmount());
    root = createRoot(document.createElement("div"));
    state.status = "empty";
    await render();
    expect(ready).toBe(true);
  });
});
