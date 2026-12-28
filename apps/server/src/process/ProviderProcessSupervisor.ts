/**
 * Sets a scheduling hint for provider runtimes and cleans up their tool processes.
 *
 * Call `reserve` in the runtime's scope before spawning it, then the function it returns
 * with the runtime's pid. Children inherit its nice value. On macOS that alone did
 * not make builds yield under load. The desktop app separately starts its server
 * with `taskpolicy -a` when available (DesktopBackendConfiguration).
 *
 * Every supervised spawn is also persisted to {@link ProviderProcessLedger} so that
 * if this server dies abruptly (`SIGABRT`, `SIGKILL`, OOM) before scope finalizers
 * run, the restarted server can find and stop surviving provider processes and their
 * observed descendants before resuming threads.
 *
 * Until the scope closes, one shared process-table sample every few
 * seconds records what the runtime starts (providerDescendants). The reservation closes
 * after the runtime's own teardown (scopes close in reverse order), so the provider ends
 * gracefully first; then the recorded process groups and processes still running get
 * SIGTERM, and SIGKILL after a grace, and the durable ledger entry is forgotten only
 * once exit is confirmed.
 *
 * The default does nothing, so tests and tools that spawn fake providers never sample the
 * host; the server provides `layer`.
 */
import * as NodeOS from "node:os";
import { HostProcessPlatform } from "@specweave-studio/shared/hostProcess";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import * as ProcessOwners from "../resourceTelemetry/ProcessOwners.ts";
import * as ProviderProcessLedger from "./ProviderProcessLedger.ts";
import { signalProcessGroup } from "./processGroup.ts";
import {
  PROCESS_TABLE_ARGS,
  type DescendantLedger,
  type ProcessRow,
  type ReapTarget,
  makeDescendantLedger,
  observeDescendants,
  parseProcessTable,
  reapTargets,
} from "./providerDescendants.ts";

/** Best-effort scheduling hint for provider runtimes and their children. */
export const PROVIDER_NICE = 10;

/** The thread or provider instance a provider runtime works for. */
export interface ProviderProcessOwner {
  readonly threadId?: string;
  /** One process serving several threads, such as the Codex app-server or OpenCode 2.x server. */
  readonly shared?: boolean;
  /** The provider instance owning this runtime, used for fail-closed recovery blocks on shared servers. */
  readonly providerInstanceId?: string;
}

/** Only the adapter starting a thread's runtime knows the owner. Probes, inventory
 * reads and long-lived servers shared across unrelated sessions have no such owner.
 * Keep this in the launch effect, out of child environments and provider settings. */
export const CurrentProviderProcessOwner = Context.Reference<ProviderProcessOwner | undefined>(
  "specweave-studio/process/CurrentProviderProcessOwner",
  { defaultValue: () => undefined },
);

export type SuperviseProviderProcess = (
  pid: number | undefined,
  owner?: ProviderProcessOwner,
) => Effect.Effect<void>;

export interface ProviderProcessSupervisorShape {
  readonly reserve: Effect.Effect<SuperviseProviderProcess, never, Scope.Scope>;
}

const unsupervised: ProviderProcessSupervisorShape = {
  reserve: Effect.succeed(() => Effect.void),
};

export const ProviderProcessSupervisor = Context.Reference<ProviderProcessSupervisorShape>(
  "specweave-studio/process/ProviderProcessSupervisor",
  { defaultValue: () => unsupervised },
);

export interface ProviderProcessHost {
  readonly platform: NodeJS.Platform;
  readonly serverPid: number;
  /** The process table, or undefined when it could not be read. */
  readonly readTable: Effect.Effect<ReadonlyArray<ProcessRow> | undefined>;
  readonly signal: (target: ReapTarget, signal: NodeJS.Signals) => void;
  readonly setNice: (pid: number, nice: number) => void;
}

export interface ProviderProcessSupervisorOptions {
  readonly sampleInterval?: Duration.Input;
  readonly grace?: Duration.Input;
}

const describeTargets = (targets: ReadonlyArray<ReapTarget>) => ({
  groups: targets.filter((target) => target.kind === "group").length,
  processes: targets.filter((target) => target.kind === "process").length,
});

/** Records the runtime's thread for the machine resource leaderboard, until the reservation closes. */
const recordOwner = (
  reservation: Scope.Closeable,
  owners: ProcessOwners.ProcessOwnerRegistryShape,
  pid: number,
  owner: ProviderProcessOwner | undefined,
) =>
  Effect.gen(function* () {
    if (owner === undefined || owner.threadId === undefined) return;
    const key = `provider:${pid}`;
    yield* owners.registerRoot({
      key,
      pid,
      owner: {
        kind: "thread",
        threadId: owner.threadId,
        role: "agent",
        ...(owner.shared === true ? { shared: true } : {}),
      },
    });
    yield* Scope.addFinalizer(reservation, owners.unregister({ key }));
  });

