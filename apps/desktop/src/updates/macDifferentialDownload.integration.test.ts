// @effect-diagnostics nodeBuiltinImport:off -- electron-updater's own Node code runs against a real local server and files.
// @effect-diagnostics globalFetch:off -- The Squirrel.Mac stand-in fetches from MacUpdater's proxy like the real one.
// @effect-diagnostics globalConsole:off -- Prints the measured bytes for the increment's report.
import * as NodeCrypto from "node:crypto";
import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeZlib from "node:zlib";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { afterAll, beforeAll, describe, expect, it } from "@effect/vitest";
import { HostProcessArchitecture, HostProcessPlatform } from "@specweave-studio/shared/hostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import {
  downloadedFileOf,
  MAC_DIFFERENTIAL_BASE_FILE,
  prepareMacDifferentialBase,
  shareMacDifferentialBase,
} from "./macDifferentialBase.ts";
import { removeInstalledAppDownload } from "./pendingAppUpdate.ts";

/**
 * Drives electron-updater's real MacUpdater against a local range-capable server. Only what
 * Electron itself provides is replaced: `autoUpdater` (Squirrel.Mac, which here fetches the zip
 * from MacUpdater's proxy like the real one) and `net` (Node's http instead). Zips are built here
 * from generated entries; their block maps come from electron-builder's own blockmap module.
 * Windows is skipped: the app keeps a base only on macOS.
 */

const localRequire = NodeModule.createRequire(import.meta.url);
const updaterRequire = NodeModule.createRequire(localRequire.resolve("electron-updater"));
const builderRequire = NodeModule.createRequire(localRequire.resolve("electron-builder"));

// MacUpdater picks the zip for the host's own arch (MacUpdater.filterFilesForArch).
const ARCH = HostProcessArchitecture.defaultValue() === "arm64" ? "arm64" : "x64";
const zipName = (version: string) => `Persi-${version}-${ARCH}.zip`;
const join = (...parts: ReadonlyArray<string>) => NodePath.join(...parts);

// --- Zips that look like adjacent releases -------------------------------------------------

function noise(seed: number, size: number): Buffer {
  const out = Buffer.allocUnsafe(size);
  let x = seed >>> 0 || 1;
  for (let i = 0; i < size; i++) {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    out[i] = x & 0xff;
  }
  return out;
}

/** Text that deflates like code, mixed with incompressible bytes like native code. */
function entryContent(index: number, revision: number): Buffer {
  const size = 48 * 1024 + ((index * 7919) % (64 * 1024));
  const seed = index * 1_000_003 + revision * 7_919 + 17;
  const lines: string[] = [];
  for (let line = 0; lines.join("\n").length < size / 2; line++) {
    lines.push(
      `export const value${index}_${line}_${revision} = compute(${(seed + line) % 9973});`,
    );
  }
  return Buffer.concat([Buffer.from(lines.join("\n")), noise(seed, size / 2)]);
}

