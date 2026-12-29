import * as NodeZlib from "node:zlib";

import type { DesktopRuntimeInfo } from "@specweave-studio/contracts";

import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as DesktopObservability from "../app/DesktopObservability.ts";
import {
  MAC_DIFFERENTIAL_BASE_FILE,
  readPendingAppDownload,
  removeInstalledAppDownload,
} from "./pendingAppUpdate.ts";

/**
 * Differential update downloads on macOS keep one base zip in electron-updater's cache.
 *
 * MacUpdater (electron-updater 6.8.9) builds a new zip from <cache>/update.zip plus the blocks
 * that changed, and copies every finished download over update.zip. A missing base, a missing
 * block map or a checksum mismatch ends in a full download. Here the copy is turned into a hard
 * link to the download, so the base costs no disk while the download is pending, and stays as the
 * one zip left once the installed release's download is removed (pendingAppUpdate.ts).
 *
 * The `macDifferentialUpdates` desktop setting turns it off: full downloads and no base, as
 * before.
 */

export { MAC_DIFFERENTIAL_BASE_FILE };
/** The base's block map, which electron-updater copies from pending/ after each download. */
export const MAC_DIFFERENTIAL_BLOCKMAP_FILE = "current.blockmap";
/** Which release the base is, written here: electron-updater keeps no record of it. */
export const MAC_DIFFERENTIAL_BASE_INFO_FILE = "update-base.json";

const { logInfo, logWarning } = DesktopObservability.makeComponentLogger("desktop-updater");

export interface DifferentialDownloadInput {
  readonly platform: NodeJS.Platform;
  /** An Intel build on an Apple silicon (or arm64) host: its next download is another arch. */
  readonly intelBuildOnArm64Host: boolean;
  /** The macDifferentialUpdates desktop setting. */
  readonly macDifferentialUpdates: boolean;
}

/** An Intel build on an arm64 host: its next download is the arm64 build, another file. */
export function isArm64HostRunningIntelBuild(runtimeInfo: DesktopRuntimeInfo): boolean {
  return runtimeInfo.hostArch === "arm64" && runtimeInfo.appArch === "x64";
}

/** The value for electron-updater's disableDifferentialDownload. */
export function differentialDownloadDisabled(input: DifferentialDownloadInput): boolean {
  if (input.intelBuildOnArm64Host) return true;
  return input.platform === "darwin" && !input.macDifferentialUpdates;
}

/** Whether MacUpdater's base zip is kept: macOS with differential downloads on. */
export function keepsMacDifferentialBase(input: DifferentialDownloadInput): boolean {
  return input.platform === "darwin" && !differentialDownloadDisabled(input);
}

/** The download an update-downloaded event names: its file and release. */
export function downloadedFileOf(raw: unknown): { file: string; version: string } | null {
  if (typeof raw !== "object" || raw === null) return null;
  const { downloadedFile, version } = raw as Record<string, unknown>;
  return typeof downloadedFile === "string" && typeof version === "string"
    ? { file: downloadedFile, version }
    : null;
}

/** The size of the file a gzip block map describes, or null when it cannot be read. */
export function blockmapFileSize(data: Uint8Array): number | null {
  try {
    const parsed = JSON.parse(NodeZlib.gunzipSync(data).toString("utf8")) as {
      files?: ReadonlyArray<{ offset?: unknown; sizes?: unknown }>;
    };
    // electron-updater reads only the first file of a block map.
    const file = parsed.files?.[0];
    if (file === undefined || !Array.isArray(file.sizes)) return null;
    let total = typeof file.offset === "number" ? file.offset : 0;
    for (const size of file.sizes) {
      if (typeof size !== "number" || !Number.isFinite(size) || size < 0) return null;
      total += size;
    }
    return total;
  } catch {
    return null;
  }
}

const paths = (join: (...parts: ReadonlyArray<string>) => string, cacheDir: string) => ({
  base: join(cacheDir, MAC_DIFFERENTIAL_BASE_FILE),
  blockmap: join(cacheDir, MAC_DIFFERENTIAL_BLOCKMAP_FILE),
  info: join(cacheDir, MAC_DIFFERENTIAL_BASE_INFO_FILE),
  pendingDir: join(cacheDir, "pending"),
});

const removeAll = (fileSystem: FileSystem.FileSystem, files: ReadonlyArray<string>) =>
  Effect.forEach(files, (file) => fileSystem.remove(file, { force: true }), { discard: true });

