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
  pickModel: (_selection: unknown): void => undefined,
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
  HandoffModelPicker: (props: { onChange: (selection: unknown) => void }) => {
    stub.pickModel = props.onChange;
    return null;
  },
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
    [...document.querySelectorAll("button")].find((item) => item.textContent?.trim() === label);

  const lastAsked = () => stub.asked.length - 1;
  const outdated = {
    ok: true,
    value: [
      {
        threadId: "t-1",
        ok: false,
        failures: [{ check: "version", message: "Needs update: Minis." }],
        resume: false,
      },
    ],
  };

  await render();
  // Another machine while the first is still asked: its late answer changes nothing.
  await act(async () => row("Tower").click());
  expect(stub.asked.map((ask) => ask.to)).toEqual([MINIS, TOWER]);
  await answer(0, outdated);
  expect(text()).not.toContain("Ready.");
  expect(row("Minis").textContent).not.toContain("Needs update");
  await answer(1);
  expect(text()).toContain("Ready.");

  // Another model: the answer was for the one before.
  await act(async () => button("More options")!.click());
  await act(async () => stub.pickModel({ instanceId: "c", model: "other" }));
  expect(stub.asked).toHaveLength(3);
  expect(text()).not.toContain("Ready.");
  await answer(lastAsked());
  expect(text()).toContain("Ready.");

  // A new run: what was checked is no longer the thread.
  stub.shell = { ...stub.shell, latestRun: { runId: "run-2", status: "running" } };
  await render();
  expect(text()).not.toContain("Ready.");
  await answer(lastAsked());
  expect(text()).toContain("Ready.");

  // The move stops the turn; that alone asks nothing. Its refusal asks again.
  await act(async () => button("Hand off to Tower")!.click());
  stub.shell = { ...stub.shell, latestRun: { runId: "run-2", status: "interrupted" } };
  await render();
  expect(stub.asked.map((ask) => ask.call).slice(3)).toEqual(["preflight", "handOff"]);
  await answer(lastAsked(), { ok: false, error: "Tower: not now." });
  expect(text()).toContain("Tower: not now.");
  expect(text()).not.toContain("Ready.");
  expect(stub.asked).toHaveLength(6);

  await act(async () => root.unmount());
  container.remove();
});
