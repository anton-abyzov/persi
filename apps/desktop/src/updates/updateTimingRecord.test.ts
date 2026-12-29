// @effect-diagnostics nodeBuiltinImport:off - Tests read the record file a real run writes.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import {
  configureUpdateTiming,
  downloadKind,
  noteBackendReady,
  noteDownloadProgress,
  noteDownloadStarted,
  clearInstallQuit,
  noteAppQuit,
  noteInstallQuit,
  noteStopWork,
  noteUpdateDownloaded,
  noteWindowReady,
  parseUpdateTimings,
  resetUpdateTiming,
  UPDATE_TIMINGS_FILE,
  UPDATE_TIMINGS_KEPT,
  updateFileBytes,
} from "./updateTimingRecord.ts";

let dir = "";
const file = () =>
  parseUpdateTimings(NodeFS.readFileSync(NodePath.join(dir, UPDATE_TIMINGS_FILE), "utf8"));
const start = (runningVersion: string, now: number, processStartedAt = now) =>
  configureUpdateTiming({
    dir,
    runningVersion,
    platform: "darwin",
    arch: "arm64",
    now,
    processStartedAt,
  });

beforeEach(() => {
  dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "update-timing-"));
});
afterEach(() => {
  resetUpdateTiming();
  NodeFS.rmSync(dir, { recursive: true, force: true });
});

/** The old app: downloads 2.0.0, stops work, quits at `quitAt`. */
function oldAppUpdates(quitAt: number, transferred = 68_000_000) {
  start("1.0.0", 1_000);
  noteDownloadStarted(10_000);
  noteDownloadProgress({ transferred: 1_000_000, total: 200_000_000 }, 11_000);
  noteDownloadProgress({ transferred, total: 200_000_000 }, 40_000);
  noteUpdateDownloaded({ version: "2.0.0", files: [{ size: 200_000_000 }] }, 42_500);
  noteStopWork(12_345.6, quitAt - 3_000);
  noteInstallQuit("2.0.0", quitAt);
  resetUpdateTiming();
}

