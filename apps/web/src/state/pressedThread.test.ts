import { EnvironmentId, ThreadId } from "@specweave-studio/contracts";
import type { PointerEvent } from "react";
import { afterEach, expect, it, vi } from "vite-plus/test";

import { appAtomRegistry } from "../rpc/atomRegistry";
import { loadPressedThread } from "./pressedThread";
import { environmentThreadState } from "./threads";

const loaded = vi.hoisted(() => new Set<string>());
vi.mock("./threads", async () => {
  const { Atom } = await import("effect/reactivity");
  const thread = Atom.family((key: string) =>
    Atom.make((get) => {
      loaded.add(key);
      get.addFinalizer(() => loaded.delete(key));
    }),
  );
  return {
    environmentThreadState: (environmentId: string, threadId: string) =>
      thread(`${environmentId} ${threadId}`),
  };
});

const environmentId = EnvironmentId.make("environment-1");
const threadId = ThreadId.make("thread-1");
const press = (over: Partial<PointerEvent> = {}) =>
  loadPressedThread(
    { button: 0, pointerType: "mouse", ...over } as PointerEvent,
    environmentId,
    threadId,
  );

afterEach(() => vi.useRealTimers());

it("loads a thread for a plain mouse press and lets go of it when no view took it over", async () => {
  vi.useFakeTimers();
  for (const other of [{ pointerType: "touch" }, { button: 2 }, { ctrlKey: true }] as const)
    press(other);
  expect(loaded.size).toBe(0);

  press();
  expect([...loaded]).toEqual(["environment-1 thread-1"]);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(loaded.size).toBe(0);

  press();
  const close = appAtomRegistry.mount(environmentThreadState(environmentId, threadId));
  await vi.advanceTimersByTimeAsync(60_000);
  expect(loaded.size).toBe(1);
  close();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(loaded.size).toBe(0);
});