const trackDurableLedger = (
  processLedger: ProviderProcessLedger.ProviderProcessLedgerShape,
  pid: number,
  owner: ProviderProcessOwner | undefined,
) =>
  processLedger.track({
    pid,
    ...(owner?.threadId !== undefined ? { threadId: owner.threadId } : {}),
    ...(owner?.shared === true ? { shared: true } : {}),
    ...(owner?.providerInstanceId !== undefined
      ? { providerInstanceId: owner.providerInstanceId }
      : {}),
  });

/**
 * Other platforms (e.g. Windows): no POSIX priority/group signaling, but owner and durable
 * ledger are recorded and descendants are sampled at a low rate using one shared process-table
 * read per tick so crash recovery can stop tool processes even if the provider root exits.
 */
const makeRecordingOnly = (
  serverPid: number,
  options: ProviderProcessSupervisorOptions,
): Effect.Effect<ProviderProcessSupervisorShape, never, Scope.Scope> =>
  Effect.gen(function* () {
    const activeEntries = new Set<{
      readonly processLedger: ProviderProcessLedger.ProviderProcessLedgerShape;
      tracked: ProviderProcessLedger.TrackedProviderProcessHandle | undefined;
      closed: boolean;
    }>();

    const sampleAll = Effect.gen(function* () {
      if (activeEntries.size === 0) return;
      const tablesByLedger = new Map<
        ProviderProcessLedger.ProviderProcessLedgerShape,
        ReadonlyArray<ProviderProcessLedger.ObservedProcess> | undefined
      >();
      for (const entry of activeEntries) {
        if (entry.closed || entry.tracked === undefined) continue;
        let table = tablesByLedger.get(entry.processLedger);
        if (!tablesByLedger.has(entry.processLedger)) {
          table = yield* entry.processLedger.readProcessTable;
          tablesByLedger.set(entry.processLedger, table);
        }
        if (table === undefined) continue;
        yield* entry.tracked.refreshDescendants(table);
      }
    });
    yield* sampleAll.pipe(
      Effect.andThen(Effect.sleep(options.sampleInterval ?? "10 seconds")),
      Effect.forever,
      Effect.forkScoped,
    );

    return ProviderProcessSupervisor.of({
      reserve: Effect.gen(function* () {
        const reservation = yield* Scope.fork(yield* Scope.Scope);
        const owners = yield* ProcessOwners.ProcessOwnerRegistry;
        const processLedger = yield* ProviderProcessLedger.ProviderProcessLedger;
        return (pid: number | undefined, owner?: ProviderProcessOwner) =>
          Effect.gen(function* () {
            if (pid === undefined || !Number.isSafeInteger(pid) || pid <= 1 || pid === serverPid) {
              return;
            }
            yield* recordOwner(reservation, owners, pid, owner);
            const entry: {
              readonly processLedger: ProviderProcessLedger.ProviderProcessLedgerShape;
              tracked: ProviderProcessLedger.TrackedProviderProcessHandle | undefined;
              closed: boolean;
            } = { processLedger, tracked: undefined, closed: false };
            activeEntries.add(entry);
            yield* Scope.addFinalizer(
              reservation,
              Effect.suspend(() => {
                entry.closed = true;
                activeEntries.delete(entry);
                return entry.tracked?.forgetIfStopped ?? Effect.void;
              }),
            );
            const tracked = yield* trackDurableLedger(processLedger, pid, owner);
            entry.tracked = tracked;
            if (entry.closed) {
              yield* tracked.forgetIfStopped;
            }
          });
      }),
    });
  });

