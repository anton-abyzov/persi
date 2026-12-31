import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Logger from "effect/Logger";
import * as Path from "effect/Path";

import {
  makeStorageCleanupLedger,
  readStorageCleanupFreed,
  removalsWithoutApparentSize,
  recordStorageCleanupFreed,
  STORAGE_CLEANUP_FREED_FILE,
} from "./storageCleanupLedger.ts";

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 10, 20, 12, 0, 0);

const ledgerIn = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "studio-freed-ledger-" });
  const ledger = yield* makeStorageCleanupLedger({ fs, path, stateDir });
  return { fs, path, stateDir, ledger, file: path.join(stateDir, STORAGE_CLEANUP_FREED_FILE) };
});

it.layer(NodeServices.layer)("storage cleanup ledger", (it) => {
  it.effect("sums the last 30 days per rule and counts unmeasured items", () =>
    Effect.gen(function* () {
      const { ledger } = yield* ledgerIn;
      yield* ledger.record(
        [
          { rule: "idle-dependencies", path: "/data/a/node_modules", apparentBytes: 300 },
          { rule: "checks-copy", path: "/data/checks/b", apparentBytes: null },
        ],
        NOW - 29 * DAY,
      );
      yield* ledger.record(
        [
          { rule: "idle-dependencies", path: "/data/c/node_modules", apparentBytes: 200 },
          // A size no walk can report is no measurement, never a negative total.
          { rule: "checks-copy", path: "/data/checks/d", apparentBytes: -5 },
        ],
        NOW,
      );
      // One day past the window: kept on disk, not counted.
      yield* ledger.record(
        [{ rule: "old-downloads", path: "/data/dl/e", apparentBytes: 9_000 }],
        NOW - 30 * DAY,
      );

      const freed = yield* ledger.freed(NOW);
      assert.deepStrictEqual(freed, {
        days: 30,
        apparentBytes: 500,
        removed: 4,
        unmeasured: 2,
        rules: [
          { rule: "idle-dependencies", apparentBytes: 500, removed: 2, unmeasured: 0 },
          { rule: "checks-copy", apparentBytes: 0, removed: 2, unmeasured: 2 },
        ],
      });
    }).pipe(Effect.scoped),
  );

  it.effect("drops buckets past the keep window on the next write and stores no paths", () =>
    Effect.gen(function* () {
      const { fs, ledger, file } = yield* ledgerIn;
      yield* ledger.record(
        [{ rule: "checks-copy", path: "/data/checks/secret-name", apparentBytes: 10 }],
        NOW - 40 * DAY,
      );
      yield* ledger.record(
        [{ rule: "checks-copy", path: "/data/checks/other", apparentBytes: 20 }],
        NOW,
      );
      const text = yield* fs.readFileString(file);
      assert.notInclude(text, "secret-name");
      assert.strictEqual(JSON.parse(text).buckets.length, 1);
      assert.strictEqual((yield* ledger.freed(NOW)).apparentBytes, 20);
    }).pipe(Effect.scoped),
  );

  it.effect("reads a corrupt file as empty and replaces it on the next record", () =>
    Effect.gen(function* () {
      const { fs, ledger, file } = yield* ledgerIn;
      yield* fs.writeFileString(file, "{ not json");
      assert.strictEqual((yield* ledger.freed(NOW)).removed, 0);
      yield* ledger.record([{ rule: "checks-copy", path: "/data/x", apparentBytes: 7 }], NOW);
      assert.strictEqual((yield* ledger.freed(NOW)).apparentBytes, 7);
    }).pipe(Effect.scoped),
  );

  it.effect("never fails its caller when the file cannot be written", () =>
    Effect.gen(function* () {
      const { fs, ledger, file } = yield* ledgerIn;
      // A folder where the file belongs: the rename fails.
      yield* fs.makeDirectory(file);
      yield* ledger.record([{ rule: "checks-copy", path: "/data/x", apparentBytes: 7 }], NOW);
      assert.strictEqual((yield* ledger.freed(NOW)).removed, 0);
    }).pipe(Effect.scoped),
  );

  it.effect("keeps every concurrent record of one server", () =>
    Effect.gen(function* () {
      const { ledger } = yield* ledgerIn;
      yield* Effect.forEach(
        Array.from({ length: 8 }, (_, index) => index),
        (index) =>
          ledger.record([{ rule: "checks-copy", path: `/data/${index}`, apparentBytes: 1 }], NOW),
        { concurrency: "unbounded" },
      );
      assert.strictEqual((yield* ledger.freed(NOW)).removed, 8);
    }).pipe(Effect.scoped),
  );

  it.effect("the CLI variants share the file with the server", () =>
    Effect.gen(function* () {
      const { stateDir, ledger } = yield* ledgerIn;
      yield* Effect.promise(() =>
        recordStorageCleanupFreed({
          stateDir,
          removals: [{ rule: "old-downloads", path: "/data/dl/a", apparentBytes: 40 }],
          now: NOW,
        }),
      );
      yield* ledger.record([{ rule: "checks-copy", path: "/data/x", apparentBytes: 2 }], NOW);
      const freed = yield* Effect.promise(() => readStorageCleanupFreed({ stateDir, now: NOW }));
      assert.strictEqual(freed.apparentBytes, 42);
      assert.strictEqual(freed.removed, 2);
    }).pipe(Effect.scoped),
  );

  it.effect("counts no bucket dated past tomorrow and drops one past the keep window", () =>
    Effect.gen(function* () {
      const { fs, ledger, file } = yield* ledgerIn;
      // A clock that ran ahead wrote these; tomorrow is a skew around midnight.
      yield* ledger.record(
        [{ rule: "checks-copy", path: "/data/checks/far", apparentBytes: 9_000 }],
        NOW + 200 * DAY,
      );
      yield* ledger.record(
        [{ rule: "checks-copy", path: "/data/checks/ahead", apparentBytes: 700 }],
        NOW + 5 * DAY,
      );
      yield* ledger.record(
        [{ rule: "checks-copy", path: "/data/checks/tomorrow", apparentBytes: 30 }],
        NOW + DAY,
      );
      yield* ledger.record([{ rule: "checks-copy", path: "/data/x", apparentBytes: 4 }], NOW);
      assert.strictEqual((yield* ledger.freed(NOW)).apparentBytes, 34);
      // A clock that moved back loses no record: the bucket 5 days ahead stays.
      const days = JSON.parse(yield* fs.readFileString(file)).buckets.map(
        (bucket: { day: string }) => bucket.day,
      );
      assert.deepStrictEqual(days, ["2026-11-20", "2026-11-21", "2026-11-25"]);
    }).pipe(Effect.scoped),
  );

  it.effect("counts items without an apparent size as unmeasured, never as an exact total", () =>
    Effect.gen(function* () {
      const { ledger } = yield* ledgerIn;
      yield* ledger.record(
        [
          ...removalsWithoutApparentSize("finished-worktree", ["/data/wt/a", "/data/wt/b"]),
          { rule: "checks-copy", path: "/data/checks/c", apparentBytes: 50 },
        ],
        NOW,
      );
      const freed = yield* ledger.freed(NOW);
      assert.strictEqual(freed.apparentBytes, 50);
      assert.strictEqual(freed.removed, 3);
      assert.strictEqual(freed.unmeasured, 2);
    }).pipe(Effect.scoped),
  );

  it.effect("logs each record call with a line that says the bytes are apparent", () => {
    const lines: Array<string> = [];
    const logger = Logger.make(({ message }) => {
      lines.push((Array.isArray(message) ? message : [message]).map(String).join(" "));
    });
    return Effect.gen(function* () {
      const { ledger } = yield* ledgerIn;
      yield* ledger.record(
        [
          { rule: "checks-copy", path: "/data/checks/a", apparentBytes: 1_000 },
          { rule: "checks-copy", path: "/data/checks/b", apparentBytes: null },
        ],
        NOW,
      );
      yield* ledger.record([], NOW);
      assert.deepStrictEqual(lines, [
        "storage cleanup removed 2 items, 1000 apparent bytes (copies that share disk space count in full, so the disk gained less); 1 unmeasured",
      ]);
    }).pipe(Effect.scoped, Effect.provide(Logger.layer([logger], { mergeWithExisting: false })));
  });
});
