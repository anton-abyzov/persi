// @vitest-environment jsdom
import type { ScopedThreadRef } from "@specweave-studio/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { MoveToChatsDialogHost, requestMoveToChats } from "./MoveToChatsDialog";

const state = vi.hoisted(() => ({
  offline: false,
  runtime: null as null | { status: string; activeRunId: string | null },
  move: vi.fn(),
}));
vi.mock("../state/entities", () => ({
  useThreadShell: () => ({ title: "Plan", projectId: "atlas", runtime: state.runtime }),
  useProject: () => ({ title: "Atlas" }),
}));
vi.mock("../state/environments", () => ({ useEnvironment: () => ({ label: "Laptop" }) }));
vi.mock("../state/threads", () => ({ threadEnvironment: { moveToChats: "move" } }));
vi.mock("../state/use-orchestration-command", () => ({
  useOrchestrationCommand: () => state.move,
}));
vi.mock("../studio/machineNickname", () => ({
  useMachineNicknames: () => (_id: string, label: string | null) => label,
}));
vi.mock("../studio/unreachableHosts", () => ({ useHostOffline: () => state.offline }));

const ref = { environmentId: "host", threadId: "plan" } as ScopedThreadRef;
let root: Root;
const confirm = () =>
  [...document.querySelectorAll("button")].find((b) => b.textContent === "Move to Chats")!;
const open = async () => {
  await act(async () => root.render(<MoveToChatsDialogHost />));
  await act(async () => void requestMoveToChats(ref));
};

beforeEach(() => {
  Object.assign(state, { offline: false, runtime: null });
  state.move.mockReset();
  root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
});

it("sends nothing while the machine is offline, and names it", async () => {
  state.offline = true;
  await open();
  expect(document.querySelector('[role="alert"]')?.textContent).toContain("Laptop is offline");
  expect(confirm().disabled).toBe(true);
});

it("waits for a thread that works", async () => {
  state.runtime = { status: "running", activeRunId: "run" };
  await open();
  expect(confirm().disabled).toBe(true);
});

it("shows the server's refusal, stays open and can try again", async () => {
  state.move.mockResolvedValueOnce(AsyncResult.failure(Cause.fail(new Error("A routine posts."))));
  state.move.mockResolvedValueOnce(AsyncResult.success(undefined));
  await open();
  await act(async () => confirm().click());
  expect(document.querySelector('[role="alert"]')?.textContent).toBe("A routine posts.");
  await act(async () => confirm().click());
  expect(state.move).toHaveBeenCalledTimes(2);
  // No command id of its own: the client makes a new one for every attempt.
  expect(state.move).toHaveBeenLastCalledWith({
    environmentId: "host",
    input: { threadId: "plan" },
  });
  expect(document.querySelector('[role="alert"]')).toBeNull();
});