const BaseInfoJson = Schema.fromJsonString(Schema.Struct({ version: Schema.String }));
const decodeBaseInfo = Schema.decodeUnknownOption(BaseInfoJson);
const encodeBaseInfo = Schema.encodeSync(BaseInfoJson);

const readBaseVersion = (fileSystem: FileSystem.FileSystem, infoPath: string) =>
  fileSystem.readFileString(infoPath, "utf-8").pipe(
    Effect.map((raw) => Option.getOrNull(Option.map(decodeBaseInfo(raw), (info) => info.version))),
    Effect.orElseSucceed(() => null),
  );

/**
 * Before a download: drops a base that would only cost a failed differential attempt, so the
 * download goes straight to a full one. With `keep` false, drops the base whatever it is.
 *
 * - A block map that describes a file of another size than the base: one of them is stale.
 * - No block map: MacUpdater then fetches the running release's from the feed, which fits only
 *   that release's zip. The base stays when it is the running release. At startup it also stays
 *   when it is the download still waiting for its install (a full download leaves no block map),
 *   which it serves once installed. Before a newer download that base goes: the feed's block map
 *   would not fit it, and the failed attempt would cost about a quarter of the zip on top.
 *
 * A failure is logged, never raised.
 */
export const prepareMacDifferentialBase = (
  fileSystem: FileSystem.FileSystem,
  join: (...parts: ReadonlyArray<string>) => string,
  cacheDir: string | null,
  options: {
    readonly keep: boolean;
    readonly runningVersion: string;
    /** True right before a download, false at startup. */
    readonly beforeDownload: boolean;
  },
): Effect.Effect<void> =>
  Effect.gen(function* () {
    if (cacheDir === null) return;
    const { base, blockmap, info, pendingDir } = paths(join, cacheDir);
    const baseSize = yield* fileSystem.stat(base).pipe(
      Effect.map((stat) => Number(stat.size)),
      Effect.option,
    );
    if (!options.keep) {
      yield* removeAll(fileSystem, [base, blockmap, info]);
      if (Option.isSome(baseSize)) yield* logInfo("removed the differential update base");
      return;
    }
    if (Option.isNone(baseSize)) {
      yield* removeAll(fileSystem, [blockmap, info]);
      return;
    }
    const mapped = yield* fileSystem.readFile(blockmap).pipe(
      Effect.map(blockmapFileSize),
      Effect.orElseSucceed(() => null),
    );
    if (mapped !== null) {
      if (mapped === baseSize.value) return;
      yield* removeAll(fileSystem, [base, blockmap, info]);
      yield* logInfo("removed a differential update base its block map does not describe", {
        baseSize: baseSize.value,
        blockmapSize: mapped,
      });
      return;
    }
    const baseVersion = yield* readBaseVersion(fileSystem, info);
    const waiting = yield* readPendingAppDownload(fileSystem, join, pendingDir);
    const serves =
      baseVersion === options.runningVersion ||
      (!options.beforeDownload && baseVersion === waiting?.version);
    if (baseVersion !== null && serves) {
      // Unreadable block maps are skipped by MacUpdater too; it then fetches the running one's.
      yield* fileSystem.remove(blockmap, { force: true });
      return;
    }
    yield* removeAll(fileSystem, [base, blockmap, info]);
    yield* logInfo("removed a differential update base without its block map", {
      baseVersion,
      runningVersion: options.runningVersion,
    });
  }).pipe(
    Effect.catch((error) =>
      logWarning("Could not check the differential update base.", { errorTag: error._tag }),
    ),
    Effect.withSpan("desktop.updates.prepareMacDifferentialBase"),
  );

/**
 * After a download: makes the base MacUpdater just copied a hard link to the download, gives it
 * its block map and records its release. Does nothing when MacUpdater left no base (its copy
 * failed, or differential downloads are off) or the file is not in its pending folder.
 * A failure is logged, never raised; the copy then stays.
 */
