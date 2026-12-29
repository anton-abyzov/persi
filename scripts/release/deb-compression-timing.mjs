#!/usr/bin/env node
// Times installing one .deb compressed three ways, on a throwaway CI machine:
//   xz       the release's own file (electron-builder's default, xz preset 3),
//   zst-fpm  what deb.compression "zst" builds: fpm 1.17 runs zstd with ZSTD_CLEVEL=-3, which zstd
//            reads as the fast level -3,
//   zst-19   zstd level 19, which only a repack after the build could write.
// The payload is the same in all three. Installs run in the order A B C C B A, each from a purged
// package with the page cache dropped, and the median per variant goes to the job summary.
//
//   node scripts/release/deb-compression-timing.mjs --deb Persi-X.Y.Z-amd64.deb --work dir \
//     [--build-only] [--runner label]
//
// --build-only writes the variants and prints their sizes, without dpkg (works on macOS).
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, statSync, writeFileSync, appendFileSync } from "node:fs";
import { join } from "node:path";

import { arArchive, readArArchive } from "./update-timing.mjs";

const arg = (name, fallback) => {
  const index = process.argv.indexOf(`--${name}`);
  if (index !== -1) return process.argv[index + 1];
  if (fallback !== undefined) return fallback;
  throw new Error(`--${name} is required`);
};
const log = (message) => console.log(`[deb-compression] ${message}`);

/** stdin through a compressor or decompressor, as a Buffer. */
const pipe = (command, args, input, env = {}) =>
  execFileSync(command, args, {
    input,
    env: { ...process.env, ...env },
    maxBuffer: 4 * 1024 * 1024 * 1024,
  });

const VARIANTS = {
  xz: null,
  "zst-fpm": { args: ["-q", "-c"], env: { ZSTD_CLEVEL: "-3" } },
  "zst-19": { args: ["-q", "-c", "-19", "-T0"], env: {} },
};

function buildVariants(deb, work) {
  const members = readArArchive(readFileSync(deb));
  const names = members.map((m) => m.name).join(" ");
  if (names !== "debian-binary control.tar.xz data.tar.xz")
    throw new Error(`Unexpected members: ${names}`);
  const [binary, control, data] = members;
  const controlTar = pipe("xz", ["-dc"], control.data);
  const dataTar = pipe("xz", ["-dc"], data.data);
  log(`payload ${(dataTar.length / 1e6).toFixed(1)} MB uncompressed`);
  const files = { xz: deb };
  for (const [name, variant] of Object.entries(VARIANTS)) {
    if (variant === null) continue;
    const zst = (tar) => pipe("zstd", variant.args, tar, variant.env);
    const out = join(work, `${name}.deb`);
    writeFileSync(
      out,
      arArchive([
        { name: "debian-binary", data: binary.data },
        { name: "control.tar.zst", data: zst(controlTar) },
        { name: "data.tar.zst", data: zst(dataTar) },
      ]),
    );
    files[name] = out;
  }
  for (const [name, file] of Object.entries(files)) log(`${name}: ${statSync(file).size} bytes`);
  return files;
}

const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};

function sudo(...args) {
  const result = spawnSync("sudo", ["-n", ...args], { stdio: ["ignore", "ignore", "inherit"] });
  if (result.status !== 0) throw new Error(`sudo ${args.join(" ")} exited with ${result.status}`);
}
const timed = (fn) => {
  const started = process.hrtime.bigint();
  fn();
  return Number(process.hrtime.bigint() - started) / 1e6;
};

function timeInstalls(files, runner) {
  const pkg = execFileSync("dpkg-deb", ["-f", files.xz, "Package"], { encoding: "utf8" }).trim();
  // Dependencies once, so every timed run unpacks and configures only the package itself.
  sudo("apt-get", "install", "-y", "-q", files.xz);
  sudo("dpkg", "--purge", pkg);
  const order = [...Object.keys(files), ...Object.keys(files).reverse()];
  const installs = Object.fromEntries(Object.keys(files).map((n) => [n, []]));
  const unpacks = Object.fromEntries(Object.keys(files).map((n) => [n, []]));
  for (const name of order) {
    sudo("sh", "-c", "sync; echo 3 > /proc/sys/vm/drop_caches");
    unpacks[name].push(
      timed(() =>
        execFileSync("sh", ["-c", 'dpkg-deb --fsys-tarfile "$1" > /dev/null', "sh", files[name]]),
      ),
    );
    sudo("sh", "-c", "sync; echo 3 > /proc/sys/vm/drop_caches");
    installs[name].push(timed(() => sudo("dpkg", "-i", files[name])));
    sudo("dpkg", "--purge", pkg);
    log(
      `${name}: install ${(installs[name].at(-1) / 1000).toFixed(2)} s, decompress ${(unpacks[name].at(-1) / 1000).toFixed(2)} s`,
    );
  }
  const rows = Object.keys(files).map((name) => {
    const line =
      `${name} on ${runner}: ${(statSync(files[name]).size / 1e6).toFixed(1)} MB, install ${(median(installs[name]) / 1000).toFixed(2)} s ` +
      `(runs ${installs[name].map((ms) => (ms / 1000).toFixed(2)).join(", ")}), decompress ${(median(unpacks[name]) / 1000).toFixed(2)} s`;
    console.log(`[deb-compression] ${line}`);
    return `| ${name} | ${runner} | ${(statSync(files[name]).size / 1e6).toFixed(1)} MB | ${(median(installs[name]) / 1000).toFixed(2)} s | ${installs[name].map((ms) => (ms / 1000).toFixed(2)).join(", ")} | ${(median(unpacks[name]) / 1000).toFixed(2)} s |`;
  });
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(
      process.env.GITHUB_STEP_SUMMARY,
      [
        "### .deb install time by compression",
        "",
        "| Variant | Runner | Size | Install (median) | Install runs | Decompress only (median) |",
        "|---|---|---|---|---|---|",
        ...rows,
        "",
        "",
      ].join("\n"),
    );
  }
}

try {
  const work = arg("work");
  mkdirSync(work, { recursive: true });
  const files = buildVariants(arg("deb"), work);
  if (!process.argv.includes("--build-only"))
    timeInstalls(files, arg("runner", process.env.ImageOS || "linux"));
} catch (error) {
  console.error(`::error::.deb compression timing failed: ${error.message}`);
  process.exit(1);
}
