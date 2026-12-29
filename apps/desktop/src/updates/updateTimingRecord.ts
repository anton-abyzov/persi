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
  /** True when the quit was the updater's own (Restart to update), false for an ordinary quit. */
  readonly quitToInstall: boolean;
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
              quitToInstall: pending.quitToInstall === true,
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

const baseName = (value: string): string => {
  const path = value.split(/[?#]/)[0] ?? value;
  const name = path.slice(Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) + 1);
  try {
    return decodeURIComponent(name);
  } catch {
    return name;
  }
};
/** A path or address: longer than a version, still bounded. */
const location = (value: unknown): string | null =>
  typeof value === "string" && value.length > 0 && value.length <= 4_096 ? value : null;

/**
 * The size of the update file an `update-downloaded` event is about. A feed
 * lists several files (an AppImage and a deb, an x64 and an arm64 installer),
 * so the one that was downloaded is found by its name; without a match the
 * downloaded file itself is measured, and only then the first listed size.
 */
export function updateFileBytes(info: unknown): number | null {
  if (info === null || typeof info !== "object") return null;
  const listed = (info as { files?: unknown }).files;
  const files = (Array.isArray(listed) ? listed : []).flatMap((file) => {
    const size = finite((file as { size?: unknown } | null)?.size);
    const url = location((file as { url?: unknown } | null)?.url);
    return size !== null && size > 0 ? [{ size, name: url === null ? null : baseName(url) }] : [];
  });
  const downloadedFile = location((info as { downloadedFile?: unknown }).downloadedFile);
  if (downloadedFile !== null) {
    const name = baseName(downloadedFile);
    const match = files.find((file) => file.name === name);
    if (match !== undefined) return match.size;
    try {
      const size = NodeFS.statSync(downloadedFile).size;
      if (size > 0) return size;
    } catch {
      // The file may already be handed to the installer.
    }
  }
  return files[0]?.size ?? null;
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
let lastProgress: { transferred: number; total: number | null; at: number } | null = null;
/** A stop of running work counts for a quit only this long after it. */
const STOP_WORK_TTL_MS = 10 * 60_000;
let stopWork: { ms: number; at: number } | null = null;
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
  stopWork = null;
  arriving = null;
  const pending = read(active.path).pending;
  if (pending === null) return;
  if (pending.to === active.runningVersion) {
    // This process runs the downloaded version, so it was installed, however
    // long ago the old app quit. Only a quit the updater made shortly before
    // this start gives a swap time; a start long after it was a person's.
    const timed =
      pending.quitAt !== null &&
      pending.quitToInstall &&
      active.processStartedAt - pending.quitAt <= PENDING_QUIT_TTL_MS;
    arriving = {
      pending: timed ? pending : { ...pending, quitAt: null, quitToInstall: false },
      backendReadyMs: null,
    };
    return;
  }
  if (pending.quitAt === null) return;
  if (active.processStartedAt - pending.quitAt > PENDING_QUIT_TTL_MS) {
    // The old version was started much later, by a person or a login: the
    // download still waits, and that quit says nothing about an install.
    write(active.path, {
      ...read(active.path),
      pending: { ...pending, stopWorkMs: null, quitAt: null, quitToInstall: false },
    });
    return;
  }
  if (pending.from === active.runningVersion && !pending.quitToInstall) {
    // An ordinary quit that installed nothing: the download still waits.
    write(active.path, { ...read(active.path), pending: { ...pending, quitAt: null } });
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
  const total = finite((progress as { total?: unknown }).total);
  lastProgress = { transferred, total: total !== null && total > 0 ? total : null, at: now };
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
          // A full download reports the file's size as its total; a feed without sizes has only that.
          bytesTotal: updateFileBytes(info) ?? lastProgress?.total ?? null,
          downloadMs: downloadStartedAt === null ? null : Math.max(0, now - downloadStartedAt),
          verifyMs: lastProgress === null ? null : Math.max(0, now - lastProgress.at),
          stopWorkMs: null,
          quitAt: null,
          quitToInstall: false,
        };
  downloadStartedAt = null;
  lastProgress = null;
  write(active.path, { ...file, pending });
}

/** How long stopping running work took before this restart. */
export function noteStopWork(ms: number | undefined, now: number = Date.now()): void {
  if (recorder === null || ms === undefined || !Number.isFinite(ms) || ms < 0) return;
  stopWork = { ms: Math.round(ms), at: now };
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
          quitToInstall: false,
        };
  // A stop that belonged to a service update or a refused restart is not this quit's.
  const stopWorkMs =
    stopWork !== null && now - stopWork.at <= STOP_WORK_TTL_MS ? stopWork.ms : null;
  stopWork = null;
  write(active.path, {
    ...file,
    pending: { ...base, stopWorkMs, quitAt: now, quitToInstall: true },
  });
}

/**
 * The app is quitting in the ordinary way. A downloaded update installs on
 * such a quit too, so the quit is noted; the next start tells whether it did.
 */
export function noteAppQuit(now: number = Date.now()): void {
  const active = recorder;
  if (active === null) return;
  const file = read(active.path);
  if (file.pending === null || file.pending.quitToInstall) return;
  write(active.path, { ...file, pending: { ...file.pending, quitAt: now } });
}

/** The install did not go through and the app keeps running: forget the quit. */
export function clearInstallQuit(): void {
  const active = recorder;
  stopWork = null;
  if (active === null) return;
  const file = read(active.path);
  if (file.pending === null || file.pending.quitAt === null) return;
  write(active.path, {
    ...file,
    pending: { ...file.pending, stopWorkMs: null, quitAt: null, quitToInstall: false },
  });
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
      // After an ordinary quit a person reopened the app, so that gap is not the swap.
      swapMs:
        arrived.pending.quitAt === null || !arrived.pending.quitToInstall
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
  stopWork = null;
  arriving = null;
}
