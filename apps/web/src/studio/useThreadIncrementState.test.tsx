// @vitest-environment jsdom
import { RegistryContext } from "@effect/atom-react";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, onTestFinished, vi } from "vite-plus/test";

import type { ThreadIncrementState } from "./useThreadIncrementProgress";

const session = vi.hoisted(() => ({
  canRead: true,
  access: "granted" as "granted" | "denied" | "signed-out" | "unknown",
  query: null as unknown,
}));

vi.mock("../state/session", () => ({
  useEnvironmentScope: () => session.canRead,
  useEnvironmentScopeAccess: () => session.access,
}));
vi.mock("./projectWorkspace", () => ({
  projectWorkspace: { threadIncrementProgress: () => session.query },
}));

const { useThreadIncrementState } = await import("./useThreadIncrementProgress");

const THREADS = ["worker"] as never;

/** Mounts the hook on a query whose reads the test starts and answers. */
async function mount() {
  const registry = AtomRegistry.make();
  const query = Atom.make<AsyncResult.AsyncResult<{ threads: []; unplanned: string[] }>>(
    AsyncResult.initial(true),
  );
  Object.assign(session, { canRead: true, access: "granted", query });
  const seen: ThreadIncrementState[] = [];
  function Probe() {
    seen.push(
      useThreadIncrementState({
        environmentId: "host" as never,
        projectId: "project" as never,
        threadIds: THREADS,
      }),
    );
    return null;
  }
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const root = createRoot(document.createElement("div"));
  const render = () =>
    act(async () =>
      root.render(
        createElement(RegistryContext.Provider, { value: registry }, createElement(Probe)),
      ),
    );
  await render();
  onTestFinished(() => act(async () => root.unmount()));
  /** One poll: the read starts, then its answer lands. */
  const poll = (unplanned: string[]) =>
    act(async () => {
      registry.set(query, AsyncResult.waiting(registry.get(query)));
      registry.set(query, AsyncResult.success({ threads: [], unplanned }));
    });
  return { seen, render, poll };
}

it("does not answer an empty read while the session cannot say whether it may read", async () => {
  const { seen, render, poll } = await mount();
  await poll(["worker"]);
  // A failed or timed-out session refresh withholds the scope without denying it.
  Object.assign(session, { canRead: false, access: "unknown" });
  await render();
  expect(seen.at(-1)).toMatchObject({ answered: false, unplanned: new Set() });
});

it("answers an empty read once access is denied", async () => {
  const { seen, render, poll } = await mount();
  await poll(["worker"]);
  Object.assign(session, { canRead: false, access: "denied" });
  await render();
  expect(seen.at(-1)).toMatchObject({ answered: true, unplanned: new Set() });
});

it("renders its page for a new answer, not for a poll that says the same", async () => {
  const { seen, poll } = await mount();
  await poll(["worker"]);
  expect(seen.at(-1)).toMatchObject({ answered: true, unplanned: new Set(["worker"]) });
  const renders = seen.length;
  await poll(["worker"]);
  await poll(["worker"]);
  expect(seen).toHaveLength(renders);
  await poll([]);
  expect(seen.at(-1)).toMatchObject({ answered: true, unplanned: new Set() });
});
