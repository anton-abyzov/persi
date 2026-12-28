/**
 * ModsWatcher - tells clients when this machine's mods changed, so they list
 * them again without a reload.
 *
 * It watches only the folders it is given (the machine's mods folder to start
 * with, then each project's `.specweave/mods`), never a project tree. Two kinds of change reach it: files in a
 * watched folder, grouped because one save is several events, and `notify`
 * for changes no watched folder holds, such as an approval.
 *
 * @module ModsWatcher
 */
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as ServerConfig from "../config.ts";

/**
 * One save writes several events; clients re-list once per window. The window
 * opens at the first event and always closes, so writes that never pause are
 * still reported.
 */
export const MODS_WATCH_WINDOW = Duration.millis(150);
/** Events one window holds before it is reported early. */
const MODS_WATCH_WINDOW_EVENTS = 4096;
/** How long before a folder that could not be watched is tried again. */
const REATTACH_AFTER = Duration.seconds(5);

/** A folder to follow, and whether it may be watched right now. */
export interface FollowedFolder {
  readonly path: string;
  readonly usable: () => boolean;
}

export class ModsWatcher extends Context.Service<
  ModsWatcher,
  {
    /** The change count now, then each new count. A new value means "list again". */
    readonly changes: Stream.Stream<number>;
    /** Reports a change no watched folder holds. */
    readonly notify: Effect.Effect<void>;
    /**
     * Also watches this folder, and everything inside it, for as long as the
     * service runs. The folder is created when missing. Watching a folder
     * twice changes nothing.
     */
    readonly watch: (folder: string) => Effect.Effect<void>;
    /**
     * Sets the folders that are followed without ever being made: a folder in
     * a project's repository is the project's to make. A folder left out is
     * no longer watched, and nothing of it stays behind.
     *
     * A folder is watched only while its `usable` says so. That is asked
     * before each watch starts and again every few seconds while one runs, so
     * a folder replaced by a link or a file is let go of. Becoming usable and
     * ceasing to be both count as a change.
     */
    readonly sync: (folders: ReadonlyArray<FollowedFolder>) => Effect.Effect<void>;
  }
>()("specweave-studio/mods/ModsWatcher") {}

export const make = Effect.fn("ModsWatcher.make")(function* (
  initialFolders: ReadonlyArray<string>,
  options?: { readonly lookAgainAfter?: Duration.Input },
) {
  const lookAgainAfter = options?.lookAgainAfter ?? REATTACH_AFTER;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const count = yield* SubscriptionRef.make(0);
  const watched = yield* Ref.make<ReadonlySet<string>>(new Set());
  /** Folders followed through `sync`, each with the scope its watch lives in. */
  const followed = yield* Ref.make<ReadonlyMap<string, Scope.Closeable>>(new Map());
  const syncing = yield* Semaphore.make(1);
  const watcherScope = yield* Scope.make("sequential");
  yield* Effect.addFinalizer(() => Scope.close(watcherScope, Exit.void));

  const notify = SubscriptionRef.update(count, (current) => current + 1);

  /** Follows one folder until the service stops; a lost watch is attached again. */
  const follow = (folder: string) =>
    Effect.gen(function* () {
      yield* fs.makeDirectory(folder, { recursive: true, mode: 0o700 }).pipe(Effect.ignore);
      yield* Stream.runForEach(
        fs
          .watch(folder, { recursive: true })
          .pipe(Stream.groupedWithin(MODS_WATCH_WINDOW_EVENTS, MODS_WATCH_WINDOW)),
        () => notify,
      );
    }).pipe(
      Effect.ignoreCause({ log: true }),
      Effect.andThen(Effect.sleep(lookAgainAfter)),
      Effect.forever,
    );

  /**
   * Follows a folder this service must not create. Nothing is watched while
   * it is not usable; clients list again when that changes either way.
   */
  const followExisting = (folder: string, usable: () => boolean) =>
    Effect.gen(function* () {
      const seen = yield* Ref.make(false);
      const look = Effect.sync(() => {
        try {
          return usable();
        } catch {
          return false;
        }
      });
      // Reported once per change, never on every look.
      const report = (present: boolean) =>
        Ref.getAndSet(seen, present).pipe(
          Effect.flatMap((before) => (before === present ? Effect.void : notify)),
        );
      const untilUnusable = Effect.gen(function* () {
        while (true) {
          yield* Effect.sleep(lookAgainAfter);
          if (!(yield* look)) return;
        }
      });
      return yield* Effect.gen(function* () {
        const present = yield* look;
        yield* report(present);
        if (!present) return;
        // The watch ends when the folder stops being one: a link put in its
        // place would otherwise be watched through, outside the project.
        yield* Effect.raceFirst(
          Stream.runForEach(
            fs
              .watch(folder, { recursive: true })
              .pipe(Stream.groupedWithin(MODS_WATCH_WINDOW_EVENTS, MODS_WATCH_WINDOW)),
            () => notify,
          ),
          untilUnusable,
        );
        yield* report(yield* look);
      }).pipe(
        Effect.ignoreCause({ log: true }),
        Effect.andThen(Effect.sleep(lookAgainAfter)),
        Effect.forever,
      );
    });

  const watch = (folder: string) =>
    Effect.gen(function* () {
      const resolved = path.resolve(folder);
      const isNew = yield* Ref.modify(watched, (current) =>
        current.has(resolved)
          ? ([false, current] as const)
          : ([true, new Set([...current, resolved])] as const),
      );
      if (!isNew) return;
      // Made here, not in the watch loop, so the caller can write into it at once.
      yield* fs.makeDirectory(resolved, { recursive: true, mode: 0o700 }).pipe(Effect.ignore);
      yield* follow(resolved).pipe(Effect.forkIn(watcherScope));
    });

  const sync = (folders: ReadonlyArray<FollowedFolder>) =>
    syncing.withPermits(1)(
      // Not cut short part way: a caller interrupted in the middle would leave
      // watches running that the record below does not hold, and the next
      // sync would start them a second time. Nothing in here waits.
      Effect.uninterruptible(
        Effect.gen(function* () {
          const wanted = new Map(
            folders.map((folder) => [path.resolve(folder.path), folder.usable]),
          );
          const current = yield* Ref.get(followed);
          const next = new Map(current);
          for (const [folder, scope] of current) {
            if (wanted.has(folder)) continue;
            next.delete(folder);
            // Ends the watch and its fiber.
            yield* Scope.close(scope, Exit.void);
          }
          for (const [folder, usable] of wanted) {
            if (current.has(folder)) continue;
            const scope = yield* Scope.fork(watcherScope);
            yield* followExisting(folder, usable).pipe(Effect.forkIn(scope));
            next.set(folder, scope);
          }
          yield* Ref.set(followed, next);
        }),
      ),
    );

  yield* Effect.forEach(initialFolders, (folder) => watch(folder), { discard: true });

  return ModsWatcher.of({ changes: SubscriptionRef.changes(count), notify, watch, sync });
});

/** Watches the machine's own mods folder; later callers add more with `watch`. */
export const layer = Layer.effect(
  ModsWatcher,
  Effect.gen(function* () {
    const { modsDir } = yield* ServerConfig.ServerConfig;
    return yield* make([modsDir]);
  }),
);

/** For callers that list mods once and never follow them, such as the CLI and tests. */
export const layerSilent = Layer.succeed(
  ModsWatcher,
  ModsWatcher.of({
    changes: Stream.empty,
    notify: Effect.void,
    watch: () => Effect.void,
    sync: () => Effect.void,
  }),
);