/** A zip of deflated entries, written the way any zip tool lays them out. */
function buildZip(entries: ReadonlyArray<{ name: string; data: Buffer }>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name);
    const packed = NodeZlib.deflateRawSync(entry.data, { level: 6 });
    const crc = NodeZlib.crc32(entry.data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(packed.length, 18);
    local.writeUInt32LE(entry.data.length, 22);
    local.writeUInt16LE(name.length, 26);
    locals.push(local, name, packed);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(packed.length, 20);
    central.writeUInt32LE(entry.data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);
    offset += local.length + name.length + packed.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

const ENTRY_COUNT = 60;
// Entries each release changes; 1.0.2 also adds one.
const CHANGED: Record<string, ReadonlyArray<number>> = {
  "1.0.1": [],
  "1.0.2": [3, 9, 17, 25, 31, 38, 44, 52],
  "1.0.3": [5, 12, 20, 33, 47, 58],
};

function releaseEntries(version: string) {
  const revisions = new Map<number, number>();
  const order = ["1.0.1", "1.0.2", "1.0.3"];
  for (const [step, release] of order.slice(0, order.indexOf(version) + 1).entries()) {
    for (const index of CHANGED[release] ?? []) revisions.set(index, step);
  }
  const count = version === "1.0.1" ? ENTRY_COUNT : ENTRY_COUNT + 1;
  const entries: Array<{ name: string; data: Buffer }> = [
    {
      name: "Persi.app/Contents/Info.plist",
      data: Buffer.from(`<plist><string>${version}</string></plist>`),
    },
  ];
  for (let index = 0; index < count; index++) {
    entries.push({
      name: `Persi.app/Contents/Resources/app/part-${index}.js`,
      data: entryContent(index, revisions.get(index) ?? 0),
    });
  }
  return entries;
}

interface Release {
  readonly version: string;
  readonly zip: Buffer;
  readonly blockmap: Buffer;
  readonly sha512: string;
}

// --- A static release server with Range support ---------------------------------------------

interface ReleaseServer {
  readonly url: string;
  publish: (version: string) => void;
  served: (file: string) => number;
  /** Range requests for the zips, by how many ranges they asked for at once. */
  rangeRequests: () => { single: number; multiple: number };
  resetCounts: () => void;
  close: () => Promise<void>;
}

async function startServer(files: Map<string, Buffer>, releases: Map<string, Release>) {
  let latest = "1.0.1";
  const served = new Map<string, number>();
  const ranges = { single: 0, multiple: 0 };
  const count = (file: string, bytes: number) => served.set(file, (served.get(file) ?? 0) + bytes);
  const manifest = () => {
    const release = releases.get(latest);
    if (release === undefined) throw new Error(`no release ${latest}`);
    return [
      `version: ${latest}`,
      "files:",
      `  - url: ${zipName(latest)}`,
      `    sha512: ${release.sha512}`,
      `    size: ${release.zip.length}`,
      `path: ${zipName(latest)}`,
      `sha512: ${release.sha512}`,
      "releaseDate: '2026-12-28T00:00:00.000Z'",
      "",
    ].join("\n");
  };
  const server = NodeHttp.createServer((request, response) => {
    const file = decodeURIComponent((request.url ?? "/").split("?")[0] ?? "/").slice(1);
    if (/^latest.*\.yml$/.test(file)) {
      response.writeHead(200, { "content-type": "text/yaml" });
      response.end(manifest());
      return;
    }
    const data = files.get(file);
    if (data === undefined) {
      response.writeHead(404);
      response.end();
      return;
    }
    const range = request.headers.range;
    if (range === undefined) {
      response.writeHead(200, { "content-length": data.length, "accept-ranges": "bytes" });
      count(file, data.length);
      response.end(data);
      return;
    }
    const parts = range
      .replace(/^bytes=/, "")
      .split(",")
      .map((part) => part.trim().split("-").map(Number) as [number, number]);
    if (parts.length === 1) {
      ranges.single++;
      const [start, end] = parts[0] as [number, number];
      response.writeHead(206, {
        "content-range": `bytes ${start}-${end}/${data.length}`,
        "content-length": end - start + 1,
        "accept-ranges": "bytes",
      });
      count(file, end - start + 1);
      response.end(data.subarray(start, end + 1));
      return;
    }
    ranges.multiple++;
    const boundary = "persi-test-boundary";
    const chunks: Buffer[] = [];
    for (const [index, [start, end]] of parts.entries()) {
      chunks.push(
        Buffer.from(
          `${index === 0 ? "" : "\r\n"}--${boundary}\r\ncontent-type: application/zip\r\n` +
            `content-range: bytes ${start}-${end}/${data.length}\r\n\r\n`,
        ),
        data.subarray(start, end + 1),
      );
      count(file, end - start + 1);
    }
    chunks.push(Buffer.from(`\r\n--${boundary}--\r\n`));
    response.writeHead(206, { "content-type": `multipart/byteranges; boundary=${boundary}` });
    response.end(Buffer.concat(chunks));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no server address");
  return {
    url: `http://127.0.0.1:${address.port}/`,
    publish: (version: string) => {
      latest = version;
    },
    served: (file: string) => served.get(file) ?? 0,
    rangeRequests: () => ({ ...ranges }),
    resetCounts: () => {
      served.clear();
      ranges.single = 0;
      ranges.multiple = 0;
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  } satisfies ReleaseServer;
}

// --- What Electron provides -----------------------------------------------------------------

/** Squirrel.Mac: fetches the zip from MacUpdater's proxy, then says it staged it. */
class FakeSquirrel extends NodeEvents.EventEmitter {
  feed: { url: string; headers: Record<string, string> } | null = null;
  fetched: string[] = [];
  setFeedURL(options: { url: string; headers: Record<string, string> }) {
    this.feed = options;
  }
  checkForUpdates() {
    void this.fetch().then(
      (sha512) => {
        this.fetched.push(sha512);
        this.emit("update-downloaded");
      },
      (error: unknown) => this.emit("error", error),
    );
  }
  quitAndInstall() {}
  private async fetch(): Promise<string> {
    if (this.feed === null) throw new Error("no feed");
    const answer = await fetch(this.feed.url, { headers: this.feed.headers });
    const { url } = (await answer.json()) as { url: string };
    const zip = Buffer.from(await (await fetch(url)).arrayBuffer());
    return NodeCrypto.createHash("sha512").update(zip).digest("base64");
  }
}

let squirrel = new FakeSquirrel();
const fakeElectron = {
  get autoUpdater() {
    return squirrel;
  },
};
type ModuleLoad = (request: string, parent: unknown, isMain: boolean) => unknown;
const moduleWithLoad = NodeModule.default as unknown as { _load: ModuleLoad };
const originalLoad = moduleWithLoad._load;

// --- The flow the app runs around each download --------------------------------------------

interface Machine {
  readonly root: string;
  readonly cacheDir: string;
}

function makeMachine(feedUrl: string): Machine {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "persi-mac-differential-"));
  NodeFS.writeFileSync(
    join(root, "app-update.yml"),
    `provider: generic\nurl: ${feedUrl}\nupdaterCacheDirName: persi-updater\n`,
  );
  return { root, cacheDir: join(root, "persi-updater") };
}

const zipsIn = (dir: string): string[] => {
  if (!NodeFS.existsSync(dir)) return [];
  return NodeFS.readdirSync(dir, { withFileTypes: true, recursive: true }).flatMap((entry) =>
    entry.isFile() && entry.name.endsWith(".zip") ? [join(entry.parentPath, entry.name)] : [],
  );
};
/** Full zips on disk in the cache: hard links count once. */
const distinctZips = (cacheDir: string) =>
  new Set(zipsIn(cacheDir).map((file) => NodeFS.statSync(file).ino)).size;
const sha512Of = (file: string) =>
  NodeCrypto.createHash("sha512").update(NodeFS.readFileSync(file)).digest("base64");

interface DownloadResult {
  readonly zipBytes: number;
  readonly rangeRequests: { single: number; multiple: number };
  readonly blockmapBytes: Record<string, number>;
  readonly squirrelSha: string | undefined;
  readonly logs: string[];
}

const download = (
  machine: Machine,
  server: ReleaseServer,
  options: {
    runningVersion: string;
    version: string;
    differential?: boolean;
    multipleRanges?: boolean;
    again?: boolean;
  },
): Effect.Effect<DownloadResult, never, FileSystem.FileSystem> =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const differential = options.differential !== false;
    const { MacUpdater } = updaterRequire("./MacUpdater.js") as {
      MacUpdater: new (options: unknown, app: unknown) => Record<string, any>;
    };
    const { ElectronHttpExecutor } = updaterRequire("./electronHttpExecutor.js") as {
      ElectronHttpExecutor: new () => object;
    };
    // Electron's net replaced by Node's http; electron-updater's own download code stays.
    class NodeHttpExecutor extends ElectronHttpExecutor {
      createRequest(requestOptions: NodeHttp.RequestOptions, callback: (r: unknown) => void) {
        return NodeHttp.request({ ...requestOptions, agent: false }, callback);
      }
    }
    squirrel = new FakeSquirrel();
    const logs: string[] = [];
    const log = (message: unknown) => logs.push(String(message));
    const updater = new MacUpdater(undefined, {
      version: options.runningVersion,
      name: "Persi",
      isPackaged: true,
      appUpdateConfigPath: join(machine.root, "app-update.yml"),
      userDataPath: machine.root,
      baseCachePath: machine.root,
      whenReady: () => Promise.resolve(),
      relaunch: () => {},
      quit: () => {},
      onQuit: () => {},
    });
    updater.httpExecutor = new NodeHttpExecutor();
    updater.logger = { info: log, warn: log, error: log, debug: log };
    updater.autoDownload = false;
    updater.autoInstallOnAppQuit = true;
    updater.disableDifferentialDownload = !differential;
    updater.setFeedURL({
      provider: "generic",
      url: server.url,
      useMultipleRangeRequest: options.multipleRanges === true,
    });
    // The app shares each download as the base from its update-downloaded handler.
    const downloads: unknown[] = [];
    updater.on("update-downloaded", (info: unknown) => downloads.push(info));
    yield* prepareMacDifferentialBase(fileSystem, join, machine.cacheDir, {
      keep: differential,
      runningVersion: options.runningVersion,
      beforeDownload: true,
    });
    server.publish(options.version);
    server.resetCounts();
    yield* Effect.promise(async () => {
      await updater.checkForUpdates();
      await updater.downloadUpdate();
      if (options.again === true) await updater.downloadUpdate();
    }).pipe(Effect.ensuring(Effect.sync(() => updater.closeServerIfExists())));
    for (const info of downloads) {
      const downloaded = downloadedFileOf(info);
      if (downloaded === null || !differential) continue;
      yield* shareMacDifferentialBase(fileSystem, join, machine.cacheDir, downloaded);
    }
    const blockmapBytes: Record<string, number> = {};
    for (const version of ["1.0.1", "1.0.2", "1.0.3"]) {
      const bytes = server.served(`${zipName(version)}.blockmap`);
      if (bytes > 0) blockmapBytes[version] = bytes;
    }
    return {
      // Payload bytes of the zip only: multipart framing and block maps are not in this number.
      zipBytes: server.served(zipName(options.version)),
      rangeRequests: server.rangeRequests(),
      blockmapBytes,
      squirrelSha: squirrel.fetched.at(-1),
      logs,
    };
  });

