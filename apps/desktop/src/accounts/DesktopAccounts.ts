// @effect-diagnostics nodeBuiltinImport:off globalTimers:off -- Owns child processes, their pipe and a small timer around window events.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";

import type {
  DesktopAccountClaimResult,
  DesktopAccountProfile,
  DesktopAccountsState,
  DesktopAccountSwitchResult,
} from "@specweave-studio/contracts";
import { accountHome } from "@specweave-studio/shared/accountHomes";
import * as NetService from "@specweave-studio/shared/Net";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Electron from "electron";

import { clerkTokenFilePath } from "../app/DesktopClerkTokenStorage.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import { makeComponentLogger } from "../app/DesktopObservability.ts";
import * as DesktopState from "../app/DesktopState.ts";
import * as DesktopLocalService from "../backend/DesktopLocalService.ts";
import {
  isProcessAlive,
  parseServerRuntimeState,
  reservedServicePorts,
} from "../backend/localServiceAttach.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import { ACCOUNTS_SIGN_OUT_CHANNEL, ACCOUNTS_STATE_CHANNEL } from "../ipc/channels.ts";
import * as DesktopWindow from "../window/DesktopWindow.ts";
import { AccountChild } from "./AccountChild.ts";
import { accountChildEnv } from "./accountChildMode.ts";
import { othersMayStart, waitForAccountServerGone } from "./accountServerChecks.ts";
import { AccountHub, type AccountProcess } from "./AccountHub.ts";
import { readEnvironmentId, writeAccountMachineSeed } from "./accountMachineSeed.ts";
import { makeAccountProcessOutput, type AccountProcessOutput } from "./accountProcessOutput.ts";
import { loadAccountEntries, saveAccountEntries } from "./accountListFile.ts";
import {
  accountWindowsShown,
  connectAccountWindows,
  isExtraAccount,
  isOwnQuit,
} from "./accountRole.ts";
import { makeAccountWindows, readPlacement } from "./accountWindows.ts";
import type { AccountRequest, AccountResponse, ChildMessage } from "./hubProtocol.ts";

const { logInfo, logWarning } = makeComponentLogger("desktop-accounts");

/** How long another account's start waits for startup to find the main account's server. */
const SERVER_KNOWN_WAIT_MS = 15_000;
/** How long an exit waits for the rest of the process's error output. */
const STDERR_DRAIN_MS = 500;

/** A hold on new work in this process's own server, for an update that waits for idle. */
export interface AccountIdleHold {
  readonly hold: () => Promise<boolean>;
  readonly release: () => void;
}

/**
 * The accounts side by side, seen from this process: the hub (the main account's app) runs
 * the others, an extra account asks the hub. See docs/internals/accounts.md.
 */
export class DesktopAccounts extends Context.Service<
  DesktopAccounts,
  {
    /** Loads the list and, in the hub, opens the account last used and starts the others. */
    readonly start: Effect.Effect<void>;
    /**
     * Startup has decided on the main account's server: attached to a running one, started
     * its own, or none. Until then no other account starts, so none runs beside an older
     * background service the app is about to attach to.
     */
    readonly localServerKnown: Effect.Effect<void>;
    readonly state: Effect.Effect<DesktopAccountsState>;
    readonly onState: (listener: (state: DesktopAccountsState) => void) => void;
    readonly switchTo: (accountId: string) => Effect.Effect<DesktopAccountSwitchResult>;
    readonly add: Effect.Effect<DesktopAccountSwitchResult>;
    readonly claim: (
      profile: DesktopAccountProfile,
      previousOwner: string | null,
    ) => Effect.Effect<DesktopAccountClaimResult>;
    readonly signedOut: Effect.Effect<void>;
    readonly remove: (accountId: string) => Effect.Effect<void>;
    readonly signOutAll: Effect.Effect<void>;
    /** Whether a sign-out was asked of this account and has not happened yet. */
    readonly signOutPending: Effect.Effect<boolean>;
    /**
     * The Dock, a second launch or the tray asked for the app. True when another account is
     * the one on screen and was brought forward; the caller then does nothing.
     */
    readonly revealOther: Effect.Effect<boolean>;
    /** Whether another account's process runs, so the app must outlive its own windows. */
    readonly othersRunning: () => boolean;
    /** Passes a link on when it belongs to another account's window. */
    readonly routeLink: (url: string, kind: "sign-in" | "other") => boolean;
    readonly setWaitingForLink: (waiting: boolean) => void;
    readonly setUnread: (count: number) => void;
    readonly registerIdleHold: (hold: AccountIdleHold) => void;
    readonly holdOthersIdle: Effect.Effect<boolean>;
    readonly releaseOthersIdle: Effect.Effect<void>;
    /**
     * In an extra account a quit the person asked for is the whole app's: true when the hub was
     * asked to quit. One of the process's own (`markOwnQuit`) ends this account only.
     */
    readonly quitThroughHub: () => boolean;
    /** Off macOS: the last window closed. True when the hub keeps the app in the tray. */
    readonly reportWindowsClosed: () => boolean;
    /** Runs when an extra account on screen closed its last window. */
    readonly onOthersWindowsClosed: (listener: () => void) => void;
  }
