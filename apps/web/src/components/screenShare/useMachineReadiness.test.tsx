// @vitest-environment jsdom
import { EnvironmentId } from "@specweave-studio/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import type { MachineReadinessAnswer } from "./screenShareReadiness.logic";

const ID = EnvironmentId.make("env-studio-mac");
const connection = { phase: "connected" };
const read = vi.fn<(id: EnvironmentId) => Promise<MachineReadinessAnswer>>();
vi.mock("./screenShareBrowser", () => ({
  readMachineReadiness: (id: EnvironmentId) => read(id),
}));
vi.mock("../../state/environments", () => ({
  useEnvironments: () => ({ environments: [{ environmentId: ID, connection: { ...connection } }] }),
}));
const { useMachineReadiness } = await import("./useMachineReadiness");

let root: Root;
let host: HTMLElement;
function Part() {
  const machine = useMachineReadiness(ID, { enabled: true });
  return <button onClick={machine.refresh}>{String(machine.answer)}</button>;
}
const show = (parts: number) =>
  act(async () =>
    root.render(Array.from({ length: parts }, (_, index) => <Part key={String(index)} />)),
  );
const pass = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
const shown = () => [...host.querySelectorAll("button")].map((part) => part.textContent);
const visible = (state: DocumentVisibilityState) =>
  vi.spyOn(document, "visibilityState", "get").mockReturnValue(state);

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.useFakeTimers();
  read.mockReset().mockResolvedValue("old");
  connection.phase = "connected";
  visible("visible");
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it("reads a machine once for every part that shows it, and stops with the last", async () => {
  await show(2);
  expect(shown()).toEqual(["old", "old"]);
  expect(read).toHaveBeenCalledTimes(1);
  await pass(30_000);
  expect(read).toHaveBeenCalledTimes(2);
  await show(1);
  await pass(30_000);
  expect(read).toHaveBeenCalledTimes(3);
  await show(0);
  await pass(90_000);
  expect(read).toHaveBeenCalledTimes(3);
});

it("reads nothing while the page is hidden, and at once when it is back", async () => {
  await show(1);
  visible("hidden");
  await pass(90_000);
  expect(read).toHaveBeenCalledTimes(1);
  visible("visible");
  await act(async () => void document.dispatchEvent(new Event("visibilitychange")));
  expect(read).toHaveBeenCalledTimes(2);
});

it("does not read or remember a machine that is not connected", async () => {
  await show(1);
  connection.phase = "reconnecting";
  await show(1);
  expect(shown()).toEqual(["undefined"]);
  await pass(60_000);
  expect(read).toHaveBeenCalledTimes(1);
});

it("asks a machine that refused this device again only on return", async () => {
  read.mockResolvedValue("refused");
  await show(1);
  await pass(60_000);
  expect(read).toHaveBeenCalledTimes(1);
  await act(async () => void window.dispatchEvent(new Event("focus")));
  expect(read).toHaveBeenCalledTimes(2);
});

it("reads once more when asked to while a read is under way", async () => {
  let answer: (next: MachineReadinessAnswer) => void = () => {};
  read.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
  await show(1);
  await act(async () => host.querySelector("button")!.click());
  expect(read).toHaveBeenCalledTimes(1);
  await act(async () => answer("unreachable"));
  expect(read).toHaveBeenCalledTimes(2);
  expect(shown()).toEqual(["old"]);
});
