import { EnvironmentId, ThreadId } from "@specweave-studio/contracts";
import type { PointerEvent } from "react";
import { afterEach, expect, it, vi } from "vite-plus/test";

import { loadPressedThread } from "./pressedThread";

const loaded = vi.hoisted(() => new Set<string>());
vi.mock("./threads", async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    environmentThreadState: (_environmentId: string, threadId: string) =>
      Atom.make((get) => {
        loaded.add(threadId);
        get.addFinalizer(() => loaded.delete(threadId));
      }),
  };
});

const press = (over: Partial<PointerEvent> = {}) =>
  loadPressedThread(
    { button: 0, pointerType: "mouse", ...over } as PointerEvent,
    EnvironmentId.make("environment-1"),
    ThreadId.make("thread-1"),
  );

afterEach(() => vi.useRealTimers());

it("loads a thread for a mouse press and lets go of it when no view took it over", async () => {
  vi.useFakeTimers();
  press({ pointerType: "touch" });
  press({ button: 2 });
  expect(loaded.size).toBe(0);

  press();
  expect([...loaded]).toEqual(["thread-1"]);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(loaded.size).toBe(0);
});