describe("update timing record", () => {
  it("records one update across the old and the new process", () => {
    oldAppUpdates(100_000);
    start("2.0.0", 103_000, 101_500);
    noteBackendReady(108_000);
    noteBackendReady(120_000);
    noteWindowReady(110_000);
    noteWindowReady(130_000);

    const { pending, updates } = file();
    expect(pending).toBeNull();
    expect(updates).toHaveLength(1);
    expect(updates[0]).toMatchObject({
      from: "1.0.0",
      to: "2.0.0",
      platform: "darwin",
      arch: "arm64",
      outcome: "installed",
      bytesDownloaded: 68_000_000,
      bytesTotal: 200_000_000,
      download: "differential",
      phases: {
        downloadMs: 32_500,
        verifyMs: 2_500,
        stopWorkMs: 12_346,
        swapMs: 1_500,
        backendReadyMs: 6_500,
        windowReadyMs: 8_500,
      },
    });
  });

  it("says a full download when the whole file came down", () => {
    oldAppUpdates(100_000, 200_000_000);
    start("2.0.0", 103_000, 101_500);
    noteWindowReady(110_000);
    expect(file().updates[0]).toMatchObject({ download: "full", phases: { backendReadyMs: null } });
  });

  it("keeps the first download when the updater downloads again from its cache", () => {
    start("1.0.0", 1_000);
    noteDownloadStarted(10_000);
    noteDownloadProgress({ transferred: 68_000_000 }, 40_000);
    noteUpdateDownloaded({ version: "2.0.0", files: [{ size: 200_000_000 }] }, 42_000);
    noteDownloadStarted(90_000);
    noteUpdateDownloaded({ version: "2.0.0", files: [{ size: 200_000_000 }] }, 90_200);
    expect(file().pending).toMatchObject({ bytesDownloaded: 68_000_000, downloadMs: 32_000 });
  });

  it("replaces a download that was never installed with a newer one", () => {
    start("1.0.0", 1_000);
    noteDownloadStarted(10_000);
    noteDownloadProgress({ transferred: 5 }, 11_000);
    noteUpdateDownloaded({ version: "2.0.0" }, 12_000);
    noteDownloadStarted(20_000);
    noteDownloadProgress({ transferred: 7 }, 21_000);
    noteUpdateDownloaded({ version: "3.0.0" }, 22_000);
    expect(file().pending).toMatchObject({ to: "3.0.0", bytesDownloaded: 7, bytesTotal: null });
    expect(file().updates).toEqual([]);
  });

  it("records an install that did not happen", () => {
    oldAppUpdates(100_000);
    start("1.0.0", 103_000, 101_500);
    noteWindowReady(110_000);
    const { pending, updates } = file();
    expect(pending).toBeNull();
    expect(updates).toHaveLength(1);
    expect(updates[0]).toMatchObject({
      outcome: "not-installed",
      phases: { stopWorkMs: 12_346, swapMs: null, windowReadyMs: null },
    });
  });

  it("records an install found long after the quit, without a swap time", () => {
    oldAppUpdates(100_000);
    const later = 100_000 + 31 * 60_000;
    start("2.0.0", later, later);
    noteWindowReady(later + 5_000);
    expect(file().pending).toBeNull();
    expect(file().updates).toHaveLength(1);
    expect(file().updates[0]).toMatchObject({
      outcome: "installed",
      phases: { swapMs: null, windowReadyMs: 5_000 },
    });
    // The finished record does not come back on a later quit and start.
    noteAppQuit(later + 60_000);
    resetUpdateTiming();
    start("2.0.0", later + 70_000, later + 69_000);
    noteWindowReady(later + 72_000);
    expect(file().updates).toHaveLength(1);
  });

  it("keeps the download waiting when the old version starts long after a quit", () => {
    oldAppUpdates(100_000);
    const later = 100_000 + 31 * 60_000;
    start("1.0.0", later, later);
    noteWindowReady(later + 5_000);
    expect(file().updates).toEqual([]);
    expect(file().pending).toMatchObject({
      to: "2.0.0",
      stopWorkMs: null,
      quitAt: null,
      quitToInstall: false,
    });
  });

  it("reads a file name it cannot decode and a long path without failing", () => {
    expect(updateFileBytes({ files: [{ url: "bad%E0%A4%A.deb", size: 5 }] })).toBe(5);
    const long = `/cache/${"d/".repeat(300)}Persi-2.0.0-amd64.deb`;
    expect(
      updateFileBytes({
        files: [
          { url: "a.AppImage", size: 9 },
          { url: "Persi-2.0.0-amd64.deb", size: 7 },
        ],
        downloadedFile: long,
      }),
    ).toBe(7);
  });

  it("records a quit to install even when this process saw no download", () => {
    start("1.0.0", 1_000);
    noteInstallQuit("2.0.0", 50_000);
    resetUpdateTiming();
    start("2.0.0", 52_000, 51_000);
    noteWindowReady(55_000);
    expect(file().updates[0]).toMatchObject({
      bytesDownloaded: null,
      download: null,
      phases: { downloadMs: null, swapMs: 1_000, windowReadyMs: 4_000 },
    });
  });

  it("keeps the last 50 updates and survives a damaged file", () => {
    const updates = Array.from({ length: UPDATE_TIMINGS_KEPT + 5 }, (_, index) => ({
      from: `1.0.${index}`,
      to: `1.0.${index + 1}`,
      phases: {},
    }));
    NodeFS.writeFileSync(
      NodePath.join(dir, UPDATE_TIMINGS_FILE),
      JSON.stringify({ pending: null, updates }),
    );
    oldAppUpdates(100_000);
    start("2.0.0", 103_000, 101_500);
    noteWindowReady(110_000);
    const kept = file().updates;
    expect(kept).toHaveLength(UPDATE_TIMINGS_KEPT);
    expect(kept.at(-1)?.to).toBe("2.0.0");
    expect(kept[0]?.from).toBe("1.0.6");

    expect(parseUpdateTimings("not json")).toEqual({ pending: null, updates: [] });
    expect(parseUpdateTimings('{"pending":{"from":1},"updates":[{"from":"a"}]}')).toEqual({
      pending: null,
      updates: [],
    });
  });

  it("does nothing before it is configured", () => {
    noteDownloadStarted(1);
    noteDownloadProgress({ transferred: 5 }, 2);
    noteUpdateDownloaded({ version: "2.0.0" }, 3);
    noteInstallQuit("2.0.0", 4);
    noteWindowReady(5);
    expect(NodeFS.existsSync(NodePath.join(dir, UPDATE_TIMINGS_FILE))).toBe(false);
  });

  it("records an update that installed on an ordinary quit, without a swap time", () => {
    start("1.0.0", 1_000);
    noteDownloadStarted(10_000);
    noteDownloadProgress({ transferred: 9 }, 11_000);
    noteUpdateDownloaded({ version: "2.0.0" }, 12_000);
    noteAppQuit(50_000);
    resetUpdateTiming();
    start("2.0.0", 80_000, 79_000);
    noteWindowReady(84_000);
    expect(file().updates[0]).toMatchObject({
      outcome: "installed",
      phases: { swapMs: null, windowReadyMs: 5_000 },
    });
  });

  it("keeps the download waiting when an ordinary quit installed nothing", () => {
    start("1.0.0", 1_000);
    noteUpdateDownloaded({ version: "2.0.0" }, 12_000);
    noteAppQuit(50_000);
    resetUpdateTiming();
    start("1.0.0", 60_000, 59_000);
    noteWindowReady(64_000);
    expect(file().updates).toEqual([]);
    expect(file().pending).toMatchObject({ to: "2.0.0", quitAt: null });
  });

  it("does not note an ordinary quit when nothing was downloaded, or over the updater's own quit", () => {
    start("1.0.0", 1_000);
    noteAppQuit(5_000);
    expect(NodeFS.existsSync(NodePath.join(dir, UPDATE_TIMINGS_FILE))).toBe(false);
    noteInstallQuit("2.0.0", 50_000);
    noteAppQuit(51_000);
    expect(file().pending).toMatchObject({ quitAt: 50_000, quitToInstall: true });
  });

  it("forgets the quit of an install that did not go through", () => {
    start("1.0.0", 1_000);
    noteStopWork(9_000, 49_000);
    noteInstallQuit("2.0.0", 50_000);
    clearInstallQuit();
    expect(file().pending).toMatchObject({
      to: "2.0.0",
      stopWorkMs: null,
      quitAt: null,
      quitToInstall: false,
    });
    resetUpdateTiming();
    start("1.0.0", 60_000, 59_000);
    noteWindowReady(61_000);
    expect(file().updates).toEqual([]);
  });

  it("does not carry a stop of running work into a later, unrelated quit", () => {
    start("1.0.0", 1_000);
    noteStopWork(9_000, 10_000);
    noteInstallQuit("2.0.0", 10_000 + 11 * 60_000);
    expect(file().pending?.stopWorkMs).toBeNull();

    noteStopWork(7_000, 2_000_000);
    noteInstallQuit("2.0.0", 2_001_000);
    expect(file().pending?.stopWorkMs).toBe(7_000);
    noteInstallQuit("2.0.0", 2_002_000);
    expect(file().pending?.stopWorkMs).toBeNull();
  });

  it("sizes the file that was downloaded, not the first one the feed lists", () => {
    const feed = {
      files: [
        { url: "Persi-2.0.0-x86_64.AppImage", size: 199 },
        { url: "https://example.test/dl/Persi-2.0.0-amd64.deb?x=1", size: 172 },
      ],
    };
    expect(
      updateFileBytes({ ...feed, downloadedFile: "/cache/pending/Persi-2.0.0-amd64.deb" }),
    ).toBe(172);
    const real = NodePath.join(dir, "update.bin");
    NodeFS.writeFileSync(real, Buffer.alloc(321));
    expect(updateFileBytes({ ...feed, downloadedFile: real })).toBe(321);
    expect(updateFileBytes({ ...feed, downloadedFile: NodePath.join(dir, "gone.bin") })).toBe(199);

    start("1.0.0", 1_000);
    noteDownloadStarted(10_000);
    noteDownloadProgress({ transferred: 172, total: 172 }, 11_000);
    noteUpdateDownloaded(
      { version: "2.0.0", ...feed, downloadedFile: "/cache/pending/Persi-2.0.0-amd64.deb" },
      12_000,
    );
    noteInstallQuit("2.0.0", 20_000);
    resetUpdateTiming();
    start("2.0.0", 22_000, 21_000);
    noteWindowReady(23_000);
    expect(file().updates[0]).toMatchObject({ bytesTotal: 172, download: "full" });
  });

  it("takes the file size from the download itself when the feed names none", () => {
    start("1.0.0", 1_000);
    noteDownloadStarted(10_000);
    noteDownloadProgress({ transferred: 500, total: 500 }, 11_000);
    noteUpdateDownloaded({ version: "2.0.0" }, 12_000);
    expect(file().pending).toMatchObject({ bytesDownloaded: 500, bytesTotal: 500 });
  });

  it("reads the update file size and tells full from differential", () => {
    expect(updateFileBytes({ files: [{ size: 10 }, { size: 20 }] })).toBe(10);
    expect(updateFileBytes({ files: [] })).toBeNull();
    expect(updateFileBytes(null)).toBeNull();
    expect(downloadKind(90, 100)).toBe("differential");
    expect(downloadKind(91, 100)).toBe("full");
    expect(downloadKind(null, 100)).toBeNull();
  });
});
