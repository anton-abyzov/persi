// @effect-diagnostics globalTimers:off -- The hard stop must run outside the fibers it ends.
/**
 * Ends an extra account's server together with the app process that started it (2005).
 * The main account's server may outlive a crashed app, which attaches to it again. An extra
 * account's must not: its restarted app starts a new server on the same database.
 *
 * @module accountParentWatch
 */
import { HostProcessPlatform } from "@specweave-studio/shared/hostProcess";
import * as Effect from "effect/Effect";

import { isExtraAccountHome } from "./accountHome.ts";

const POLL_MS = 1_000;
/**
 * Read when the server's code loads, before its config: an app that dies while the server
 * starts has already left this process to another parent by the time the watch begins.
 */
const PARENT_AT_LOAD = process.ppid;
/** A shutdown that hangs would keep the database from the account's next server. */
const HARD_EXIT_MS = 10_000;

export interface ParentProbe {
  readonly parentPid: () => number;
  readonly isAlive: (pid: number) => boolean;
}

const liveProbe: ParentProbe = {
  parentPid: () => process.ppid,
  isAlive: (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "EPERM";
    }
  },
};

/** Whether the process that started this one, `parent`, is gone. */
export const parentIsGone = (
  parent: number,
  platform: NodeJS.Platform,
  probe: ParentProbe,
): boolean =>
  // Windows keeps reporting the old parent id; elsewhere an orphan gets a new parent. The app
  // is never init, so a parent of 1 means it was gone before the watch began.
  platform === "win32" ? !probe.isAlive(parent) : parent === 1 || probe.parentPid() !== parent;

export const endsWithItsApp = (config: { readonly mode: string; readonly baseDir: string }) =>
  config.mode === "desktop" && isExtraAccountHome(config.baseDir);

/** Runs `server` until it ends or, for an extra account, until its app process is gone. */
export const untilAppIsGone = <A, E, R>(
  server: Effect.Effect<A, E, R>,
  config: { readonly mode: string; readonly baseDir: string },
  options: {
    readonly probe?: ParentProbe;
    readonly pollMs?: number;
    readonly onGone?: () => void;
  } = {},
): Effect.Effect<A | void, E, R> => {
  if (!endsWithItsApp(config)) return server;
  const probe = options.probe ?? liveProbe;
  const onGone =
    options.onGone ?? (() => void setTimeout(() => process.exit(1), HARD_EXIT_MS).unref());
  return Effect.gen(function* () {
    const platform = yield* HostProcessPlatform;
    const parent = options.probe === undefined ? PARENT_AT_LOAD : probe.parentPid();
    const gone = Effect.sleep(options.pollMs ?? POLL_MS).pipe(
      Effect.repeat({ until: () => parentIsGone(parent, platform, probe) }),
      Effect.andThen(Effect.logWarning("the account's app process is gone; stopping its server")),
      Effect.andThen(Effect.sync(onGone)),
    );
    return yield* Effect.raceFirst(server, gone);
  });
};