>()("@specweave-studio/desktop/accounts/DesktopAccounts") {}

/** What a second process needs of this one's command line: no links, files or fixed ports. */
export function accountProcessArguments(
  argv: ReadonlyArray<string>,
  isPackaged: boolean,
): ReadonlyArray<string> {
  const app = isPackaged ? [] : argv.slice(1, 2);
  const flags = argv
    .slice(1 + app.length)
    .filter((argument) => argument.startsWith("--") && !argument.startsWith("--user-data-dir"))
    .map((argument) =>
      argument.startsWith("--remote-debugging-port") ? "--remote-debugging-port=0" : argument,
    );
  return [...app, ...flags];
}

const make = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const electronWindow = yield* ElectronWindow.ElectronWindow;
  const desktopWindow = yield* DesktopWindow.DesktopWindow;
  const desktopState = yield* DesktopState.DesktopState;
  const net = yield* NetService.NetService;
  const localService = yield* DesktopLocalService.DesktopLocalService;
  const context = yield* Effect.context<never>();
  const runSync = Effect.runSyncWith(context);
  const runPromise = Effect.runPromiseWith(context);
  // Inside a span of its own, so the line reaches desktop.trace.ndjson: the trace logger
  // drops a log with no span, and the layer's own span ended long ago.
  const log = (
    message: string,
    details: Readonly<Record<string, unknown>> = {},
    level?: "warning",
  ) =>
    void runPromise(
      (level === "warning" ? logWarning : logInfo)(message, { ...details }).pipe(
        Effect.withSpan("desktop.accounts.process", {
          attributes: { account: details["account"] ?? null },
        }),
      ),
    );

  let idleHold: AccountIdleHold | null = null;
  let signOutPending = false;
  let windowsClosedListener: () => void = () => undefined;

  const windows = makeAccountWindows({
    platform: environment.platform,
    appWindows: () => runSync(electronWindow.appWindows),
    ensureMain: () =>
      runPromise(
        Effect.gen(function* () {
          const existing = yield* electronWindow.main;
          if (Option.isSome(existing)) return existing.value;
          yield* desktopWindow.activate;
          return Option.getOrNull(yield* electronWindow.main);
        }),
      ),
  });
  const stateListeners: Array<(state: DesktopAccountsState) => void> = [];
  const publish = (state: DesktopAccountsState) => {
    for (const listener of stateListeners) listener(state);
    void runPromise(electronWindow.sendAll(ACCOUNTS_STATE_CHANNEL, state).pipe(Effect.ignoreCause));
  };
  /** True when a window was asked to sign out. */
  const signOut = (): Promise<boolean> => {
    signOutPending = true;
    return runPromise(
      Effect.gen(function* () {
        // One window signs the account out; without one, the next to open does.
        const main = yield* electronWindow.main;
        const [first] = yield* electronWindow.appWindows;
        const target = Option.getOrUndefined(main) ?? first;
        if (target === undefined) return false;
        target.webContents.send(ACCOUNTS_SIGN_OUT_CHANNEL);
        return true;
      }).pipe(Effect.catchCause(() => Effect.succeed(false))),
    );
  };

  let markServerKnown: () => void = () => undefined;
  const serverKnown = new Promise<void>((resolve) => (markServerKnown = resolve));
  const shared = {
    localServerKnown: Effect.sync(() => markServerKnown()),
    onState: (listener: (state: DesktopAccountsState) => void) =>
      void stateListeners.push(listener),
    signOutPending: Effect.sync(() => signOutPending),
    registerIdleHold: (hold: AccountIdleHold) => {
      idleHold = hold;
    },
    onOthersWindowsClosed: (listener: () => void) => {
      windowsClosedListener = listener;
    },
  };
  const switched = (response: AccountResponse | null): DesktopAccountSwitchResult =>
    response?._tag === "switched" ? response.result : "failed";
  // Without the hub's answer nothing may use the sign-in.
  const claimed = (response: AccountResponse | null): DesktopAccountClaimResult =>
    response?._tag === "claimed" ? response.result : { status: "separate" };
  const requests = (send: (request: AccountRequest) => Promise<AccountResponse | null>) => ({
    switchTo: (accountId: string) =>
      Effect.promise(() => send({ _tag: "switch", accountId })).pipe(Effect.map(switched)),
    add: Effect.promise(() => send({ _tag: "add" })).pipe(Effect.map(switched)),
    claim: (profile: DesktopAccountProfile, previousOwner: string | null) =>
      Effect.promise(() => send({ _tag: "claim", profile, previousOwner })).pipe(
        Effect.map(claimed),
        Effect.tap((result) =>
          Effect.sync(() => {
            if (result.status === "ok") signOutPending = false;
          }),
        ),
      ),
    signedOut: Effect.promise(() => {
      signOutPending = false;
      return send({ _tag: "signed-out" });
    }).pipe(Effect.asVoid),
    remove: (accountId: string) =>
      Effect.promise(() => send({ _tag: "remove", accountId })).pipe(Effect.asVoid),
    signOutAll: Effect.promise(() => send({ _tag: "sign-out-all" })).pipe(Effect.asVoid),
  });

  if (isExtraAccount) {
    const tell = (message: ChildMessage) => {
      process.send?.(message);
    };
    const child = new AccountChild({
      pipe: {
        send: tell,
        onMessage: (listener) => void process.on("message", listener),
        onDisconnect: (listener) => void process.on("disconnect", listener),
      },
      own: {
        show: async (placement) => {
          await windows.show(placement);
          await trackPlacement();
        },
        hide: windows.hide,
        publish,
        // The listeners of the system's own links, on every platform.
        openLink: (url) => void Electron.app.emit("open-url", { preventDefault() {} }, url),
        signOut: () =>
          void signOut().then(async (asked) => {
            const kept = await NodeFSP.access(clerkTokenFilePath(environment.stateDir)).then(
              () => true,
              () => false,
            );
            if (!kept) signOutPending = false;
            // No window will say so: none is open, or no sign-in is kept here. The hub waits.
            if (!asked || !kept) await child.request({ _tag: "signed-out" });
          }),
        holdIdle: () => idleHold?.hold() ?? Promise.resolve(false),
        releaseIdle: () => idleHold?.release(),
        quit: () => Electron.app.quit(),
        exit: () => Electron.app.exit(0),
      },
    });
    const tracked = new WeakSet<Electron.BrowserWindow>();
    const trackPlacement = async () => {
      const main = Option.getOrNull(runSync(electronWindow.main));
      if (main === null) return;
      const report = () => {
        if (main.isDestroyed() || !main.isVisible()) return;
        child.tell({ _tag: "placed", placement: readPlacement(main) });
      };
      report();
      if (tracked.has(main)) return;
      tracked.add(main);
      let timer: ReturnType<typeof setTimeout> | undefined;
      const later = () => {
        clearTimeout(timer);
        timer = setTimeout(report, 150);
      };
      for (const event of [
        "move",
        "resize",
        "maximize",
        "unmaximize",
        "enter-full-screen",
        "leave-full-screen",
      ] as const) {
        main.on(event as "resize", later);
      }
    };
    connectAccountWindows({
      requestReveal: () => void child.request({ _tag: "reveal" }),
      mainWindowReady: () => child.tell({ _tag: "ready" }),
    });
    if (!accountWindowsShown()) windows.hide();
    return DesktopAccounts.of({
      ...shared,
      ...requests((request) => child.request(request)),
      start: Effect.void,
      // Before the hub's first word too: this window is an extra account's.
      state: Effect.sync(() => ({ ...child.state, extraAccount: true })),
      revealOther: Effect.succeed(false),
      othersRunning: () => false,
      routeLink: () => false,
      setWaitingForLink: (waiting) => child.tell({ _tag: "waiting-for-link", waiting }),
      setUnread: (count) => child.tell({ _tag: "unread", count }),
      holdOthersIdle: Effect.succeed(true),
      releaseOthersIdle: Effect.void,
      quitThroughHub: () => child.quitThroughHub(isOwnQuit()),
      reportWindowsClosed: () => {
        child.tell({ _tag: "windows-closed" });
        return true;
      },
    });
  }

  const listPath = environment.path.join(environment.stateDir, "accounts.json");
  const outputs = new Map<string, AccountProcessOutput>();
  /** One file per account, so a restart appends to the same one. */
  const outputOf = (id: string) => {
    let output = outputs.get(id);
    if (output === undefined) {
      output = makeAccountProcessOutput({
        filePath: environment.path.join(environment.logDir, `account-${id}.stderr.log`),
        homeDir: NodeOS.homedir(),
      });
      outputs.set(id, output);
    }
    return output;
  };
  const spawn = (input: {
    readonly id: string;
    readonly port: number;
    readonly shown: boolean;
  }): AccountProcess => {
    const child = NodeChildProcess.spawn(
      process.execPath,
      [...accountProcessArguments(process.argv, environment.isPackaged)],
      {
        env: accountChildEnv({
          env: process.env,
          ...input,
          baseDir: environment.baseDir,
          lookProfile: Electron.app.getPath("userData"),
        }) as NodeJS.ProcessEnv,
        stdio: ["ignore", "ignore", "pipe", "ipc"],
      },
    );
    // This process's own stream in the account's file: a late flush or late data of an
    // earlier process never joins this one's lines.
    const output = outputOf(input.id).started(child.pid ?? null);
    // Always read, so a full pipe never blocks the process's own writes.
    child.stderr?.on("data", (chunk: Buffer) => output.write(chunk));
    child.stderr?.on("error", () => undefined);
    return {
      pid: child.pid ?? null,
      errorTail: () => output.tail(),
      send: (message) => {
        // The exit event is what reports a process that is gone.
        if (child.connected) child.send(message, () => undefined);
      },
      onMessage: (listener) => void child.on("message", listener),
      onExit: (listener) => {
        let ended = false;
        const end = (code: number | null, signal: NodeJS.Signals | null) => {
          if (ended) return;
          ended = true;
          listener({ code, signal });
        };
        // Node reports the exit before the pipe is drained, and the last lines are the ones
        // that say why it ended: wait for them, briefly, then write out what is left.
        child.once("exit", (code, signal) => {
          const stderr = child.stderr;
          let drained = false;
          const done = () => {
            if (drained) return;
            drained = true;
            // Nothing more is taken from this process, whatever still holds its pipe open.
            output.close();
            end(code, signal);
          };
          if (stderr === null || stderr.readableEnded || stderr.destroyed) return done();
          const cap = setTimeout(done, STDERR_DRAIN_MS);
          stderr.once("close", () => {
            clearTimeout(cap);
            done();
          });
        });
        // A process that could not start has no exit event.
        child.once("error", (error: NodeJS.ErrnoException) => {
          if (child.pid !== undefined) return;
          log("account process could not start", {
            account: input.id,
            error: error.code ?? "spawn-failed",
          });
          end(null, null);
        });
      },
      kill: () => void child.kill("SIGKILL"),
    };
  };
  const pickPort = (stored: number | null, accounts: ReadonlySet<number>) =>
    runPromise(
      Effect.gen(function* () {
        // An installed service that is stopped right now still comes back on its own port.
        const services = reservedServicePorts(yield* localService.installedServices);
        const free = (port: number) =>
          accounts.has(port) || services.has(port)
            ? Effect.succeed(false)
            : net.isPortAvailableOnLoopback(port);
        if (stored !== null && (yield* free(stored))) return stored;
        for (let attempt = 0; attempt < 20; attempt++) {
          const port = yield* net.reserveLoopbackPort();
          if (yield* free(port)) return port;
        }
        return yield* net.reserveLoopbackPort();
      }),
    );

  /** A killed account process leaves its server a few seconds to stop by itself. */
  const serverGone = (id: string) =>
    waitForAccountServerGone({
      stateDir: environment.path.join(accountHome(environment.baseDir, id), "userdata"),
      join: (...parts) => environment.path.join(...parts),
      readFile: (path) => NodeFSP.readFile(path, "utf8").catch(() => null),
      isProcessAlive: (pid) => isProcessAlive(pid),
      portInUse: async (port) => !(await runPromise(net.isPortAvailableOnLoopback(port))),
    });

  const readRuntime = async (stateDir: string) => {
    const text = await NodeFSP.readFile(
      environment.path.join(stateDir, "server-runtime.json"),
      "utf8",
    ).catch(() => null);
    return text === null ? null : parseServerRuntimeState(text);
  };
  /** Read again on every ask: an updated service writes a new record. */
  const othersAllowed = () =>
    othersMayStart({
      serverKnown,
      waitMs: SERVER_KNOWN_WAIT_MS,
      attachedRuntime: async () => {
        const attached = Option.getOrNull(await runPromise(localService.attached));
        if (attached === null) return null;
        const stateDir = attached.stateDir ?? environment.path.join(attached.baseDir, "userdata");
        // Mid-restart the record can be missing: the one the app attached to still counts.
        return (await readRuntime(stateDir)) ?? attached.runtime;
      },
    });

  /** The main account's server keeps its state in the attached service's home, if any. */
  const serverStateDir = async (id: string) => {
    if (id !== "main")
      return environment.path.join(accountHome(environment.baseDir, id), "userdata");
    const attached = Option.getOrNull(await runPromise(localService.attached));
    if (attached === null) return environment.stateDir;
    return attached.stateDir ?? environment.path.join(attached.baseDir, "userdata");
  };

  let hub: AccountHub | null = null;
  const entries = yield* Effect.promise(() =>
    loadAccountEntries(
      listPath,
      (problem) => void runPromise(logWarning("account list problem", { problem })),
    ),
  );
  hub = new AccountHub({
    initial: entries,
    save: (state) => saveAccountEntries(listPath, state),
    forgetSignIn: (id) =>
      NodeFSP.rm(
        clerkTokenFilePath(environment.path.join(accountHome(environment.baseDir, id), "userdata")),
        { force: true },
      ),
    newId: () => NodeCrypto.randomBytes(4).toString("hex"),
    serverGone,
    pickPort,
    spawn,
    othersAllowed,
    seedNewAccount: async ({ id, from }) => {
      const source = await serverStateDir(from);
      const fallback = from === "main" ? null : await serverStateDir("main");
      const target = await serverStateDir(id);
      // An account whose server never ran has nothing to copy: the main account's name then.
      const written = await writeAccountMachineSeed({
        sourceStateDir: source,
        targetStateDir: target,
      });
      if (!written && fallback !== null) {
        await writeAccountMachineSeed({ sourceStateDir: fallback, targetStateDir: target });
      }
    },
    environmentIdOf: async (id) => readEnvironmentId(await serverStateDir(id)),
    own: {
      show: windows.show,
      hide: windows.hide,
      placement: () => {
        const main = Option.getOrNull(runSync(electronWindow.main));
        return main === null ? null : readPlacement(main);
      },
      windowsClosed: () => windowsClosedListener(),
      publish,
      signOut: () => void signOut(),
      quit: () => Electron.app.quit(),
    },
    log,
  });
  const running = hub;
  connectAccountWindows({
    requestReveal: () => void running.switchTo("main"),
    mainWindowReady: () => undefined,
  });
  // The account last used opens first: this one's window waits hidden.
  if (running.shown !== "main") windows.hide();
  yield* Ref.set(desktopState.accountProcesses, {
    stop: Effect.promise(() => running.stopAll()),
    resume: Effect.promise(() => running.resume()),
  });
  return DesktopAccounts.of({
    ...shared,
    ...requests((request) => running.handle("main", request)),
    start: Effect.promise(() => running.restore()),
    state: Effect.sync(() => running.stateFor("main")),
    revealOther: Effect.suspend(() => {
      if (running.shown === "main") return Effect.succeed(false);
      return Effect.promise(() => running.reveal()).pipe(Effect.map((result) => result === "ok"));
    }),
    othersRunning: () => running.othersRunning,
    routeLink: (url, kind) => running.routeLink(url, kind),
    setWaitingForLink: (waiting) => running.setOwnWaitingForLink(waiting),
    setUnread: (count) => running.setOwnUnread(count),
    holdOthersIdle: Effect.promise(() => running.holdIdle()),
    releaseOthersIdle: Effect.sync(() => running.releaseIdle()),
    quitThroughHub: () => false,
    reportWindowsClosed: () => false,
  });
});

export const layer = Layer.effect(DesktopAccounts, make);
