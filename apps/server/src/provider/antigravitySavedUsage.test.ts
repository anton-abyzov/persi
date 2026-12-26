import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import type { ServerProviderUsageLimits } from "@specweave-studio/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";

import {
  ANTIGRAVITY_SAVED_USAGE_MAX_AGE_MS,
  antigravitySavedUsageKey,
  makeAntigravitySavedUsage,
} from "./antigravitySavedUsage.ts";

const READ_AT = "2031-03-01T10:00:00.000Z";
const reading = {
  checkedAt: READ_AT,
  planLabel: "Example Plan",
  windows: [
    {
      id: "Sample%20Group/Weekly",
      kind: "weekly",
      label: "Sample Group: Weekly",
      usedPercent: 27,
      modelScope: "Sample Group",
    },
  ],
} as unknown as ServerProviderUsageLimits;

const makeStore = Effect.fn("makeSavedUsageTestStore")(function* (minutesAfterRead = 30) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "studio-antigravity-usage-" });
  const file = path.join(directory, "persi-usage.json");
  yield* TestClock.setTime(Date.parse(READ_AT) + minutesAfterRead * 60_000);
  const signIn: { key: string | undefined } = { key: "sign-in-one" };
  const store = yield* makeAntigravitySavedUsage({
    path: file,
    signInKey: Effect.sync(() => signIn.key),
  });
  return { fs, file, signIn, store };
});

describe("Antigravity saved usage", () => {
  it("names one sign-in differently for each method and project it is used with", () => {
    const personal = antigravitySavedUsageKey("hash", ["oauth-personal", "", ""]);
    expect(antigravitySavedUsageKey("hash", ["oauth-personal", "", ""])).toBe(personal);
    for (const other of [
      antigravitySavedUsageKey("hash", ["oauth-business", "", ""]),
      antigravitySavedUsageKey("hash", ["oauth-personal", "project-a", ""]),
      antigravitySavedUsageKey("hash", ["oauth-personal", "", "region-a"]),
      antigravitySavedUsageKey("other", ["oauth-personal", "", ""]),
      antigravitySavedUsageKey("hash", ["oauth-personal|x", "", ""]),
    ]) {
      expect(other).not.toBe(personal);
    }
  });

  it.effect("gives a restart the reading of the same sign-in, with the time it was read", () =>
    Effect.gen(function* () {
      const h = yield* makeStore();
      yield* h.store.write("sign-in-one", reading);
      const restored = yield* h.store.read;
      expect(restored?.key).toBe("sign-in-one");
      expect(restored?.limits.checkedAt).toBe(READ_AT);
      expect(restored?.limits.planLabel).toBe("Example Plan");
      expect(restored?.limits.windows.map((window) => window.usedPercent)).toEqual([27]);
      expect(yield* h.fs.readFileString(h.file)).toContain('"key":"sign-in-one"');
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("gives nothing to another sign-in or to one that cannot be named", () =>
    Effect.gen(function* () {
      const h = yield* makeStore();
      yield* h.store.write("sign-in-one", reading);
      h.signIn.key = "sign-in-two";
      expect(yield* h.store.read).toBeUndefined();
      h.signIn.key = undefined;
      expect(yield* h.store.read).toBeUndefined();
      h.signIn.key = "sign-in-one";
      expect(yield* h.store.read).toBeDefined();
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("never files a reading under a sign-in that replaced the one it was read for", () =>
    Effect.gen(function* () {
      const h = yield* makeStore();
      h.signIn.key = "sign-in-two";
      yield* h.store.write("sign-in-one", reading);
      yield* h.store.write(undefined, reading);
      expect(yield* h.fs.exists(h.file)).toBe(false);
      // An empty reading never replaces a real one.
      h.signIn.key = "sign-in-one";
      yield* h.store.write("sign-in-one", reading);
      yield* h.store.write("sign-in-one", { ...reading, windows: [] });
      expect((yield* h.store.read)?.limits.windows).toHaveLength(1);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "drops a reading older than the longest window, one from the future and a broken file",
    () =>
      Effect.gen(function* () {
        const h = yield* makeStore();
        yield* h.store.write("sign-in-one", reading);
        yield* TestClock.setTime(Date.parse(READ_AT) + ANTIGRAVITY_SAVED_USAGE_MAX_AGE_MS + 1);
        expect(yield* h.store.read).toBeUndefined();
        yield* TestClock.setTime(Date.parse(READ_AT) - 60_000);
        expect(yield* h.store.read).toBeUndefined();
        yield* TestClock.setTime(Date.parse(READ_AT) + 60_000);
        expect(yield* h.store.read).toBeDefined();
        yield* h.fs.writeFileString(h.file, '{"key":"sign-in-one","usageLimits":{"windows":"no"}}');
        expect(yield* h.store.read).toBeUndefined();
        yield* h.fs.writeFileString(h.file, "not json");
        expect(yield* h.store.read).toBeUndefined();
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
