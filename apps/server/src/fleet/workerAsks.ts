// @effect-diagnostics-next-line nodeBuiltinImport:off - ask ids and temp names must be unguessable and unshared.
import * as NodeCrypto from "node:crypto";
// @effect-diagnostics-next-line nodeBuiltinImport:off - the file is written owner-only through an exclusive create and an atomic rename.
import * as NodeFSP from "node:fs/promises";

import type { EnvironmentId } from "@specweave-studio/contracts";
import type {
  StudioFleetWorkers,
  StudioFleetWorkerAsks,
  StudioFleetWorkerAskSent,
} from "@specweave-studio/contracts/studioFleet";
import * as DateTime from "effect/DateTime";

import { join } from "../nodePath.ts";

/**
 * "This machine asks to start work there" (2089). The waiting machine keeps its
 * ask and the asked one reads it with the management key it already holds
 * (WorkerAskSync.ts). An ask grants nothing: the owner still chooses Allow on
 * the asked machine, through the same route as without one.
 */
export const WORKER_ASKS_FILE = "studio-fleet-worker-asks.json";
/** An ask nobody answered in this time is gone. */
export const WORKER_ASK_TTL_MS = 24 * 60 * 60 * 1000;
/** After Not now, asks from that machine are not shown for this long. */
export const WORKER_ASK_SILENCE_MS = 60 * 60 * 1000;
/** More peers than this never ask at once; the oldest are dropped. */
const KEPT = 50;

/** This machine asked `environmentId` to let it start work there. */
export interface SentAsk {
  readonly environmentId: string;
  readonly id: string;
  readonly askedAt: number;
  /** When that machine's server first read it; null until then. */
  readonly pickedUpAt: number | null;
  /** When the owner chose Not now there. */
  readonly declinedAt: number | null;
  /** The end of the access held when asking: any other end means it was allowed. */
  readonly heldUntil: string | null;
}
/** `environmentId`, as pinned in this machine's fleet file, asks to start work here. */
export interface ReceivedAsk {
  readonly environmentId: string;
  readonly id: string;
  readonly receivedAt: number;
}
/** The owner chose Not now for `environmentId`; `id` is the ask it answered. */
export interface SilencedAsk {
  readonly environmentId: string;
  readonly id: string;
  readonly at: number;
}
export interface WorkerAsksFile {
  readonly sent: ReadonlyArray<SentAsk>;
  readonly received: ReadonlyArray<ReceivedAsk>;
  readonly silenced: ReadonlyArray<SilencedAsk>;
}
const EMPTY: WorkerAsksFile = { sent: [], received: [], silenced: [] };

const currentMillis = () => DateTime.toEpochMillis(DateTime.nowUnsafe());
const iso = (millis: number) => DateTime.formatIso(DateTime.makeUnsafe(millis));
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
/** A time in the past and younger than `ttl`; a clock set back never keeps one forever. */
const fresh = (at: unknown, ttl: number, now: number): at is number =>
  typeof at === "number" && Number.isFinite(at) && at <= now && now - at < ttl;
export const isAskId = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9-]{8,64}$/.test(value);

const list = (value: unknown): ReadonlyArray<Record<string, unknown>> =>
  Array.isArray(value) ? value.filter(isRecord) : [];
const timeOrNull = (value: unknown) =>
  typeof value === "number" && Number.isFinite(value) ? value : null;

function parse(value: unknown, now: number): WorkerAsksFile {
  if (!isRecord(value)) return EMPTY;
  return {
    sent: list(value.sent).flatMap((entry) =>
      typeof entry.environmentId === "string" &&
      isAskId(entry.id) &&
      fresh(entry.askedAt, WORKER_ASK_TTL_MS, now)
        ? [
            {
              environmentId: entry.environmentId,
              id: entry.id,
              askedAt: entry.askedAt,
              pickedUpAt: timeOrNull(entry.pickedUpAt),
              declinedAt: timeOrNull(entry.declinedAt),
              heldUntil: typeof entry.heldUntil === "string" ? entry.heldUntil : null,
            },
          ]
        : [],
    ),
    received: list(value.received).flatMap((entry) =>
      typeof entry.environmentId === "string" &&
      isAskId(entry.id) &&
      fresh(entry.receivedAt, WORKER_ASK_TTL_MS, now)
        ? [{ environmentId: entry.environmentId, id: entry.id, receivedAt: entry.receivedAt }]
        : [],
    ),
    silenced: list(value.silenced).flatMap((entry) =>
      typeof entry.environmentId === "string" &&
      isAskId(entry.id) &&
      fresh(entry.at, WORKER_ASK_SILENCE_MS, now)
        ? [{ environmentId: entry.environmentId, id: entry.id, at: entry.at }]
        : [],
    ),
  };
}