/** What a restart into `version` does first (DesktopUpdates.removeInstalledDownload). */
const installed = (machine: Machine, version: string, keepBase = true) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    yield* removeInstalledAppDownload(fileSystem, join, machine.cacheDir, version, keepBase);
    yield* prepareMacDifferentialBase(fileSystem, join, machine.cacheDir, {
      keep: keepBase,
      runningVersion: version,
      beforeDownload: false,
    });
  });

// --- Tests ----------------------------------------------------------------------------------

describe.skipIf(HostProcessPlatform.defaultValue() === "win32")(
  "MacUpdater differential download",
  () => {
    const releases = new Map<string, Release>();
    const files = new Map<string, Buffer>();
    const machines: Machine[] = [];
    let server: ReleaseServer;
    const measured: Record<string, string> = {};

    beforeAll(async () => {
      moduleWithLoad._load = function (request, parent, isMain) {
        if (request === "electron") return fakeElectron;
        return originalLoad.call(this, request, parent, isMain);
      };
      const { buildBlockMap } = builderRequire(
        "app-builder-lib/out/targets/blockmap/blockmap.js",
      ) as {
        buildBlockMap: (file: string, format: "gzip", out: string) => Promise<{ sha512: string }>;
      };
      const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "persi-mac-releases-"));
      for (const version of ["1.0.1", "1.0.2", "1.0.3"]) {
        const zipPath = join(dir, zipName(version));
        NodeFS.writeFileSync(zipPath, buildZip(releaseEntries(version)));
        const info = await buildBlockMap(zipPath, "gzip", `${zipPath}.blockmap`);
        const release = {
          version,
          zip: NodeFS.readFileSync(zipPath),
          blockmap: NodeFS.readFileSync(`${zipPath}.blockmap`),
          sha512: info.sha512,
        };
        expect(release.sha512).toBe(sha512Of(zipPath));
        releases.set(version, release);
        files.set(zipName(version), release.zip);
        files.set(`${zipName(version)}.blockmap`, release.blockmap);
      }
      NodeFS.rmSync(dir, { recursive: true, force: true });
      server = await startServer(files, releases);
    });

    afterAll(async () => {
      moduleWithLoad._load = originalLoad;
      await server?.close();
      for (const machine of machines) NodeFS.rmSync(machine.root, { recursive: true, force: true });
      // Printed for the increment's report.
      console.info("measured bytes served", measured);
    });

    const machine = () => {
      const made = makeMachine(server.url);
      machines.push(made);
      return made;
    };
    const sizeOf = (version: string) => releases.get(version)?.zip.length ?? 0;
    const shaOf = (version: string) => releases.get(version)?.sha512;
    const note = (label: string, result: DownloadResult, version: string) => {
      const percent = ((result.zipBytes / sizeOf(version)) * 100).toFixed(1);
      measured[label] = `${result.zipBytes} of ${sizeOf(version)} (${percent} %)`;
    };
    const expectOneBase = (cacheDir: string, version: string) => {
      expect(distinctZips(cacheDir)).toBe(1);
      expect(sha512Of(join(cacheDir, MAC_DIFFERENTIAL_BASE_FILE))).toBe(shaOf(version));
    };

    it.effect(
      "a missing base downloads in full; after the install the next release is differential",
      () =>
        Effect.gen(function* () {
          const mac = machine();
          const first = yield* download(mac, server, { runningVersion: "1.0.0", version: "1.0.1" });
          note("missing base, full download of 1.0.1", first, "1.0.1");
          expect(first.zipBytes, first.logs.join("\n")).toBe(sizeOf("1.0.1"));
          expect(first.squirrelSha).toBe(shaOf("1.0.1"));
          expectOneBase(mac.cacheDir, "1.0.1");

          // A launch of 1.0.0 before the install keeps the waiting download and its base.
          yield* installed(mac, "1.0.0");
          expectOneBase(mac.cacheDir, "1.0.1");
          expect(NodeFS.existsSync(join(mac.cacheDir, "pending", zipName("1.0.1")))).toBe(true);

          yield* installed(mac, "1.0.1");
          expect(zipsIn(mac.cacheDir)).toEqual([join(mac.cacheDir, MAC_DIFFERENTIAL_BASE_FILE)]);

          const next = yield* download(mac, server, { runningVersion: "1.0.1", version: "1.0.2" });
          note("differential 1.0.1 to 1.0.2, block map from the feed", next, "1.0.2");
          expect(next.zipBytes, next.logs.join("\n")).toBeGreaterThan(0);
          expect(next.zipBytes).toBeLessThanOrEqual(sizeOf("1.0.2") * 0.45);
          // No block map in the cache after a full download: the running release's comes from the feed.
          expect(Object.keys(next.blockmapBytes).sort()).toEqual(["1.0.1", "1.0.2"]);
          expect(next.squirrelSha).toBe(shaOf("1.0.2"));
          expectOneBase(mac.cacheDir, "1.0.2");

          yield* installed(mac, "1.0.2");
          expect(zipsIn(mac.cacheDir)).toEqual([join(mac.cacheDir, MAC_DIFFERENTIAL_BASE_FILE)]);
        }).pipe(Effect.provide(NodeServices.layer)),
    );

    it.effect("a newer download replaces one that was never installed", () =>
      Effect.gen(function* () {
        const mac = machine();
        yield* download(mac, server, { runningVersion: "1.0.0", version: "1.0.1" });
        yield* installed(mac, "1.0.1");
        // 1.0.2 is downloaded and never installed; 1.0.3 follows while 1.0.1 still runs.
        yield* download(mac, server, { runningVersion: "1.0.1", version: "1.0.2" });
        const newer = yield* download(mac, server, {
          runningVersion: "1.0.1",
          version: "1.0.3",
          again: true,
        });
        note("differential 1.0.2 (never installed) to 1.0.3", newer, "1.0.3");
        expect(newer.zipBytes, newer.logs.join("\n")).toBeLessThanOrEqual(sizeOf("1.0.3") * 0.45);
        // The base's block map came from the cache, not the running release's from the feed.
        expect(Object.keys(newer.blockmapBytes)).toEqual(["1.0.3"]);
        expect(newer.squirrelSha).toBe(shaOf("1.0.3"));
        expect(
          NodeFS.readdirSync(join(mac.cacheDir, "pending")).filter((f) => f.endsWith(".zip")),
        ).toEqual([zipName("1.0.3")]);
        // The second downloadUpdate (a restage) came from the cache and left the base whole.
        expectOneBase(mac.cacheDir, "1.0.3");
        expect(NodeFS.statSync(join(mac.cacheDir, MAC_DIFFERENTIAL_BASE_FILE)).nlink).toBe(2);
      }).pipe(Effect.provide(NodeServices.layer)),
    );

    it.effect.each([{ multipleRanges: false }, { multipleRanges: true }])(
      "a valid base with its block map downloads only changed blocks (multiple ranges $multipleRanges)",
      ({ multipleRanges }) =>
        Effect.gen(function* () {
          const mac = machine();
          yield* download(mac, server, { runningVersion: "1.0.0", version: "1.0.1" });
          yield* installed(mac, "1.0.1");
          // The block map of the base, as a differential download into 1.0.1 would have left it.
          NodeFS.writeFileSync(
            join(mac.cacheDir, "current.blockmap"),
            releases.get("1.0.1")?.blockmap ?? "",
          );
          const result = yield* download(mac, server, {
            runningVersion: "1.0.1",
            version: "1.0.2",
            multipleRanges,
          });
          note(`differential 1.0.1 to 1.0.2, multiple ranges ${multipleRanges}`, result, "1.0.2");
          expect(result.zipBytes, result.logs.join("\n")).toBeLessThanOrEqual(
            sizeOf("1.0.2") * 0.45,
          );
          expect(Object.keys(result.blockmapBytes)).toEqual(["1.0.2"]);
          // The generic feed sends one range per request unless told otherwise.
          if (multipleRanges) expect(result.rangeRequests.multiple).toBeGreaterThan(0);
          else
            expect(result.rangeRequests).toMatchObject({ single: expect.any(Number), multiple: 0 });
          expect(result.rangeRequests.single + result.rangeRequests.multiple).toBeGreaterThan(0);
          expect(result.squirrelSha).toBe(shaOf("1.0.2"));
          expectOneBase(mac.cacheDir, "1.0.2");
        }).pipe(Effect.provide(NodeServices.layer)),
    );

    it.effect("a base removed after the install ends in a full download that succeeds", () =>
      Effect.gen(function* () {
        const mac = machine();
        yield* download(mac, server, { runningVersion: "1.0.0", version: "1.0.1" });
        yield* installed(mac, "1.0.1");
        NodeFS.rmSync(join(mac.cacheDir, MAC_DIFFERENTIAL_BASE_FILE));
        const result = yield* download(mac, server, { runningVersion: "1.0.1", version: "1.0.2" });
        note("missing base after the install: full download of 1.0.2", result, "1.0.2");
        expect(result.logs.join("\n")).toContain("Unable to locate previous update.zip");
        expect(result.zipBytes).toBe(sizeOf("1.0.2"));
        expect(result.squirrelSha).toBe(shaOf("1.0.2"));
        expectOneBase(mac.cacheDir, "1.0.2");
      }).pipe(Effect.provide(NodeServices.layer)),
    );

    it.effect("a corrupt base ends in a full download that succeeds", () =>
      Effect.gen(function* () {
        const mac = machine();
        yield* download(mac, server, { runningVersion: "1.0.0", version: "1.0.1" });
        yield* installed(mac, "1.0.1");
        const base = join(mac.cacheDir, MAC_DIFFERENTIAL_BASE_FILE);
        const fd = NodeFS.openSync(base, "r+");
        NodeFS.writeSync(fd, Buffer.alloc(256 * 1024), 0, 256 * 1024, 512 * 1024);
        NodeFS.closeSync(fd);
        const result = yield* download(mac, server, { runningVersion: "1.0.1", version: "1.0.2" });
        note("corrupt base: differential attempt, then full download", result, "1.0.2");
        expect(result.logs.join("\n")).toContain("fallback to full download");
        expect(result.zipBytes).toBeGreaterThan(sizeOf("1.0.2"));
        expect(result.squirrelSha).toBe(shaOf("1.0.2"));
        expectOneBase(mac.cacheDir, "1.0.2");
      }).pipe(Effect.provide(NodeServices.layer)),
    );

    it.effect("with macDifferentialUpdates off downloads in full and keeps no base", () =>
      Effect.gen(function* () {
        const mac = machine();
        yield* download(mac, server, { runningVersion: "1.0.0", version: "1.0.1" });
        yield* installed(mac, "1.0.1");
        expect(NodeFS.existsSync(join(mac.cacheDir, MAC_DIFFERENTIAL_BASE_FILE))).toBe(true);
        const result = yield* download(mac, server, {
          runningVersion: "1.0.1",
          version: "1.0.2",
          differential: false,
        });
        note("setting off: full download of 1.0.2", result, "1.0.2");
        expect(result.zipBytes).toBe(sizeOf("1.0.2"));
        expect(result.blockmapBytes).toEqual({});
        expect(result.squirrelSha).toBe(shaOf("1.0.2"));
        expect(NodeFS.existsSync(join(mac.cacheDir, MAC_DIFFERENTIAL_BASE_FILE))).toBe(false);
        yield* installed(mac, "1.0.2", false);
        expect(zipsIn(mac.cacheDir)).toEqual([]);
      }).pipe(Effect.provide(NodeServices.layer)),
    );
  },
);