export const shareMacDifferentialBase = (
  fileSystem: FileSystem.FileSystem,
  join: (...parts: ReadonlyArray<string>) => string,
  cacheDir: string | null,
  download: { readonly file: string; readonly version: string },
): Effect.Effect<void> =>
  Effect.gen(function* () {
    if (cacheDir === null) return;
    const { base, blockmap, info, pendingDir } = paths(join, cacheDir);
    const name = download.file.split(/[\\/]/).at(-1) ?? "";
    if (name.length === 0 || join(pendingDir, name) !== download.file) return;
    if (!(yield* fileSystem.exists(base))) return;
    const [baseStat, downloadStat] = yield* Effect.all([
      fileSystem.stat(base),
      fileSystem.stat(download.file),
    ]);
    const sameFile =
      Option.isSome(baseStat.ino) &&
      Option.isSome(downloadStat.ino) &&
      baseStat.ino.value === downloadStat.ino.value &&
      baseStat.dev === downloadStat.dev;
    if (!sameFile) {
      const linkPath = `${base}.link`;
      yield* fileSystem.remove(linkPath, { force: true });
      yield* fileSystem.link(download.file, linkPath).pipe(
        Effect.andThen(fileSystem.rename(linkPath, base)),
        Effect.tapError(() => fileSystem.remove(linkPath, { force: true }).pipe(Effect.ignore)),
      );
    }
    // electron-updater copies the same block map later, after Squirrel.Mac took the download;
    // a full download has none, and then the old one no longer fits.
    const pendingBlockmap = join(pendingDir, MAC_DIFFERENTIAL_BLOCKMAP_FILE);
    if (yield* fileSystem.exists(pendingBlockmap)) {
      yield* fileSystem.copyFile(pendingBlockmap, blockmap);
    } else {
      yield* fileSystem.remove(blockmap, { force: true });
    }
    yield* fileSystem.writeFileString(info, encodeBaseInfo({ version: download.version }));
  }).pipe(
    Effect.catch((error) =>
      logWarning("Could not keep the download as the differential update base.", {
        errorTag: error._tag,
      }),
    ),
    Effect.withSpan("desktop.updates.shareMacDifferentialBase"),
  );

/** What DesktopUpdates needs: the updater flag and the base around each download. */
export function makeDifferentialDownloads(deps: {
  readonly fileSystem: FileSystem.FileSystem;
  readonly join: (...parts: ReadonlyArray<string>) => string;
  readonly platform: NodeJS.Platform;
  readonly runtimeInfo: DesktopRuntimeInfo;
  readonly runningVersion: string;
  /** The setting, read each time so a change applies to the next download. */
  readonly macDifferentialUpdates: Effect.Effect<boolean>;
  readonly cacheDir: Effect.Effect<string | null>;
  readonly setDisableDifferentialDownload: (value: boolean) => Effect.Effect<void>;
}) {
  const input = deps.macDifferentialUpdates.pipe(
    Effect.map((macDifferentialUpdates): DifferentialDownloadInput => ({
      platform: deps.platform,
      intelBuildOnArm64Host: isArm64HostRunningIntelBuild(deps.runtimeInfo),
      macDifferentialUpdates,
    })),
  );
  const keepsBase = input.pipe(Effect.map(keepsMacDifferentialBase));
  const prepareBase = (beforeDownload: boolean) =>
    Effect.gen(function* () {
      if (deps.platform !== "darwin") return;
      yield* prepareMacDifferentialBase(deps.fileSystem, deps.join, yield* deps.cacheDir, {
        keep: yield* keepsBase,
        runningVersion: deps.runningVersion,
        beforeDownload,
      });
    });
  return {
    keepsBase,
    /**
     * At startup, once the app runs the downloaded release: removes that download and keeps the
     * base when differential downloads are on (pendingAppUpdate.removeInstalledAppDownload).
     */
    removeInstalledDownload: Effect.gen(function* () {
      const cacheDir = yield* deps.cacheDir;
      const keepBase = yield* keepsBase;
      yield* removeInstalledAppDownload(
        deps.fileSystem,
        deps.join,
        cacheDir,
        deps.runningVersion,
        keepBase,
      );
      yield* prepareBase(false);
    }),
    /**
     * At startup, and before the waiting download is fetched again from the cache to stage it:
     * its base stays, so MacUpdater does not copy the whole zip a second time.
     */
    applyKeepingWaiting: Effect.gen(function* () {
      yield* prepareBase(false);
      yield* deps.setDisableDifferentialDownload(differentialDownloadDisabled(yield* input));
    }),
    /** Before each download. */
    apply: Effect.gen(function* () {
      yield* prepareBase(true);
      yield* deps.setDisableDifferentialDownload(differentialDownloadDisabled(yield* input));
    }),
    /** On electron-updater's update-downloaded. */
    afterDownload: (raw: unknown) =>
      Effect.gen(function* () {
        const download = downloadedFileOf(raw);
        if (download === null) return;
        if (!(yield* keepsBase)) {
          // The setting went off during the download: MacUpdater's copy must not stay.
          yield* prepareBase(true);
          return;
        }
        yield* shareMacDifferentialBase(deps.fileSystem, deps.join, yield* deps.cacheDir, download);
      }),
  };
}
