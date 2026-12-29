// @effect-diagnostics nodeBuiltinImport:off globalDate:off - The record is written right before the app quits and read right after it starts, outside any service, so it reads files and the clock directly.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

/**
 * One record per app update: which versions, how many bytes came down, and how
 * long each phase took. The trace keeps about a day, so it cannot show whether
 * an update got faster; this file keeps the last 50 updates.
 *
 * An update spans two processes. The old one notes the download, the stop of
 * running work and the moment it quits, and saves that as `pending`. The new
 * one adds the swap (quit to process start), backend ready and window ready,
 * and moves the record into `updates`.
 */

export const UPDATE_TIMINGS_FILE = "update-timings.json";
export const UPDATE_TIMINGS_KEPT = 50;
/** A download fetched this share of the file or less came from a differential download. */
const DIFFERENTIAL_SHARE = 0.9;
/** A quit older than this was not this launch's install. */
const PENDING_QUIT_TTL_MS = 30 * 60_000;

export interface UpdateTimingPhases {
  /** First byte asked for to the update reported as downloaded. */
  readonly downloadMs: number | null;
  /** Last byte received to the update reported as downloaded: checksum and handover. */
  readonly verifyMs: number | null;
  /** Stopping running work before the restart. */
  readonly stopWorkMs: number | null;
  /** The old app quitting to the new process starting: the installer's swap. */
  readonly swapMs: number | null;
  /** New process start to its backend answering. */
  readonly backendReadyMs: number | null;
  /** New process start to the window ready. */
  readonly windowReadyMs: number | null;
}

export interface UpdateTimingRecord {
  readonly from: string;
  readonly to: string;
  readonly platform: string;
  readonly arch: string;
  /** ISO time the install finished, or was found not to have happened. */
  readonly at: string;
  readonly outcome: "installed" | "not-installed";
  readonly bytesDownloaded: number | null;
  /** The size of the whole update file, from the update feed. */
  readonly bytesTotal: number | null;
  readonly download: "full" | "differential" | null;
  readonly phases: UpdateTimingPhases;
}

interface PendingUpdate {
  readonly from: string;
  readonly to: string;
  readonly bytesDownloaded: number | null;
  readonly bytesTotal: number | null;
  readonly downloadMs: number | null;
  readonly verifyMs: number | null;
  readonly stopWorkMs: number | null;
  readonly quitAt: number | null;
}

interface UpdateTimingsFile {
  readonly pending: PendingUpdate | null;
  readonly updates: ReadonlyArray<UpdateTimingRecord>;
}

const finite = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
const text = (value: unknown): string | null =>
  typeof value === "string" && value.length > 0 && value.length <= 200 ? value : null;

/** What is on disk, or an empty file for anything unreadable. */
export function parseUpdateTimings(raw: string): UpdateTimingsFile {
  try {
    const value = JSON.parse(raw) as Record<string, unknown> | null;
    if (value === null || typeof value !== "object") return { pending: null, updates: [] };
    const updates = Array.isArray(value.updates)
      ? value.updates.filter(
          (entry): entry is UpdateTimingRecord =>
            entry !== null &&
            typeof entry === "object" &&
            text((entry as UpdateTimingRecord).from) !== null &&
            text((entry as UpdateTimingRecord).to) !== null &&
            typeof (entry as UpdateTimingRecord).phases === "object" &&
            (entry as UpdateTimingRecord).phases !== null,
        )
      : [];
    const pending = value.pending as Record<string, unknown> | null | undefined;
    const from = pending ? text(pending.from) : null;
    const to = pending ? text(pending.to) : null;
    return {
      pending:
        pending && from !== null && to !== null
          ? {
              from,
              to,
              bytesDownloaded: finite(pending.bytesDownloaded),
              bytesTotal: finite(pending.bytesTotal),
              downloadMs: finite(pending.downloadMs),
              verifyMs: finite(pending.verifyMs),
              stopWorkMs: finite(pending.stopWorkMs),
              quitAt: finite(pending.quitAt),
            }
          : null,
      updates: updates.slice(-UPDATE_TIMINGS_KEPT),
    };
  } catch {
    return { pending: null, updates: [] };
  }
}