export const make = Effect.fn("ProviderProcessSupervisor.make")(function* (
  host: ProviderProcessHost,
  options: ProviderProcessSupervisorOptions = {},
) {
  if (host.platform !== "darwin" && host.platform !== "linux") {
    return yield* makeRecordingOnly(host.serverPid, options);
  }
  const activeEntries = new Set<{
    readonly ledger: DescendantLedger;
    tracked: ProviderProcessLedger.TrackedProviderProcessHandle | undefined;
    closed: boolean;
  }>();
  const lower = (pid: number) => {
    try {
      host.setNice(pid, PROVIDER_NICE);
    } catch {
      // Exited already, or not ours to change: leave it as it is.
    }
  };
  const signalAll = (targets: ReadonlyArray<ReapTarget>, signal: NodeJS.Signals) => {
    for (const target of targets) {
      try {
        host.signal(target, signal);
      } catch {
        // Gone since the sample (ESRCH) or not ours (EPERM).
      }
    }
  };
  // The server's group is read from the same sample; without it nothing is recorded or
  // signalled, since it could not be told apart from the provider's.
  const readSample = Effect.map(host.readTable, (table) => {
    const serverPgid = table?.find((row) => row.pid === host.serverPid)?.pgid;
    return table === undefined || serverPgid === undefined ? undefined : { table, serverPgid };
  });
  const observe = (
    ledger: DescendantLedger,
    sample: { table: ReadonlyArray<ProcessRow>; serverPgid: number },
  ) => {
    for (const row of observeDescendants(ledger, sample.table, sample.serverPgid)) {
      // Include children forked before the runtime's nice value changed.
      if (row.pid !== ledger.rootPid && row.nice < PROVIDER_NICE) lower(row.pid);
    }
  };

  const sampleAll = Effect.gen(function* () {
    if (activeEntries.size === 0) return;
    const sample = yield* readSample;
    if (sample === undefined) return;
    const livePidsInTable = new Set(sample.table.map((row) => row.pid));
    const livePgidsInTable = new Set(sample.table.map((row) => row.pgid));
    for (const entry of activeEntries) {
      if (entry.closed) continue;
      observe(entry.ledger, sample);
      if (entry.tracked === undefined) continue;
      const livePids = [...entry.ledger.processes.keys()].filter((pid) => livePidsInTable.has(pid));
      const liveGroups = [...entry.ledger.groups].filter((pgid) => livePgidsInTable.has(pgid));
      yield* entry.tracked.updateDescendants(livePids, liveGroups);
    }
  });
  yield* sampleAll.pipe(
    Effect.andThen(Effect.sleep(options.sampleInterval ?? "2 seconds")),
    Effect.forever,
    Effect.forkScoped,
  );

  const reap = Effect.fn("ProviderProcessSupervisor.reap")(function* (ledger: DescendantLedger) {
    const first = yield* readSample;
    if (first === undefined) return;
    observe(ledger, first);
    const server = { pid: host.serverPid, pgid: first.serverPgid };
    const targets = reapTargets(ledger, first.table, server);
    if (targets.length === 0) return;
    signalAll(targets, "SIGTERM");
    yield* Effect.sleep(options.grace ?? "2 seconds");
    const second = yield* readSample;
    if (second === undefined) return;
    observe(ledger, second);
    const survivors = reapTargets(ledger, second.table, {
      pid: host.serverPid,
      pgid: second.serverPgid,
    });
    signalAll(survivors, "SIGKILL");
    yield* Effect.logInfo("Stopped processes a provider runtime left running", {
      rootPid: ledger.rootPid,
      terminated: describeTargets(targets),
      killed: describeTargets(survivors),
    });
  });

  return ProviderProcessSupervisor.of({
    reserve: Effect.gen(function* () {
      const reservation = yield* Scope.fork(yield* Scope.Scope);
      const owners = yield* ProcessOwners.ProcessOwnerRegistry;
      const processLedger = yield* ProviderProcessLedger.ProviderProcessLedger;
      return (pid: number | undefined, owner?: ProviderProcessOwner) =>
        Effect.gen(function* () {
          if (
            pid === undefined ||
            !Number.isSafeInteger(pid) ||
            pid <= 1 ||
            pid === host.serverPid
          ) {
            return;
          }
          lower(pid);
          yield* recordOwner(reservation, owners, pid, owner);
          const ledger = makeDescendantLedger(pid);
          const entry: {
            readonly ledger: DescendantLedger;
            tracked: ProviderProcessLedger.TrackedProviderProcessHandle | undefined;
            closed: boolean;
          } = { ledger, tracked: undefined, closed: false };
          activeEntries.add(entry);
          // Register cleanup BEFORE awaiting durable ledger observation/write so an interrupt
          // during track still reaps the runtime's descendants.
          yield* Scope.addFinalizer(
            reservation,
            Effect.suspend(() => {
              entry.closed = true;
              activeEntries.delete(entry);
              return reap(ledger).pipe(
                Effect.andThen(
                  Effect.suspend(() => {
                    const tracked = entry.tracked;
                    if (tracked === undefined) return Effect.void;
                    const closePids = [...ledger.processes.keys()];
                    const closeGroups = [...ledger.groups];
                    if (closePids.length === 0 && closeGroups.length === 0) {
                      return tracked.forgetIfStopped;
                    }
                    return tracked
                      .updateDescendants(closePids, closeGroups)
                      .pipe(Effect.andThen(tracked.forgetIfStopped));
                  }),
                ),
              );
            }),
          );
          const tracked = yield* trackDurableLedger(processLedger, pid, owner);
          entry.tracked = tracked;
          if (entry.closed) {
            yield* tracked.forgetIfStopped;
          }
        });
    }),
  });
});

const PS_COMMAND: Partial<Record<NodeJS.Platform, string>> = { darwin: "/bin/ps", linux: "ps" };

/** This host: `ps` for the table, POSIX signals, and `setpriority` for nice values. */
export const makeHost = Effect.gen(function* () {
  const platform = yield* HostProcessPlatform;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const command = PS_COMMAND[platform] ?? "ps";
  const host: ProviderProcessHost = {
    platform,
    serverPid: process.pid,
    readTable: spawner
      .string(
        ChildProcess.make(command, [...PROCESS_TABLE_ARGS], {
          stdin: "ignore",
          stderr: "ignore",
        }),
      )
      .pipe(
        Effect.timeout("10 seconds"),
        Effect.map(parseProcessTable),
        Effect.orElseSucceed(() => undefined),
      ),
    signal: (target, signal) =>
      target.kind === "group"
        ? signalProcessGroup(target.pgid, signal)
        : process.kill(target.pid, signal),
    setNice: (pid, nice) => NodeOS.setPriority(pid, nice),
  };
  return host;
});

export const layer = Layer.effect(
  ProviderProcessSupervisor,
  Effect.flatMap(makeHost, (host) => make(host)),
);
