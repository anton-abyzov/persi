import * as NodeZlib from "node:zlib";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";

import {
  blockmapFileSize,
  differentialDownloadDisabled,
  keepsMacDifferentialBase,
  prepareMacDifferentialBase,
  shareMacDifferentialBase,
} from "./macDifferentialBase.ts";

const join = (...parts: ReadonlyArray<string>) => parts.join("/");
const blockmapFor = (size: number) =>
  NodeZlib.gzipSync(
    JSON.stringify({ version: "2", files: [{ name: "file", offset: 0, sizes: [size] }] }),
  );

const withCache = <A, E>(
  run: (cacheDir: string, fileSystem: FileSystem.FileSystem) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "mac-differential-base-" });
    const cacheDir = join(root, "studio-updater");
    yield* fileSystem.makeDirectory(join(cacheDir, "pending"), { recursive: true });
    return yield* run(cacheDir, fileSystem);
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped);

describe("differential download switches", () => {
  it.each([
    { platform: "darwin", intel: false, setting: true, disabled: false, keeps: true },
    { platform: "darwin", intel: false, setting: false, disabled: true, keeps: false },
    { platform: "darwin", intel: true, setting: true, disabled: true, keeps: false },
    { platform: "win32", intel: false, setting: false, disabled: false, keeps: false },
    { platform: "win32", intel: true, setting: true, disabled: true, keeps: false },
    { platform: "linux", intel: false, setting: true, disabled: false, keeps: false },
  ] as const)(
    "$platform, Intel build on arm64 $intel, setting $setting",
    ({ platform, intel, setting, disabled, keeps }) => {
      const input = { platform, intelBuildOnArm64Host: intel, macDifferentialUpdates: setting };
      assert.equal(differentialDownloadDisabled(input), disabled);
      assert.equal(keepsMacDifferentialBase(input), keeps);
    },
  );

  it("reads the file size a block map describes", () => {
    assert.equal(blockmapFileSize(blockmapFor(42)), 42);
    assert.isNull(blockmapFileSize(new Uint8Array([1, 2, 3])));
  });
});

describe("prepareMacDifferentialBase", () => {
  const options = { keep: true, runningVersion: "1.0.1", beforeDownload: false };

  it.effect("keeps a base its block map describes", () =>
    withCache((cacheDir, fileSystem) =>
      Effect.gen(function* () {
        yield* fileSystem.writeFileString(join(cacheDir, "update.zip"), "zipzip");
        yield* fileSystem.writeFile(join(cacheDir, "current.blockmap"), blockmapFor(6));
        yield* prepareMacDifferentialBase(fileSystem, join, cacheDir, options);
        assert.isTrue(yield* fileSystem.exists(join(cacheDir, "update.zip")));
        assert.isTrue(yield* fileSystem.exists(join(cacheDir, "current.blockmap")));
      }),
    ),
  );

  it.effect("drops a base of another size than its block map says", () =>
    withCache((cacheDir, fileSystem) =>
      Effect.gen(function* () {
        yield* fileSystem.writeFileString(join(cacheDir, "update.zip"), "zip");
        yield* fileSystem.writeFile(join(cacheDir, "current.blockmap"), blockmapFor(6));
        yield* prepareMacDifferentialBase(fileSystem, join, cacheDir, options);
        assert.isFalse(yield* fileSystem.exists(join(cacheDir, "update.zip")));
        assert.isFalse(yield* fileSystem.exists(join(cacheDir, "current.blockmap")));
      }),
    ),
  );

  // A full download leaves no block map: its base serves the next download once installed.
  it.effect.each([
    { baseVersion: "1.0.1", waiting: null, kept: true },
    { baseVersion: "1.0.2", waiting: null, kept: false },
    { baseVersion: "1.0.2", waiting: "1.0.2", kept: true },
    // Before a newer download the feed's block map would not fit that base.
    { baseVersion: "1.0.2", waiting: "1.0.2", beforeDownload: true, kept: false },
    { baseVersion: "1.0.1", waiting: null, beforeDownload: true, kept: true },
    { baseVersion: "1.0.2", waiting: "1.0.3", kept: false },
    { baseVersion: null, waiting: null, kept: false },
  ])(
    "without a block map keeps a base of release $baseVersion, $waiting waiting: $kept",
    ({ baseVersion, waiting, kept, beforeDownload = false }) =>
      withCache((cacheDir, fileSystem) =>
        Effect.gen(function* () {
          yield* fileSystem.writeFileString(join(cacheDir, "update.zip"), "zip");
          if (waiting !== null) {
            const fileName = `Persi-${waiting}-arm64.zip`;
            yield* fileSystem.writeFileString(join(cacheDir, "pending", fileName), "zip");
            yield* fileSystem.writeFileString(
              join(cacheDir, "pending", "update-info.json"),
              JSON.stringify({ fileName, sha512: "sha" }),
            );
          }
          if (baseVersion !== null) {
            yield* fileSystem.writeFileString(
              join(cacheDir, "update-base.json"),
              JSON.stringify({ version: baseVersion }),
            );
          }
          yield* prepareMacDifferentialBase(fileSystem, join, cacheDir, {
            ...options,
            beforeDownload,
          });
          assert.equal(yield* fileSystem.exists(join(cacheDir, "update.zip")), kept);
        }),
      ),
  );

  it.effect("drops the base, its block map and record when kept is off", () =>
    withCache((cacheDir, fileSystem) =>
      Effect.gen(function* () {
        yield* fileSystem.writeFileString(join(cacheDir, "update.zip"), "zipzip");
        yield* fileSystem.writeFile(join(cacheDir, "current.blockmap"), blockmapFor(6));
        yield* fileSystem.writeFileString(join(cacheDir, "update-base.json"), "{}");
        yield* prepareMacDifferentialBase(fileSystem, join, cacheDir, { ...options, keep: false });
        assert.deepEqual(yield* fileSystem.readDirectory(cacheDir), ["pending"]);
      }),
    ),
  );
});