/** Full or differential, from the bytes fetched against the size of the file. */
export function downloadKind(
  bytesDownloaded: number | null,
  bytesTotal: number | null,
): "full" | "differential" | null {
  if (bytesDownloaded === null || bytesTotal === null || bytesTotal <= 0) return null;
  return bytesDownloaded <= bytesTotal * DIFFERENTIAL_SHARE ? "differential" : "full";
}

/** The size of the update file an `update-downloaded` event names, when it names one. */
export function updateFileBytes(info: unknown): number | null {
  if (info === null || typeof info !== "object") return null;
  const files = (info as { files?: unknown }).files;
  if (!Array.isArray(files)) return null;
  const sizes = files
    .map((file) => finite((file as { size?: unknown } | null)?.size))
    .filter((size): size is number => size !== null && size > 0);
  // The feed may list several files (a zip and a dmg); the updater fetches the first.
  return sizes[0] ?? null;
}

interface Recorder {
  readonly path: string;
  readonly runningVersion: string;
  readonly platform: string;
  readonly arch: string;
  readonly processStartedAt: number;
}

// One updater per process, so one recorder and one download in flight.
let recorder: Recorder | null = null;
let downloadStartedAt: number | null = null;
let lastProgress: { transferred: number; at: number } | null = null;
let stopWorkMs: number | null = null;
/** The record of the install this process came out of, until the window is ready. */
let arriving: { pending: PendingUpdate; backendReadyMs: number | null } | null = null;

function read(path: string): UpdateTimingsFile {
  try {
    return parseUpdateTimings(NodeFS.readFileSync(path, "utf8"));
  } catch {
    return { pending: null, updates: [] };
  }
}

function write(path: string, file: UpdateTimingsFile): void {
  try {
    NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
    const temporary = `${path}.${process.pid}.tmp`;
    NodeFS.writeFileSync(temporary, `${JSON.stringify(file, null, 2)}\n`, { mode: 0o600 });
    NodeFS.renameSync(temporary, path);
  } catch {
    // Timing is never worth failing an update for.
  }
}

function finish(
  active: Recorder,
  pending: PendingUpdate,
  outcome: UpdateTimingRecord["outcome"],
  phases: Pick<UpdateTimingPhases, "swapMs" | "backendReadyMs" | "windowReadyMs">,
  now: number,
): void {
  const file = read(active.path);
  const record: UpdateTimingRecord = {
    from: pending.from,
    to: pending.to,
    platform: active.platform,
    arch: active.arch,
    at: new Date(now).toISOString(),
    outcome,
    bytesDownloaded: pending.bytesDownloaded,
    bytesTotal: pending.bytesTotal,
    download: downloadKind(pending.bytesDownloaded, pending.bytesTotal),
    phases: {
      downloadMs: pending.downloadMs,
      verifyMs: pending.verifyMs,
      stopWorkMs: pending.stopWorkMs,
      ...phases,
    },
  };
  write(active.path, {
    pending: file.pending?.to === pending.to ? null : file.pending,
    updates: [...file.updates, record].slice(-UPDATE_TIMINGS_KEPT),
  });
}

/**
 * Called once at start. A pending record whose app quit to install is picked
 * up here: this process running its version means the install happened; an
 * older version means it did not, and the record says so.
 */
export function configureUpdateTiming(input: {
  readonly dir: string;
  readonly runningVersion: string;
  readonly platform: string;
  readonly arch: string;
  readonly now?: number;
  readonly processStartedAt?: number;
}): void {
  const now = input.now ?? Date.now();
  const active: Recorder = {
    path: NodePath.join(input.dir, UPDATE_TIMINGS_FILE),
    runningVersion: input.runningVersion,
    platform: input.platform,
    arch: input.arch,
    processStartedAt: input.processStartedAt ?? now - Math.round(process.uptime() * 1000),
  };
  recorder = active;
  downloadStartedAt = null;
  lastProgress = null;
  stopWorkMs = null;
  arriving = null;
  const pending = read(active.path).pending;
  if (pending === null || pending.quitAt === null) return;
  if (active.processStartedAt - pending.quitAt > PENDING_QUIT_TTL_MS) {
    // The app was started much later, by a person or a login: not a timed install.
    write(active.path, { ...read(active.path), pending: { ...pending, quitAt: null } });
    return;
  }
  if (pending.to === active.runningVersion) {
    arriving = { pending, backendReadyMs: null };
    return;
  }
  if (pending.from === active.runningVersion) {
    finish(
      active,
      pending,
      "not-installed",
      { swapMs: null, backendReadyMs: null, windowReadyMs: null },
      now,
    );
  }
}

