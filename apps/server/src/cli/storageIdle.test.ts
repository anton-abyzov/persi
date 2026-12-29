// @effect-diagnostics nodeBuiltinImport:off - CLI runs over a temporary home folder and its settings file.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NetService from "@specweave-studio/shared/Net";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestConsole from "effect/testing/TestConsole";
import { Command } from "effect/cli";

import { cli } from "../binCli.ts";
import { readRemoveIdleRebuildableSetting, STORAGE_IDLE_REFUSED } from "./storageIdle.ts";

/** Runs the CLI and returns its exit code, leaving the test process's own code untouched. */
const runCli = (args: ReadonlyArray<string>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      const previous = process.exitCode;
      process.exitCode = undefined;
      return previous;
    }),
    () =>
      Command.runWith(cli, { version: "0.0.0" })(args).pipe(
        Effect.provide(Layer.mergeAll(NodeServices.layer, NetService.layer, TestConsole.layer)),
        Effect.map(() => process.exitCode ?? 0),
      ),
    (previous) =>
      Effect.sync(() => {
        process.exitCode = previous;
      }),
  );

/** A home folder with no database, a settings file and one folder to name with --only. */
const withHome = <A, E, R>(
  settings: string | null,
  use: (home: string, folder: string, settingsPath: string) => Effect.Effect<A, E, R>,
) =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      const home = NodeFS.realpathSync(
        NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "storage-idle-")),
      );
      const settingsPath = NodePath.join(home, "userdata", "settings.json");
      NodeFS.mkdirSync(NodePath.dirname(settingsPath), { recursive: true });
      if (settings !== null) NodeFS.writeFileSync(settingsPath, settings);
      const folder = NodePath.join(home, "worktrees", "repo", "idle");
      NodeFS.mkdirSync(NodePath.join(folder, "node_modules", "dep"), { recursive: true });
      NodeFS.writeFileSync(NodePath.join(folder, "node_modules", "dep", "index.js"), "1\n");
      return { home, folder, settingsPath };
    }),
    ({ home, folder, settingsPath }) => use(home, folder, settingsPath),
    ({ home }) => Effect.sync(() => NodeFS.rmSync(home, { recursive: true, force: true })),
  );

const off = JSON.stringify({ storageCleanup: { removeIdleRebuildable: false } });
const DISABLED = "storageCleanup.removeIdleRebuildable is disabled in settings.json";

describe("storage idle", () => {
  it.effect("refuses --apply while idle rebuildable removal is off, and removes nothing", () =>
    withHome(off, (home, folder) =>
      Effect.gen(function* () {
        const code = yield* runCli([
          "storage",
          "idle",
          "--base-dir",
          home,
          "--apply",
          "--only",
          folder,
        ]);
        assert.strictEqual(code, STORAGE_IDLE_REFUSED);
        assert.include((yield* TestConsole.errorLines).join("\n"), DISABLED);
        assert.isTrue(NodeFS.existsSync(NodePath.join(folder, "node_modules", "dep", "index.js")));
      }),
    ),
  );

  it.effect("goes past the setting for a dry run and for --apply while it is on", () =>
    withHome(off, (home, folder, settingsPath) =>
      Effect.gen(function* () {
        // A dry run lists with the setting off; here it stops at the missing database.
        yield* runCli(["storage", "idle", "--base-dir", home]);
        const dryRun = (yield* TestConsole.errorLines).join("\n");
        assert.notInclude(dryRun, DISABLED);
        assert.include(dryRun, "cannot read the database");

        NodeFS.writeFileSync(
          settingsPath,
          JSON.stringify({ storageCleanup: { removeIdleRebuildable: true } }),
        );
        const code = yield* runCli([
          "storage",
          "idle",
          "--base-dir",
          home,
          "--apply",
          "--only",
          folder,
        ]);
        assert.strictEqual(code, STORAGE_IDLE_REFUSED);
        const applied = (yield* TestConsole.errorLines).join("\n");
        assert.include(applied, "cannot read the database");
        assert.notInclude(applied, DISABLED);
      }),
    ),
  );

  it("reads the setting as the settings default it, and fails closed on a bad file", () => {
    const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "storage-idle-setting-"));
    try {
      const file = NodePath.join(home, "settings.json");
      assert.deepStrictEqual(readRemoveIdleRebuildableSetting(file), { ok: true, enabled: true });
      NodeFS.writeFileSync(file, JSON.stringify({ storageCleanup: {} }));
      assert.deepStrictEqual(readRemoveIdleRebuildableSetting(file), { ok: true, enabled: true });
      NodeFS.writeFileSync(file, off);
      assert.deepStrictEqual(readRemoveIdleRebuildableSetting(file), { ok: true, enabled: false });
      NodeFS.writeFileSync(file, "{ not json");
      assert.isFalse(readRemoveIdleRebuildableSetting(file).ok);
      NodeFS.writeFileSync(file, JSON.stringify({ storageCleanup: { removeIdleRebuildable: 1 } }));
      assert.isFalse(readRemoveIdleRebuildableSetting(file).ok);
    } finally {
      NodeFS.rmSync(home, { recursive: true, force: true });
    }
  });
});
