// @vitest-environment jsdom
/** A verdict is shown only for the machine and run it was asked about (2068). */
import type { EnvironmentId, ThreadId } from "@specweave-studio/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const MINIS = "env-minis" as EnvironmentId;
const TOWER = "env-tower" as EnvironmentId;
const stub = vi.hoisted(() => ({
  shell: { title: "Fix the build", modelSelection: { instanceId: "c", model: "m" } } as Record<
    string,
    unknown
  >,
  asked: [] as Array<{
    call: string;
    to: string;
    answer: (value: unknown) => void;
  }>,
}));
vi.mock("@tanstack/react-router", () => ({ useRouter: () => ({ navigate: vi.fn() }) }));
vi.mock("../../state/entities", () => ({
  readThreadShell: () => stub.shell,
  useThreadShell: () => stub.shell,
}));
vi.mock("../../studio/machineNickname", () => ({
  useMachineNicknames: () => (id: string) => id,
}));
vi.mock("../../studio/handoffMode", () => ({
  handoffMode: { preflight: "preflight", handOff: "handOff" },
  runHandoffMode: (call: string, request: { input: { destinationEnvironmentId: string } }) =>
    new Promise((answer) => {
      stub.asked.push({ call, to: request.input.destinationEnvironmentId, answer });
    }),
}));
vi.mock("./useHandoffDestinations", () => {
  const paired = [
    { environmentId: "env-minis", label: "Minis", state: "reachable" },
    { environmentId: "env-tower", label: "Tower", state: "reachable" },
  ];
  return { useHandoffDestinations: () => paired };
});
vi.mock("./HandoffModelPicker", () => ({
  HandoffModelPicker: () => null,
  useHandoffModelSummary: () => "Model",
}));
vi.mock("./HandoffDestinationUpdate", () => ({ HandoffDestinationUpdate: () => null }));
vi.mock("../ui/toast", () => ({ stackedThreadToast: vi.fn(), toastManager: { add: vi.fn() } }));

import { HandOffThreadDialog } from "./HandOffThreadDialogModal";

it("never shows a machine as ready on another machine's, or an earlier run's, answer", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const threadRef = { environmentId: "env-m4" as EnvironmentId, threadId: "t-1" as ThreadId };
  const render = () =>
    act(async () =>
      root.render(
        <HandOffThreadDialog threadRef={threadRef} mode="move" initialDestinationId={MINIS} />,
      ),
    );
  const ready = { ok: true, value: [{ threadId: "t-1", ok: true, failures: [], resume: false }] };
  const answer = (index: number, value: unknown = ready) =>
    act(async () => stub.asked[index]!.answer(value));
  const text = () => document.body.textContent ?? "";
  const row = (label: string) =>
    [...document.querySelectorAll<HTMLElement>('[data-slot="machine-option"]')].find((item) =>
      item.textContent?.includes(label),
    )!;
  const button = (label: string) =>
    [...document.querySelectorAll("button")].find((item) => item.textContent === label);

  await render();
  await answer(0);
  expect(text()).toContain("Ready.");

  // Another machine: checking at once, and the first machine's late answers change nothing.
  await act(async () => row("Tower").click());
  expect(stub.asked.map((ask) => ask.to)).toEqual([MINIS, TOWER]);
  expect(text()).not.toContain("Ready.");
  await answer(1);
  expect(text()).toContain("Ready.");

  // A new run: what was checked is no longer the thread.
  stub.shell = { ...stub.shell, latestRun: { runId: "run-2", status: "running" } };
  await render();
  expect(text()).not.toContain("Ready.");
  await answer(2);
  expect(text()).toContain("Ready.");

  // The move stops the turn; that alone asks nothing. Its refusal asks again.
  await act(async () => button("Hand off to Tower")!.click());
  stub.shell = { ...stub.shell, latestRun: { runId: "run-2", status: "interrupted" } };
  await render();
  expect(stub.asked.map((ask) => ask.call).slice(2)).toEqual(["preflight", "handOff"]);
  await answer(3, { ok: false, error: "Tower: not now." });
  expect(text()).toContain("Tower: not now.");
  expect(text()).not.toContain("Ready.");
  expect(stub.asked).toHaveLength(5);

  await act(async () => root.unmount());
  container.remove();
});