/** The live asks; an unreadable or missing file is none, never a failure. */
export async function readWorkerAsks(
  baseDir: string,
  now: number = currentMillis(),
): Promise<WorkerAsksFile> {
  try {
    return parse(JSON.parse(await NodeFSP.readFile(join(baseDir, WORKER_ASKS_FILE), "utf8")), now);
  } catch {
    return EMPTY;
  }
}

let writing: Promise<unknown> = Promise.resolve();

/** One change at a time in this process; `change` returning its input writes nothing. */
function update(
  baseDir: string,
  now: number,
  change: (file: WorkerAsksFile) => WorkerAsksFile,
): Promise<WorkerAsksFile> {
  const next = writing.then(async () => {
    const current = await readWorkerAsks(baseDir, now);
    const changed = change(current);
    if (changed === current) return current;
    const kept: WorkerAsksFile = {
      sent: changed.sent.slice(-KEPT),
      received: changed.received.slice(-KEPT),
      silenced: changed.silenced.slice(-KEPT),
    };
    const temp = join(
      baseDir,
      `.${WORKER_ASKS_FILE}.${NodeCrypto.randomBytes(6).toString("hex")}.tmp`,
    );
    try {
      await NodeFSP.writeFile(temp, `${JSON.stringify(kept, null, 2)}\n`, {
        encoding: "utf8",
        flag: "wx",
        mode: 0o600,
      });
      await NodeFSP.rename(temp, join(baseDir, WORKER_ASKS_FILE));
    } catch (error) {
      await NodeFSP.rm(temp, { force: true }).catch(() => undefined);
      throw error;
    }
    return kept;
  });
  writing = next.catch(() => undefined);
  return next;
}

const others = <A extends { readonly environmentId: string }>(
  entries: ReadonlyArray<A>,
  environmentId: string,
) => entries.filter((entry) => entry.environmentId !== environmentId);

/** When this machine may ask again after a Not now; null when it may ask now. */
const askAgainAt = (ask: Pick<SentAsk, "declinedAt">, now: number): number | null =>
  ask.declinedAt !== null && ask.declinedAt + WORKER_ASK_SILENCE_MS > now
    ? ask.declinedAt + WORKER_ASK_SILENCE_MS
    : null;

/**
 * Asks `environmentId`. A live ask is kept as it is, so pressing twice asks
 * once; after Not now a new one is made only when its hour is over.
 */
export function askForWork(
  baseDir: string,
  input: { readonly environmentId: string; readonly heldUntil: string | null },
  now: number = currentMillis(),
): Promise<WorkerAsksFile> {
  return update(baseDir, now, (file) => {
    const current = file.sent.find((ask) => ask.environmentId === input.environmentId);
    if (current && (current.declinedAt === null || askAgainAt(current, now) !== null)) return file;
    return {
      ...file,
      sent: [
        ...others(file.sent, input.environmentId),
        {
          environmentId: input.environmentId,
          id: NodeCrypto.randomUUID(),
          askedAt: now,
          pickedUpAt: null,
          declinedAt: null,
          heldUntil: input.heldUntil,
        },
      ],
    };
  });
}

/**
 * Answers `reader`, a machine that proved who it is, with this machine's ask to
 * it alone, and notes that it arrived. `declined` is the ask its owner turned down.
 */
export async function collectAskFor(
  baseDir: string,
  input: { readonly reader: string; readonly declined: string | null },
  now: number = currentMillis(),
): Promise<string | null> {
  const file = await update(baseDir, now, (current) => {
    const ask = current.sent.find((entry) => entry.environmentId === input.reader);
    if (!ask) return current;
    const declines = ask.declinedAt === null && input.declined === ask.id;
    if (ask.pickedUpAt !== null && !declines) return current;
    return {
      ...current,
      sent: current.sent.map((entry) =>
        entry === ask
          ? {
              ...entry,
              pickedUpAt: entry.pickedUpAt ?? now,
              declinedAt: declines ? now : entry.declinedAt,
            }
          : entry,
      ),
    };
  });
  const ask = file.sent.find((entry) => entry.environmentId === input.reader);
  return ask !== undefined && ask.declinedAt === null ? ask.id : null;
}

