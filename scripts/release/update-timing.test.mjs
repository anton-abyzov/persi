import { spawnSync } from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import { createRequire } from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";

import {
  arArchive,
  assetNames,
  formatTiming,
  installedDisplayVersion,
  parseFeed,
  parseRange,
  previousRelease,
  readArArchive,
  releaseRunArtifacts,
  reportTiming,
  serveFiles,
  windowCreatedAfter,
} from "./update-timing.mjs";

const read = (path) => NodeFS.readFileSync(new URL(path, import.meta.url), "utf8");

describe("update timing", () => {
  it("names each package as the release does, before and after the rename", () => {
    expect(assetNames("nsis", "1.3.49")).toEqual([
      "Persi-1.3.49-x64.exe",
      "SpecWithCode-1.3.49-x64.exe",
    ]);
    expect(assetNames("appimage", "1.3.49")[0]).toBe("Persi-1.3.49-x86_64.AppImage");
    expect(assetNames("deb-arm64", "1.3.49")[0]).toBe("Persi-1.3.49-arm64.deb");
    expect(() => assetNames("dmg", "1.3.49")).toThrow(/--kind/);
  });

  it("takes the newest release below the candidate that has the file", () => {
    const releases = [
      { version: "1.3.50", assets: ["Persi-1.3.50-x64.exe"] },
      { version: "1.3.48", assets: ["Persi-1.3.48-amd64.deb"] },
      { version: "1.3.10", assets: ["Persi-1.3.10-x64.exe"] },
      { version: "1.3.9", assets: ["SpecWithCode-1.3.9-x64.exe"] },
    ];
    expect(previousRelease(releases, "1.3.49", "nsis")).toEqual({
      version: "1.3.10",
      name: "Persi-1.3.10-x64.exe",
    });
    expect(previousRelease(releases, "1.3.10", "nsis")).toEqual({
      version: "1.3.9",
      name: "SpecWithCode-1.3.9-x64.exe",
    });
    expect(previousRelease(releases, "1.3.9", "nsis")).toBeNull();
  });

  it("reads the version and builds of a release run from its artifacts", () => {
    expect(
      releaseRunArtifacts([
        "windows-linux-1.3.49-win-x64",
        "windows-linux-1.3.49-linux-arm64",
        "windows-linux-release-1.3.49",
        "linux-update-proof-1.3.49-ubuntu-22.04",
      ]),
    ).toEqual({ version: "1.3.49", builds: ["linux-arm64", "win-x64"] });
    expect(releaseRunArtifacts([])).toEqual({ version: null, builds: [] });
  });

  it("parses a feed with several files", () => {
    const feed = parseFeed(
      [
        "version: 1.3.49",
        "files:",
        "  - url: Persi-1.3.49-x86_64.AppImage",
        "    sha512: abc==",
        "    size: 209006000",
        "    blockMapSize: 209006",
        "  - url: Persi-1.3.49-amd64.deb",
        "    sha512: 'def=='",
        "    size: 172770748",
        "path: Persi-1.3.49-x86_64.AppImage",
        "sha512: abc==",
        "debSignature: xyz",
        "",
      ].join("\n"),
    );
    expect(feed.version).toBe("1.3.49");
    expect(feed.files).toEqual([
      {
        url: "Persi-1.3.49-x86_64.AppImage",
        sha512: "abc==",
        size: 209006000,
        blockMapSize: 209006,
      },
      { url: "Persi-1.3.49-amd64.deb", sha512: "def==", size: 172770748 },
    ]);
  });

  it("answers the byte ranges the differential download asks for", () => {
    expect(parseRange(undefined, 100)).toBeNull();
    expect(parseRange("items=0-1", 100)).toBeNull();
    expect(parseRange("bytes=0-9", 100)).toEqual([[0, 9]]);
    expect(parseRange("bytes=90-", 100)).toEqual([[90, 99]]);
    expect(parseRange("bytes=-10", 100)).toEqual([[90, 99]]);
    expect(parseRange("bytes=0-9, 20-29,95-200", 100)).toEqual([
      [0, 9],
      [20, 29],
      [95, 99],
    ]);
    expect(parseRange("bytes=200-300", 100)).toEqual([]);
  });

  it("finds the first window the new app opened after the install started", () => {
    const span = (ms) =>
      JSON.stringify({
        type: "effect-span",
        name: "desktop.window.createMain",
        events: [
          { name: "main window created", timeUnixNano: `${BigInt(ms) * 1_000_000n + 123n}` },
        ],
      });
    const trace = [span(1_000), "not json main window created", span(5_000), span(3_000), ""].join(
      "\n",
    );
    expect(windowCreatedAfter(trace, 2_000)).toBe(3_000);
    expect(windowCreatedAfter(trace, 6_000)).toBeNull();
  });

  it("reads the installed version from the uninstall entries", () => {
    const out = [
      "",
      "HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\OneDrive",
      "    DisplayName    REG_SZ    Microsoft OneDrive",
      "    DisplayVersion    REG_SZ    1.3.49",
      "",
      "HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\8d4c2a1e-guid",
      "    DisplayName    REG_SZ    Persi 1.3.48",
      "    DisplayVersion    REG_SZ    1.3.48",
      '    UninstallString    REG_SZ    "C:\\Users\\a\\AppData\\Local\\Programs\\studio\\Uninstall SpecWithCode.exe" /currentuser',
      "",
    ].join("\r\n");
    expect(installedDisplayVersion(out)).toBe("1.3.48");
    expect(installedDisplayVersion("")).toBeNull();
  });

  it("prints one line and one summary row per update", () => {
    const { line, row } = formatTiming({
      kind: "NSIS x64",
      runner: "windows-2025",
      from: "1.3.48",
      to: "1.3.49",
      downloadMs: 2_340,
      onDiskMs: 18_049,
      upMs: 27_500,
      downloadedBytes: 61_200_000,
      fileBytes: 183_000_000,
    });
    expect(line).toBe(
      "[update-timing] NSIS x64 on windows-2025, 1.3.48 to 1.3.49: new version on disk 18.0 s, new app up 27.5 s after the install started (download 2.3 s from a local feed, 61.2 of 183.0 MB fetched)",
    );
    expect(row).toBe("| NSIS x64 | windows-2025 | 1.3.48 | 1.3.49 | 2.3 s | 18.0 s | 27.5 s |");
    expect(
      formatTiming({
        kind: "deb amd64",
        runner: "ubuntu22",
        from: "a",
        to: "b",
        downloadMs: 1_000,
        onDiskMs: 9_000,
        upMs: null,
      }).row,
    ).toContain("| 9.0 s | n/a |");
  });

  it("writes the row to the job summary", () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "update-timing-"));
    const summary = NodePath.join(dir, "summary.md");
    const input = {
      kind: "deb arm64",
      runner: "ubuntu22",
      from: "1.3.48",
      to: "1.3.49",
      downloadMs: 1_000,
      onDiskMs: 9_000,
      upMs: 12_000,
    };
    reportTiming(input, { GITHUB_STEP_SUMMARY: summary });
    expect(NodeFS.readFileSync(summary, "utf8")).toContain(
      "| deb arm64 | ubuntu22 | 1.3.48 | 1.3.49 | 1.0 s | 9.0 s | 12.0 s |",
    );
    // An unwritable summary only warns.
    expect(() => reportTiming(input, { GITHUB_STEP_SUMMARY: dir })).not.toThrow();
    NodeFS.rmSync(dir, { recursive: true });
  });

  it("writes an ar archive that reads back member by member", () => {
    const members = [
      { name: "debian-binary", data: Buffer.from("2.0\n") },
      { name: "control.tar.zst", data: Buffer.from("odd") },
      { name: "data.tar.zst", data: Buffer.from("even") },
    ];
    const archive = arArchive(members);
    expect(archive.subarray(0, 8).toString()).toBe("!<arch>\n");
    expect(readArArchive(archive).map((m) => [m.name, m.data.toString()])).toEqual(
      members.map((m) => [m.name, m.data.toString()]),
    );
    // GNU ar's names end in a slash, as in fpm's .deb files.
    const gnu = Buffer.from(
      archive.toString("latin1").replace("debian-binary   ", "debian-binary/  "),
      "latin1",
    );
    expect(readArArchive(gnu)[0].name).toBe("debian-binary");
    // The system's ar lists the same members (bsdtar on macOS, binutils on Linux).
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "update-timing-ar-"));
    const file = NodePath.join(dir, "a.deb");
    NodeFS.writeFileSync(file, archive);
    const listed = spawnSync("ar", ["t", file], { encoding: "utf8" });
    if (listed.status === 0)
      expect(listed.stdout.trim().split("\n")).toEqual(members.map((m) => m.name));
    NodeFS.rmSync(dir, { recursive: true });
  });

  it("serves electron-updater's own differential download, ranges in one request", async () => {
    // The app's electron-updater, run in Node against the local feed with a plain http executor.
    const desktop = createRequire(new URL("../../apps/desktop/package.json", import.meta.url));
    const updater = NodePath.dirname(desktop.resolve("electron-updater"));
    const { GenericDifferentialDownloader } = createRequire(updater + "/")(
      "./differentialDownloader/GenericDifferentialDownloader.js",
    );
    const { CancellationToken } = createRequire(updater + "/")("builder-util-runtime");
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "update-timing-feed-"));
    const block = 4096;
    const oldData = NodeCrypto.randomBytes(block * 12);
    const newData = Buffer.from(oldData);
    for (const i of [2, 3, 7]) NodeCrypto.randomBytes(block).copy(newData, i * block);
    const grown = Buffer.concat([newData, NodeCrypto.randomBytes(block + 17)]);
    const blockMap = (data) => {
      const sizes = [];
      const checksums = [];
      for (let offset = 0; offset < data.length; offset += block) {
        const part = data.subarray(offset, offset + block);
        sizes.push(part.length);
        checksums.push(NodeCrypto.createHash("sha256").update(part).digest("base64"));
      }
      return { version: "2", files: [{ name: "file", offset: 0, checksums, sizes }] };
    };
    NodeFS.writeFileSync(NodePath.join(dir, "Persi-2.0.0-x64.exe"), grown);
    NodeFS.writeFileSync(NodePath.join(dir, "old.exe"), oldData);
    const served = new Map();
    const server = await serveFiles([dir], served, 0);
    const requests = [];
    const httpExecutor = {
      createRequest: (options, callback) => {
        requests.push(options.headers.Range ?? options.headers.range ?? "");
        return NodeHttp.request(
          {
            hostname: options.hostname,
            port: options.port,
            path: options.path,
            method: options.method ?? "GET",
            headers: options.headers,
          },
          callback,
        );
      },
      addErrorAndTimeoutHandlers: (request, reject) => request.on("error", reject),
    };
    try {
      const downloader = new GenericDifferentialDownloader(
        {
          size: grown.length,
          sha512: NodeCrypto.createHash("sha512").update(grown).digest("base64"),
        },
        httpExecutor,
        {
          newUrl: new URL(`http://127.0.0.1:${server.address().port}/Persi-2.0.0-x64.exe`),
          oldFile: NodePath.join(dir, "old.exe"),
          newFile: NodePath.join(dir, "rebuilt.exe"),
          logger: { info: () => {}, warn: () => {}, error: () => {}, debug: undefined },
          isUseMultipleRangeRequest: true,
          requestHeaders: {},
          cancellationToken: new CancellationToken(),
        },
      );
      await downloader.download(blockMap(oldData), blockMap(grown));
      expect(NodeFS.readFileSync(NodePath.join(dir, "rebuilt.exe")).equals(grown)).toBe(true);
      // Three changed blocks and the grown tail, in one multi-range request; the rest copied.
      expect(requests.some((range) => range.split(",").length > 1)).toBe(true);
      expect(served.get("Persi-2.0.0-x64.exe")).toBeLessThan(grown.length / 2);
    } finally {
      server.close();
      NodeFS.rmSync(dir, { recursive: true });
    }
  });

  it("keeps the timing workflow off every release path", () => {
    const timing = read("../../.github/workflows/update-timing.yml");
    const release = read("../../.github/workflows/release-windows-linux.yml");
    // The release only starts it, in the last step of its publish job, which may fail freely.
    const mentions = release.split("\n").filter((line) => line.includes("update-timing"));
    expect(mentions.filter((line) => !line.trim().startsWith("#"))).toHaveLength(1);
    expect(
      mentions.some((line) => /gh workflow run update-timing\.yml .* -f version=/.test(line)),
    ).toBe(true);
    expect(release).toMatch(
      /continue-on-error: true\n(?:\s+.*\n){1,5}\s+run: gh workflow run release-train\.yml/,
    );
    // GitHub starts no workflow_run for the release run, which the Actions token dispatched.
    expect(timing).not.toMatch(/^\s+(?:pull_request|push|schedule|workflow_run):/m);
    expect(timing).not.toContain("workflow_call");
    // Each measuring job is allowed to fail without failing the run.
    const jobBody = (job) => timing.split(`\n  ${job}:\n`)[1]?.split(/\n {2}\S/)[0] ?? "";
    for (const job of ["nsis", "appimage", "deb-arm64", "deb-compression"]) {
      expect(jobBody(job), job).toContain("continue-on-error: true");
    }
    // A missing release file skips the timing step instead of failing it.
    for (const job of ["nsis", "appimage", "deb-arm64"]) {
      expect(jobBody(job), job).toMatch(
        /- name: Fetch the previous release\n\s+id: fetch\n[\s\S]*- name: Time the update\n\s+if: steps\.fetch\.outputs\.ready == 'true'/,
      );
    }
    // The compression comparison runs only when asked for.
    expect(jobBody("deb-compression")).toContain("if: inputs.deb_compression\n");
    // Only runner kinds the repository already uses.
    const runners = [...timing.matchAll(/runs-on: (\S+)/g)].map((m) => m[1]);
    expect(new Set(runners)).toEqual(
      new Set(["ubuntu-24.04", "windows-2025", "ubuntu-22.04", "ubuntu-22.04-arm"]),
    );
  });
});
