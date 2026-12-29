// Shared parts of the update timing proofs (update-timing-proof.mjs, deb-compression-timing.mjs
// and linux-update-proof.mjs): asset and feed names, the local feed's range requests, the marker
// a ready app writes to its trace, and the line and summary row each proof prints.
// Node built-ins only: the proofs run from a sparse checkout without dependencies.
import { appendFileSync, createReadStream, existsSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { basename, join } from "node:path";

export const STABLE_VERSION = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;

/**
 * Each measured package: its file under the release's names (Persi- from the rename on,
 * SpecWithCode- before it), the feed its updater reads, and the release run's artifact.
 */
export const KINDS = {
  nsis: { suffix: "x64.exe", feed: "latest.yml", artifact: "win-x64" },
  appimage: { suffix: "x86_64.AppImage", feed: "latest-linux.yml", artifact: "linux-x64" },
  "deb-arm64": { suffix: "arm64.deb", feed: "latest-linux-arm64.yml", artifact: "linux-arm64" },
  "deb-amd64": { suffix: "amd64.deb", feed: "latest-linux.yml", artifact: "linux-x64" },
};

export function kindOf(name) {
  const kind = KINDS[name];
  if (kind === undefined) throw new Error(`--kind must be one of ${Object.keys(KINDS).join(", ")}`);
  return kind;
}

/** The versioned file names a release may carry for `kind`, newest prefix first. */
export function assetNames(kind, version) {
  const { suffix } = kindOf(kind);
  return [`Persi-${version}-${suffix}`, `SpecWithCode-${version}-${suffix}`];
}

export function compareVersions(a, b) {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < 3; i += 1) if (pa[i] !== pb[i]) return pa[i] - pb[i];
  return 0;
}

/**
 * The newest stable release below `version` that carries a file of `kind`.
 * `releases` is [{ version, assets: [names] }] in any order.
 */
export function previousRelease(releases, version, kind) {
  const below = releases
    .filter((release) => STABLE_VERSION.test(release.version))
    .filter((release) => compareVersions(release.version, version) < 0)
    .sort((a, b) => compareVersions(b.version, a.version));
  for (const release of below) {
    const name = assetNames(kind, release.version).find((n) => release.assets.includes(n));
    if (name !== undefined) return { version: release.version, name };
  }
  return null;
}

/** The release version a release run's artifacts belong to, and which builds they hold. */
export function releaseRunArtifacts(names) {
  const builds = new Map();
  for (const name of names) {
    const match = /^windows-linux-(\d+\.\d+\.\d+)-((?:win|linux)-(?:x64|arm64))$/.exec(name);
    if (match) builds.set(match[2], match[1]);
  }
  const versions = new Set(builds.values());
  if (versions.size !== 1) return { version: null, builds: [] };
  return { version: [...versions][0], builds: [...builds.keys()].sort() };
}