/** Takes back this machine's ask to `environmentId`: it was allowed. */
export const forgetSentAsk = (
  baseDir: string,
  environmentId: string,
  /** Only this ask, for a caller that read the file earlier. */
  id?: string,
) =>
  update(baseDir, currentMillis(), (file) =>
    file.sent.some((ask) => ask.environmentId === environmentId && (id ?? ask.id) === ask.id)
      ? { ...file, sent: others(file.sent, environmentId) }
      : file,
  );

/** Drops the ask `id` from `environmentId`, answered since; a newer one stays. */
export const forgetReceivedAsk = (
  baseDir: string,
  input: { readonly environmentId: string; readonly id: string },
) =>
  update(baseDir, currentMillis(), (file) =>
    file.received.some((ask) => ask.environmentId === input.environmentId && ask.id === input.id)
      ? { ...file, received: others(file.received, input.environmentId) }
      : file,
  );

/**
 * Keeps what the pinned machine `environmentId` answered: its one ask, or none. `receivedAt` dates
 * the ask alone; `now` stays the time of the write, or entries saved since would look unborn and go.
 */
export const receiveAsk = (
  baseDir: string,
  input: {
    readonly environmentId: string;
    readonly id: string | null;
    readonly receivedAt?: number;
  },
  now: number = currentMillis(),
) =>
  update(baseDir, now, (file) => {
    const current = file.received.find((ask) => ask.environmentId === input.environmentId);
    if ((current?.id ?? null) === input.id) return file;
    return {
      ...file,
      received: [
        ...others(file.received, input.environmentId),
        ...(input.id === null
          ? []
          : [
              {
                environmentId: input.environmentId,
                id: input.id,
                receivedAt: Math.min(input.receivedAt ?? now, now),
              },
            ]),
      ],
    };
  });

/** Not now: hides asks from `environmentId` for an hour. Only the ask on screen is answered. */
export const silenceAsk = (
  baseDir: string,
  input: { readonly environmentId: string; readonly id: string },
  now: number = currentMillis(),
) =>
  update(baseDir, now, (file) =>
    file.received.some((ask) => ask.environmentId === input.environmentId && ask.id === input.id)
      ? {
          ...file,
          silenced: [
            ...others(file.silenced, input.environmentId),
            { environmentId: input.environmentId, id: input.id, at: now },
          ],
        }
      : file,
  );

/** Whether access gained since the ask answers it. */
export const askAnswered = (
  ask: Pick<SentAsk, "heldUntil">,
  workers: Pick<StudioFleetWorkers, "status" | "expiresAt"> | undefined,
): boolean =>
  (workers?.status === "allowed" || workers?.status === "expiring") &&
  workers.expiresAt !== ask.heldUntil;

/** What the app shows of both sides. */
export function workerAsksView(
  file: WorkerAsksFile,
  input: {
    /** Machines holding a management key here: only they can read an ask. */
    readonly canAsk: ReadonlyArray<string>;
    /** Machines still in this machine's fleet file. */
    readonly fleet: ReadonlySet<string>;
    readonly workersOf: (environmentId: string) => StudioFleetWorkers | undefined;
    /** When a machine last got worker access here: an ask from before that is answered. */
    readonly allowedAt?: (environmentId: string) => number;
  },
  now: number = currentMillis(),
): StudioFleetWorkerAsks {
  const silenced = new Set(file.silenced.map((entry) => entry.environmentId));
  return {
    canAsk: input.canAsk as ReadonlyArray<EnvironmentId>,
    sent: file.sent
      .filter((ask) => !askAnswered(ask, input.workersOf(ask.environmentId)))
      .map((ask): StudioFleetWorkerAskSent => {
        const again = askAgainAt(ask, now);
        return {
          environmentId: ask.environmentId as EnvironmentId,
          askedAt: iso(ask.askedAt) as never,
          state:
            ask.declinedAt !== null ? "declined" : ask.pickedUpAt !== null ? "received" : "waiting",
          askAgainAt: (again === null ? null : iso(again)) as never,
        };
      }),
    received: file.received
      .filter(
        (ask) =>
          input.fleet.has(ask.environmentId) &&
          !silenced.has(ask.environmentId) &&
          (input.allowedAt?.(ask.environmentId) ?? 0) <= ask.receivedAt,
      )
      .map((ask) => ({
        environmentId: ask.environmentId as EnvironmentId,
        id: ask.id,
        receivedAt: iso(ask.receivedAt) as never,
      })),
  };
}