describe("shareMacDifferentialBase", () => {
  it.effect("turns MacUpdater's copy into a hard link and takes the pending block map", () =>
    withCache((cacheDir, fileSystem) =>
      Effect.gen(function* () {
        const download = join(cacheDir, "pending", "Persi-1.0.2-arm64.zip");
        yield* fileSystem.writeFileString(download, "new zip");
        yield* fileSystem.writeFileString(join(cacheDir, "update.zip"), "new zip");
        yield* fileSystem.writeFile(join(cacheDir, "pending", "current.blockmap"), blockmapFor(7));
        yield* shareMacDifferentialBase(fileSystem, join, cacheDir, {
          file: download,
          version: "1.0.2",
        });
        const baseStat = yield* fileSystem.stat(join(cacheDir, "update.zip"));
        assert.deepEqual(baseStat.ino, (yield* fileSystem.stat(download)).ino);
        assert.equal(
          blockmapFileSize(yield* fileSystem.readFile(join(cacheDir, "current.blockmap"))),
          7,
        );
        assert.deepEqual(
          JSON.parse(yield* fileSystem.readFileString(join(cacheDir, "update-base.json"))),
          { version: "1.0.2" },
        );
        // A second event for the same download (a restage) changes nothing.
        yield* shareMacDifferentialBase(fileSystem, join, cacheDir, {
          file: download,
          version: "1.0.2",
        });
        assert.deepEqual((yield* fileSystem.stat(download)).nlink, Option.some(2));
      }),
    ),
  );

  it.effect("drops a stale block map after a full download, and leaves a missing base alone", () =>
    withCache((cacheDir, fileSystem) =>
      Effect.gen(function* () {
        const download = join(cacheDir, "pending", "Persi-1.0.2-arm64.zip");
        yield* fileSystem.writeFileString(download, "new zip");
        yield* fileSystem.writeFile(join(cacheDir, "current.blockmap"), blockmapFor(3));
        yield* shareMacDifferentialBase(fileSystem, join, cacheDir, {
          file: download,
          version: "1.0.2",
        });
        // No base: MacUpdater's copy failed or differential downloads are off.
        assert.isFalse(yield* fileSystem.exists(join(cacheDir, "update.zip")));
        assert.isTrue(yield* fileSystem.exists(join(cacheDir, "current.blockmap")));
        yield* fileSystem.writeFileString(join(cacheDir, "update.zip"), "new zip");
        yield* shareMacDifferentialBase(fileSystem, join, cacheDir, {
          file: download,
          version: "1.0.2",
        });
        assert.isFalse(yield* fileSystem.exists(join(cacheDir, "current.blockmap")));
      }),
    ),
  );
});
