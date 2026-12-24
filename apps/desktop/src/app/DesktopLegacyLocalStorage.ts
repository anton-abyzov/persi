import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";

import { accountLookProfile, accountRole } from "../accounts/accountRole.ts";
import * as ElectronProtocol from "../electron/ElectronProtocol.ts";
import { readChromiumLocalStorage } from "./chromiumLocalStorage.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";

/**
 * Carries the renderer's localStorage (prompt stash, unsent drafts, layout,
 * theme) over from the V1 desktop profile, which V2 replaced with its own
 * profile (`studio-v2`, since renamed `Persi`). The V1 profile is only read, never opened by Chromium,
 * so this works while V1 is still running.
 *
 * `load` runs before the window opens; the preload takes the items once,
 * merges them into the new profile, and calls `complete`, which writes a
 * marker so later launches skip the read. A failed read or merge, or a window
 * that never completes, leaves no marker and retries next launch.
 */
export class DesktopLegacyLocalStorage extends Context.Service<
  DesktopLegacyLocalStorage,
  {
    readonly load: (userDataPath: string) => Effect.Effect<void>;
    readonly take: Effect.Effect<Option.Option<Readonly<Record<string, string>>>>;
    readonly complete: Effect.Effect<void>;
  }
>()("@specweave-studio/desktop/app/DesktopLegacyLocalStorage") {}

/** Theme, type and language keys in the web app's localStorage. */
const LOOK_KEYS = new Set([
  "studio:theme",
  "studio:themes:v1",
  "studio:theme-follow-system",
  "studio:theme-appearance-mode",
  "studio:theme-halves:v1",
  "studio:typography-advanced",
  "specwithcode:locale",
]);

const MARKER_FILE_NAME = "v1-local-storage-imported";
// V1 used "SpecWeave Studio (Alpha)" when that folder existed and "studio" otherwise.
const V1_PROFILE_NAMES = ["SpecWeave Studio (Alpha)", "studio"];

const make = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const items = yield* Ref.make(Option.none<Readonly<Record<string, string>>>());
  const markerPath = yield* Ref.make(Option.none<string>());

  /** Newest file mtime in a directory; appending to a log leaves the directory's own mtime alone. */
  const newestFileMtime = (directory: string) =>
    Effect.gen(function* () {
      let newest = 0;
      for (const name of yield* fs.readDirectory(directory)) {
        const info = yield* fs.stat(path.join(directory, name)).pipe(Effect.option);
        if (Option.isNone(info)) continue;
        const mtime = Option.match(info.value.mtime, {
          onNone: () => 0,
          onSome: (date) => date.getTime(),
        });
        newest = Math.max(newest, mtime);
      }
      return newest;
    }).pipe(Effect.option);

  /** The V1 profile whose Local Storage was written most recently, if any. */
  const findV1LocalStorage = Effect.gen(function* () {
    let newest: { readonly directory: string; readonly mtime: number } | null = null;
    for (const name of V1_PROFILE_NAMES) {
      const directory = path.join(environment.appDataDirectory, name, "Local Storage", "leveldb");
      const mtime = yield* newestFileMtime(directory);
      if (Option.isNone(mtime)) continue;
      if (newest === null || mtime.value > newest.mtime) newest = { directory, mtime: mtime.value };
    }
    return newest?.directory ?? null;
  });

  const writeMarker = Effect.gen(function* () {
    const marker = yield* Ref.get(markerPath);
    if (Option.isNone(marker)) return;
    yield* fs
      .writeFileString(marker.value, "")
      .pipe(
        Effect.catch((error) =>
          Effect.logWarning("Could not record the V1 Local Storage import", error),
        ),
      );
  });

  const load = Effect.fn("desktop.legacyLocalStorage.load")(function* (userDataPath: string) {
    // Development already shares its profile between versions.
    if (environment.isDevelopment) return;
    const marker = path.join(userDataPath, MARKER_FILE_NAME);
    if (yield* fs.exists(marker).pipe(Effect.orElseSucceed(() => true))) return;
    yield* Ref.set(markerPath, Option.some(marker));
    // An extra account starts with the look and language of the account it was added from,
    // and with nothing else of it.
    const directory =
      accountRole.role === "child"
        ? accountLookProfile === null
          ? null
          : path.join(accountLookProfile, "Local Storage", "leveldb")
        : yield* findV1LocalStorage;
    if (directory === null) return yield* writeMarker;
    const origin = ElectronProtocol.getDesktopUrl(false).replace(/\/$/, "");
    const read = yield* readChromiumLocalStorage(directory, origin).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.tapError((error) =>
        Effect.logWarning("Could not read V1 Local Storage; will retry next launch", error),
      ),
      Effect.option,
    );
    if (Option.isNone(read)) return;
    const entries =
      accountRole.role === "child"
        ? [...read.value].filter(([key]) => LOOK_KEYS.has(key))
        : [...read.value];
    yield* Effect.logInfo("Local Storage of an earlier profile ready to import", {
      directory,
      keys: entries.length,
    });
    yield* Ref.set(items, Option.some(Object.fromEntries(entries)));
  });

  return DesktopLegacyLocalStorage.of({
    load,
    // Taking clears the items, so a reload before `complete` cannot merge twice.
    take: Ref.getAndSet(items, Option.none()),
    complete: writeMarker,
  });
});

export const layer = Layer.effect(DesktopLegacyLocalStorage, make);
