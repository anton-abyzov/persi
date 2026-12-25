import { describe, expect, it } from "vite-plus/test";

import { createDeferredStorage, createMemoryStorage, onBeforeDeferredWrite } from "./storage";

describe("createDeferredStorage", () => {
  it("runs before-write hooks ahead of the deferred write, even when one throws", () => {
    const order: string[] = [];
    const base = createMemoryStorage();
    const storage = createDeferredStorage<string>(
      {
        ...base,
        setItem: (name, value) => {
          order.push(`write:${value}`);
          base.setItem(name, value);
        },
      },
      (value) => value,
      10_000,
    );
    const stopFailing = onBeforeDeferredWrite(() => {
      throw new Error("hook failed");
    });
    const stop = onBeforeDeferredWrite(() => order.push("hook"));
    storage.setItem("drafts", "a");
    storage.setItem("drafts", "b");
    expect(order).toEqual([]);
    storage.flush();
    stop();
    stopFailing();
    expect(order).toEqual(["hook", "write:b"]);
    expect(base.getItem("drafts")).toBe("b");
  });
});