/** A download was asked for. */
export function noteDownloadStarted(now: number = Date.now()): void {
  if (recorder === null) return;
  downloadStartedAt = now;
  lastProgress = null;
}

/** A `download-progress` event from the updater. */
export function noteDownloadProgress(progress: unknown, now: number = Date.now()): void {
  if (recorder === null || progress === null || typeof progress !== "object") return;
  const transferred = finite((progress as { transferred?: unknown }).transferred);
  if (transferred === null) return;
  if (downloadStartedAt === null) downloadStartedAt = now;
  lastProgress = { transferred, at: now };
}

/** An `update-downloaded` event from the updater: saves what the download cost. */
export function noteUpdateDownloaded(info: unknown, now: number = Date.now()): void {
  const active = recorder;
  if (active === null || info === null || typeof info !== "object") return;
  const to = text((info as { version?: unknown }).version);
  if (to === null) return;
  const file = read(active.path);
  // The updater downloads again from its cache to hand a staged update over:
  // that second pass moves no bytes and must not replace the first.
  const earlier = file.pending?.to === to ? file.pending : null;
  const fetched = lastProgress !== null && lastProgress.transferred > 0;
  const pending: PendingUpdate =
    earlier !== null && earlier.bytesDownloaded !== null && !fetched
      ? earlier
      : {
          from: active.runningVersion,
          to,
          bytesDownloaded: lastProgress?.transferred ?? null,
          bytesTotal: updateFileBytes(info),
          downloadMs: downloadStartedAt === null ? null : Math.max(0, now - downloadStartedAt),
          verifyMs: lastProgress === null ? null : Math.max(0, now - lastProgress.at),
          stopWorkMs: null,
          quitAt: null,
        };
  downloadStartedAt = null;
  lastProgress = null;
  write(active.path, { ...file, pending });
}

/** How long stopping running work took before this restart. */
export function noteStopWork(ms: number | undefined): void {
  if (recorder === null || ms === undefined || !Number.isFinite(ms) || ms < 0) return;
  stopWorkMs = Math.round(ms);
}

/** The app is about to quit and install `to`. */
export function noteInstallQuit(to: string | null, now: number = Date.now()): void {
  const active = recorder;
  if (active === null || to === null) return;
  const file = read(active.path);
  const base: PendingUpdate =
    file.pending?.to === to
      ? file.pending
      : {
          from: active.runningVersion,
          to,
          bytesDownloaded: null,
          bytesTotal: null,
          downloadMs: null,
          verifyMs: null,
          stopWorkMs: null,
          quitAt: null,
        };
  write(active.path, { ...file, pending: { ...base, stopWorkMs, quitAt: now } });
}

/** The backend of the new process answers. */
export function noteBackendReady(now: number = Date.now()): void {
  if (recorder === null || arriving === null || arriving.backendReadyMs !== null) return;
  arriving.backendReadyMs = Math.max(0, now - recorder.processStartedAt);
}

/** The window of the new process is ready: the update is complete and recorded. */
export function noteWindowReady(now: number = Date.now()): void {
  const active = recorder;
  const arrived = arriving;
  if (active === null || arrived === null) return;
  arriving = null;
  finish(
    active,
    arrived.pending,
    "installed",
    {
      swapMs:
        arrived.pending.quitAt === null
          ? null
          : Math.max(0, active.processStartedAt - arrived.pending.quitAt),
      backendReadyMs: arrived.backendReadyMs,
      windowReadyMs: Math.max(0, now - active.processStartedAt),
    },
    now,
  );
}

/** For tests: forget the recorder. */
export function resetUpdateTiming(): void {
  recorder = null;
  downloadStartedAt = null;
  lastProgress = null;
  stopWorkMs = null;
  arriving = null;
}