const unquote = (value) => value.trim().replace(/^(['"])(.*)\1$/, "$2");

/** The version and files of an electron-updater feed (latest.yml, latest-linux*.yml). */
export function parseFeed(text) {
  const version = /^version:\s*(.+)$/m.exec(text);
  const files = [];
  let current = null;
  for (const line of text.split(/\r?\n/)) {
    const start = /^\s+-\s+url:\s*(.+)$/.exec(line);
    if (start) {
      current = { url: unquote(start[1]) };
      files.push(current);
      continue;
    }
    const field = /^\s+(sha512|size|blockMapSize):\s*(.+)$/.exec(line);
    if (field && current) {
      current[field[1]] = field[1] === "sha512" ? unquote(field[2]) : Number(unquote(field[2]));
    } else if (/^\S/.test(line)) {
      current = null;
    }
  }
  return { version: version ? unquote(version[1]) : null, files };
}

/**
 * The byte ranges of a Range header for a file of `size` bytes, inclusive, as [start, end] pairs.
 * null means no usable header: the whole file is served. An empty list means unsatisfiable.
 */
export function parseRange(header, size) {
  if (typeof header !== "string") return null;
  const match = /^bytes=(.+)$/.exec(header.trim());
  if (!match) return null;
  const ranges = [];
  for (const part of match[1].split(",")) {
    const range = /^\s*(\d*)-(\d*)\s*$/.exec(part);
    if (!range || (range[1] === "" && range[2] === "")) return null;
    let start;
    let end;
    if (range[1] === "") {
      start = Math.max(0, size - Number(range[2]));
      end = size - 1;
    } else {
      start = Number(range[1]);
      end = range[2] === "" ? size - 1 : Math.min(Number(range[2]), size - 1);
    }
    if (start <= end && start < size) ranges.push([start, end]);
  }
  return ranges;
}

/**
 * When the app first wrote "main window created" (its window opened after its backend answered)
 * after `sinceMs`, from its desktop.trace.ndjson. null when no such line yet.
 */
export function windowCreatedAfter(traceText, sinceMs) {
  let first = null;
  for (const line of traceText.split("\n")) {
    if (!line.includes("main window created")) continue;
    let record;
    try {
      record = JSON.parse(line);
    } catch {
      continue;
    }
    for (const event of record.events ?? []) {
      if (event.name !== "main window created") continue;
      const at = Number(BigInt(event.timeUnixNano) / 1_000_000n);
      if (at > sinceMs && (first === null || at < first)) first = at;
    }
  }
  return first;
}

/**
 * DisplayVersion of the installed app from `reg query <Uninstall key> /s`: the entry whose
 * DisplayName matches `displayName`. null when none.
 */
export function installedDisplayVersion(regOutput, displayName = /^(?:Persi|SpecWithCode)\b/) {
  let entry = {};
  const entries = [entry];
  for (const line of regOutput.split(/\r?\n/)) {
    if (/^HKEY_/.test(line)) {
      entry = {};
      entries.push(entry);
      continue;
    }
    const value = /^\s+(\S+)\s+REG_\w+\s+(.*)$/.exec(line);
    if (value) entry[value[1]] = value[2].trim();
  }
  const found = entries.find((e) => displayName.test(e.DisplayName ?? "") && e.DisplayVersion);
  return found?.DisplayVersion ?? null;
}

const seconds = (ms) => (ms === null || ms === undefined ? "n/a" : `${(ms / 1000).toFixed(1)} s`);

/**
 * The line and job-summary row of one measured update. Times are milliseconds from the install
 * request; download is from the check to the downloaded update, on a local feed.
 */
export function formatTiming(input) {
  const { kind, runner, from, to, downloadMs, onDiskMs, upMs, downloadedBytes, fileBytes } = input;
  const bytes =
    downloadedBytes === undefined || fileBytes === undefined
      ? ""
      : `, ${(downloadedBytes / 1e6).toFixed(1)} of ${(fileBytes / 1e6).toFixed(1)} MB fetched`;
  const line =
    `[update-timing] ${kind} on ${runner}, ${from} to ${to}: new version on disk ${seconds(onDiskMs)}, ` +
    `new app up ${seconds(upMs)} after the install started (download ${seconds(downloadMs)} from a local feed${bytes})`;
  const row = `| ${kind} | ${runner} | ${from} | ${to} | ${seconds(downloadMs)} | ${seconds(onDiskMs)} | ${seconds(upMs)} |`;
  return { line, row };
}

export const SUMMARY_HEADER = [
  "| Package | Runner | From | To | Download (local feed) | Install started to new version on disk | Install started to new app up |",
  "|---|---|---|---|---|---|---|",
].join("\n");

/** Prints the line and adds the row to the job summary; never throws. */
export function reportTiming(input, env = process.env) {
  const { line, row } = formatTiming(input);
  console.log(line);
  if (!env.GITHUB_STEP_SUMMARY) return line;
  try {
    appendFileSync(env.GITHUB_STEP_SUMMARY, `### Update time\n\n${SUMMARY_HEADER}\n${row}\n\n`);
  } catch (error) {
    console.log(`::warning::Could not write the job summary: ${error.message}`);
  }
  return line;
}

/**
 * An ar archive as dpkg-deb writes it: global header, then per member a 60-byte header (name
 * without a trailing slash) and the data padded to an even length.
 */
export function arArchive(members, mtime = 0) {
  const parts = [Buffer.from("!<arch>\n")];
  for (const { name, data } of members) {
    if (name.length > 16) throw new Error(`ar member name ${name} is longer than 16 bytes`);
    const header =
      name.padEnd(16) +
      String(mtime).padEnd(12) +
      "0".padEnd(6) +
      "0".padEnd(6) +
      "100644".padEnd(8) +
      String(data.length).padEnd(10) +
      "`\n";
    parts.push(Buffer.from(header, "ascii"), data);
    if (data.length % 2 === 1) parts.push(Buffer.from("\n"));
  }
  return Buffer.concat(parts);
}

/** The members of an ar archive (GNU names lose their trailing slash). */
export function readArArchive(buffer) {
  if (buffer.subarray(0, 8).toString("ascii") !== "!<arch>\n") throw new Error("not an ar archive");
  const members = [];
  let offset = 8;
  while (offset + 60 <= buffer.length) {
    const header = buffer.subarray(offset, offset + 60).toString("ascii");
    const name = header.slice(0, 16).trim().replace(/\/$/, "");
    const size = Number(header.slice(48, 58).trim());
    const start = offset + 60;
    members.push({ name, data: buffer.subarray(start, start + size) });
    offset = start + size + (size % 2);
  }
  return members;
}

/**
 * Serves the files in `dirs` by name, with byte ranges (single and multipart) as the differential
 * download asks for them. `served` counts the bytes sent per name.
 */
export function serveFiles(dirs, served, port, log = () => {}) {
  const server = createServer((request, response) => {
    const name = basename(decodeURIComponent(new URL(request.url, "http://x").pathname));
    const file = dirs
      .map((dir) => join(dir, name))
      .find((path) => existsSync(path) && statSync(path).isFile());
    log(
      `feed ${request.method} ${name}${request.headers.range ? ` ${request.headers.range.slice(0, 60)}` : ""}`,
    );
    if (file === undefined) {
      response.statusCode = 404;
      response.end();
      return;
    }
    const size = statSync(file).size;
    const ranges = parseRange(request.headers.range, size);
    const count = (bytes) => served.set(name, (served.get(name) ?? 0) + bytes);
    response.setHeader("accept-ranges", "bytes");
    if (ranges === null) {
      response.setHeader("content-length", size);
      if (request.method === "HEAD") return response.end();
      count(size);
      createReadStream(file).pipe(response);
    } else if (ranges.length === 0) {
      response.statusCode = 416;
      response.setHeader("content-range", `bytes */${size}`);
      response.end();
    } else if (ranges.length === 1) {
      const [start, end] = ranges[0];
      response.statusCode = 206;
      response.setHeader("content-range", `bytes ${start}-${end}/${size}`);
      response.setHeader("content-length", end - start + 1);
      if (request.method === "HEAD") return response.end();
      count(end - start + 1);
      createReadStream(file, { start, end }).pipe(response);
    } else {
      const boundary = `timing${Date.now().toString(16)}`;
      const heads = ranges.map(
        ([start, end]) =>
          `--${boundary}\r\nContent-Type: application/octet-stream\r\nContent-Range: bytes ${start}-${end}/${size}\r\n\r\n`,
      );
      const tail = `--${boundary}--\r\n`;
      const length =
        ranges.reduce(
          (sum, [start, end], i) => sum + Buffer.byteLength(heads[i]) + (end - start + 1) + 2,
          0,
        ) + Buffer.byteLength(tail);
      response.statusCode = 206;
      response.setHeader("content-type", `multipart/byteranges; boundary=${boundary}`);
      response.setHeader("content-length", length);
      if (request.method === "HEAD") return response.end();
      void (async () => {
        for (const [i, [start, end]] of ranges.entries()) {
          response.write(heads[i]);
          count(end - start + 1);
          for await (const chunk of createReadStream(file, { start, end })) {
            if (!response.write(chunk))
              await new Promise((resolve) => response.once("drain", resolve));
          }
          response.write("\r\n");
        }
        response.end(tail);
      })().catch(() => response.destroy());
    }
  });
  // Every address: the app asks for localhost, which may resolve to ::1 or 127.0.0.1.
  return new Promise((resolve) => server.listen(port, () => resolve(server)));
}
