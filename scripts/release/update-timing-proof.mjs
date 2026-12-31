#!/usr/bin/env node
// Times one real update on a throwaway CI machine: the previous release, installed as a person
// installs it, updates itself to the candidate through its own updater, from a local feed.
// Windows (NSIS) and the AppImage; the .deb has scripts/linux-update-proof.mjs.
//
//   node scripts/release/update-timing-proof.mjs fetch --kind nsis|appimage|deb-arm64|deb-amd64 \
//     --version X.Y.Z --candidate-dir dir --previous-dir dir
//   node scripts/release/update-timing-proof.mjs run --kind nsis|appimage \
//     --candidate-dir dir --previous-dir dir --evidence dir [--runner label]
//
// fetch: downloads the newest published release below the candidate that has a file of this kind
//        (and its .blockmap). Without a release run id (an empty one counts as none) it downloads
//        the candidate and its feed from the published release too; with one, the workflow has
//        downloaded that run's artifact already. A missing file is a notice and step output
//        ready=false, so the timing step skips; any other error fails.
// run:   installs the previous release, starts it with its feed pointed at a local server
//        (STUDIO_DESKTOP_MOCK_UPDATES), downloads the candidate through the app and installs it.
//        From the install request it times the new version on disk (the registry's DisplayVersion
//        after the silent NSIS install, the new AppImage file in place) and the new app up (its
//        trace's "main window created", written once its backend answered).
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import {
  assetNames,
  compareVersions,
  kindOf,
  parseFeed,
  previousRelease,
  reportTiming,
  installedDisplayVersion,
  serveFiles,
  STABLE_VERSION,
  windowCreatedAfter,
} from "./update-timing.mjs";

const command = process.argv[2];
const arg = (name, fallback) => {
  const index = process.argv.indexOf(`--${name}`);
  if (index !== -1) return process.argv[index + 1];
  if (fallback !== undefined) return fallback;
  throw new Error(`--${name} is required`);
};
const log = (message) => console.log(`[timing] ${message}`);
const fail = (message) => {
  throw new Error(message);
};

const FEED_PORT = 8599;
const CDP_PORT = 9333;
const DISPLAY = ":99";
const REPOSITORY = process.env.PUBLIC_REPOSITORY || "anton-abyzov/persi";
const UNINSTALL_KEY = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall";

const gh = (...args) =>
  execFileSync("gh", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).trim();

/** Tells the next steps whether both files are here (step output `ready`). */
const setReady = (ready) => {
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `ready=${ready}\n`);
};
/** A release without this kind's file is nothing to time: a notice, not a failure. */
const skip = (message) => {
  console.log(`::notice::Update timing skipped: ${message}`);
  setReady(false);
};

function fetchAssets() {
  const kindName = arg("kind");
  const kind = kindOf(kindName);
  const version = arg("version");
  if (!STABLE_VERSION.test(version)) fail(`${version} is not an X.Y.Z version`);
  const candidateDir = arg("candidate-dir");
  const previousDir = arg("previous-dir");
  mkdirSync(candidateDir, { recursive: true });
  mkdirSync(previousDir, { recursive: true });

  const assets = gh(
    "release",
    "view",
    `v${version}`,
    "-R",
    REPOSITORY,
    "--json",
    "assets",
    "--jq",
    ".assets[].name",
  ).split("\n");
  const name = assetNames(kindName, version).find((n) => assets.includes(n));
  if (name === undefined) return skip(`v${version} has no ${kind.suffix}`);
  if (!assets.includes(kind.feed)) return skip(`v${version} has no ${kind.feed}`);
  const patterns = [
    name,
    kind.feed,
    ...(assets.includes(`${name}.blockmap`) ? [`${name}.blockmap`] : []),
  ];
  gh(
    "release",
    "download",
    `v${version}`,
    "-R",
    REPOSITORY,
    "--clobber",
    "-D",
    candidateDir,
    ...patterns.flatMap((p) => ["-p", p]),
  );

  // The newest published release below the candidate with this kind's file; read one at a time.
  const below = gh(
    "release",
    "list",
    "-R",
    REPOSITORY,
    "-L",
    "40",
    "--exclude-pre-releases",
    "--json",
    "tagName",
    "--jq",
    ".[].tagName",
  )
    .split("\n")
    .map((tag) => tag.replace(/^v/, ""))
    .filter((v) => STABLE_VERSION.test(v) && compareVersions(v, version) < 0)
    .sort((a, b) => compareVersions(b, a));
  for (const v of below) {
    const assets = gh(
      "release",
      "view",
      `v${v}`,
      "-R",
      REPOSITORY,
      "--json",
      "assets",
      "--jq",
      ".assets[].name",
    ).split("\n");
    const found = previousRelease([{ version: v, assets }], version, kindName);
    if (found === null) continue;
    const patterns = [
      found.name,
      ...(assets.includes(`${found.name}.blockmap`) ? [`${found.name}.blockmap`] : []),
    ];
    gh(
      "release",
      "download",
      `v${v}`,
      "-R",
      REPOSITORY,
      "--clobber",
      "-D",
      previousDir,
      ...patterns.flatMap((p) => ["-p", p]),
    );
    log(`previous release ${found.version} (${found.name})`);
    setReady(true);
    return;
  }
  skip(`no published release below ${version} carries a ${kind.suffix}`);
}

// ---------------------------------------------------------------------------------------------

const until = async (what, timeoutMs, read, everyMs = 1_000) => {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    try {
      // A read that never settles (a window that went away mid-call) must not outlive the wait.
      last = await Promise.race([
        read(),
        sleep(deadline - Date.now() + everyMs).then(() => {
          throw new Error("the last read never answered");
        }),
      ]);
      if (last) return last;
    } catch (error) {
      last = String(error);
    }
    await sleep(everyMs);
  }
  return fail(`Timed out after ${timeoutMs / 1000}s waiting for ${what}. Last: ${String(last)}`);
};

/** Evaluates in the app's window over the DevTools protocol. Rejects when the app goes away. */
const evaluate = async (expression, timeoutMs = 60_000) => {
  const listed = await fetch(`http://127.0.0.1:${CDP_PORT}/json`, {
    signal: AbortSignal.timeout(10_000),
  });
  const targets = await listed.json();
  const page = targets.find((target) => target.type === "page");
  if (!page) fail("no window yet");
  const socket = new WebSocket(page.webSocketDebuggerUrl);
  return new Promise((resolve, reject) => {
    if (timeoutMs !== null) {
      setTimeout(() => {
        socket.close();
        reject(new Error(`no answer within ${timeoutMs / 1000}s`));
      }, timeoutMs).unref();
    }
    socket.onopen = () =>
      socket.send(
        JSON.stringify({
          id: 1,
          method: "Runtime.evaluate",
          params: { expression, awaitPromise: true, returnByValue: true },
        }),
      );
    socket.onmessage = (event) => {
      const message = JSON.parse(event.data);
      if (message.id !== 1) return;
      socket.close();
      if (message.result?.exceptionDetails) reject(new Error(message.result.exceptionDetails.text));
      else resolve(message.result?.result?.value);
    };
    socket.onerror = () => reject(new Error("window connection failed"));
    socket.onclose = () => reject(new Error("window connection closed"));
  });
};
const updateState = () => evaluate("window.desktopBridge.getUpdateState()");

const sha512 = (file) => createHash("sha512").update(readFileSync(file)).digest("base64");
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** Every trace file the app may write, under the current and the earlier home folder name. */
const traceFiles = () =>
  [".specwithcode", ".specweave-studio"].map((root) =>
    join(homedir(), root, "userdata", "logs", "desktop.trace.ndjson"),
  );
const windowCreatedSince = (sinceMs) => {
  for (const file of traceFiles()) {
    if (!existsSync(file)) continue;
    const at = windowCreatedAfter(readFileSync(file, "utf8"), sinceMs);
    if (at !== null) return at;
  }
  return null;
};

/** Per platform: install the previous release, find the new version on disk, check the result. */
function platformFor(kindName, candidateFile, candidateVersion) {
  if (kindName === "nsis") {
    const programs = join(
      process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local"),
      "Programs",
    );
    const findExe = () => {
      for (const dir of existsSync(programs) ? readdirSync(programs) : []) {
        const full = join(programs, dir);
        if (!statSync(full).isDirectory()) continue;
        const exe = readdirSync(full).find(
          (n) => /^SpecWithCode.*\.exe$/i.test(n) && !/^Uninstall/i.test(n),
        );
        if (exe) return join(full, exe);
      }
      return null;
    };
    let exe = null;
    return {
      install(previous) {
        const started = Date.now();
        const result = spawnSync(previous, ["/S"], { stdio: "inherit" });
        if (result.status !== 0) fail(`The previous installer exited with ${result.status}`);
        exe = findExe() ?? fail(`No installed SpecWithCode executable under ${programs}`);
        log(`installed ${exe} in ${((Date.now() - started) / 1000).toFixed(1)} s`);
        return exe;
      },
      onDisk() {
        const out =
          spawnSync("reg", ["query", UNINSTALL_KEY, "/s"], {
            encoding: "utf8",
            maxBuffer: 16 * 1024 * 1024,
          }).stdout ?? "";
        return installedDisplayVersion(out) === candidateVersion;
      },
      verify() {
        const product = execFileSync(
          "powershell",
          ["-NoProfile", "-Command", `(Get-Item -LiteralPath '${exe}').VersionInfo.ProductVersion`],
          { encoding: "utf8" },
        ).trim();
        if (!product.startsWith(candidateVersion))
          fail(`${exe} is ${product}, not ${candidateVersion}`);
        log(`${exe} is ${product}`);
      },
      stop() {
        spawnSync("taskkill", ["/F", "/T", "/IM", basename(exe ?? "SpecWithCode.exe")], {
          stdio: "ignore",
        });
      },
    };
  }
  const applications = join(homedir(), "Applications");
  let installed = null;
  let inode = null;
  const target = join(applications, basename(candidateFile.url));
  // The updater writes the new file under its own versioned name, or over a file without a version.
  const newFile = () => {
    if (existsSync(target) && target !== installed) return target;
    if (existsSync(installed) && statSync(installed).ino !== inode) return installed;
    return null;
  };
  return {
    install(previous) {
      mkdirSync(applications, { recursive: true });
      installed = join(applications, basename(previous));
      cpSync(previous, installed);
      spawnSync("chmod", ["755", installed]);
      inode = statSync(installed).ino;
      return installed;
    },
    onDisk() {
      const file = newFile();
      return file !== null && statSync(file).size === candidateFile.size;
    },
    verify() {
      const file = newFile() ?? fail("The new AppImage is gone");
      if (sha512(file) !== candidateFile.sha512) fail(`${file} is not the candidate's AppImage`);
      log(`${file} matches the feed's sha512`);
    },
    stop() {
      spawnSync("pkill", ["-f", "\\.AppImage|/tmp/\\.mount_"], { stdio: "ignore" });
    },
  };
}

async function run() {
  const kindName = arg("kind");
  if (kindName !== "nsis" && kindName !== "appimage") fail("run takes --kind nsis or appimage");
  const kind = kindOf(kindName);
  const candidateDir = arg("candidate-dir");
  const previousDir = arg("previous-dir");
  const evidence = arg("evidence");
  const runner = arg("runner", process.env.ImageOS || process.platform);
  mkdirSync(evidence, { recursive: true });

  const feed = parseFeed(readFileSync(join(candidateDir, kind.feed), "utf8"));
  const candidate = feed.version ?? fail(`${kind.feed} has no version`);
  const candidateFile =
    feed.files.find((file) => file.url.endsWith(`-${kind.suffix}`)) ??
    fail(`${kind.feed} lists no ${kind.suffix}`);
  const previousName =
    readdirSync(previousDir).find((name) =>
      new RegExp(
        `^(?:Persi|SpecWithCode)-\\d+\\.\\d+\\.\\d+-${kind.suffix.replace(".", "\\.")}$`,
      ).test(name),
    ) ?? fail(`No previous ${kind.suffix} in ${previousDir}`);
  const previous = /-(\d+\.\d+\.\d+)-/.exec(previousName)[1];
  log(
    `previous ${previous}, candidate ${candidate} (${candidateFile.url}, ${candidateFile.size} bytes)`,
  );

  const platform = platformFor(kindName, candidateFile, candidate);
  const served = new Map();
  const server = await serveFiles([candidateDir, previousDir], served, FEED_PORT, log);
  if (process.platform === "linux") {
    spawn("Xvfb", [DISPLAY, "-screen", "0", "1280x800x24"], {
      detached: true,
      stdio: "ignore",
    }).unref();
  }
  try {
    const exe = platform.install(join(previousDir, previousName));
    const output = openSync(join(evidence, "app.log"), "a");
    const app = spawn(exe, [`--remote-debugging-port=${CDP_PORT}`], {
      detached: true,
      stdio: ["ignore", output, output],
      env: {
        ...process.env,
        STUDIO_DESKTOP_MOCK_UPDATES: "true",
        STUDIO_DESKTOP_MOCK_UPDATE_SERVER_PORT: String(FEED_PORT),
        ...(process.platform === "linux" ? { DISPLAY } : {}),
      },
    });
    app.unref();
    await until(
      `the app at ${previous}`,
      180_000,
      async () => (await updateState())?.currentVersion === previous,
    );
    log(`app ${previous} is up, pid ${app.pid}`);

    const checkStarted = Date.now();
    await evaluate("window.desktopBridge.checkForUpdate()");
    await until(
      `download of ${candidate}`,
      600_000,
      async () => {
        const state = await updateState();
        if (state.downloadedVersion === candidate) return true;
        if (state.status === "error") log(`updater: ${state.message}`);
        if (state.status === "available" && state.availableVersion === candidate) {
          await evaluate("window.desktopBridge.downloadUpdate()").catch(() => undefined);
        }
        return false;
      },
      250,
    );
    const downloadMs = Date.now() - checkStarted;
    log(`downloaded ${candidate} in ${(downloadMs / 1000).toFixed(1)} s`);

    // The install request: a quit takes the window with it, so the answer may never come.
    const installStarted = Date.now();
    const answered = until("the install to be accepted", 120_000, async () => {
      const outcome = await evaluate("window.desktopBridge.installUpdate()", null).catch(
        (error) => ({
          accepted: true,
          closed: String(error),
        }),
      );
      log(`install answered: ${JSON.stringify({ ...outcome, state: undefined })}`);
      return outcome.accepted ? outcome : false;
    });
    // Awaited below; this only keeps a failure while the loop runs from ending the process.
    answered.catch(() => undefined);
    let onDiskAt = null;
    let quitAt = null;
    let upAt = null;
    await until(
      "the new version on disk and the new app up",
      300_000,
      () => {
        if (quitAt === null && !alive(app.pid)) quitAt = Date.now();
        if (onDiskAt === null && platform.onDisk()) onDiskAt = Date.now();
        if (onDiskAt !== null && upAt === null) upAt = windowCreatedSince(installStarted);
        return onDiskAt !== null && upAt !== null;
      },
      250,
    ).catch((error) =>
      fail(
        `${error.message} (on disk: ${onDiskAt !== null}, old app gone: ${quitAt !== null}, new window: ${upAt !== null})`,
      ),
    );
    // The new app is up, so the install was accepted. On Linux the old window can go away
    // without closing this connection, and the answer then never comes (1.3.51, AppImage).
    const outcome = await Promise.race([answered.catch(() => null), sleep(5_000).then(() => null)]);
    if (outcome === null) log("the old window never answered the install request");
    platform.verify();

    const timing = {
      kind: kindName === "nsis" ? "NSIS x64" : "AppImage x64",
      runner,
      from: previous,
      to: candidate,
      downloadMs,
      onDiskMs: onDiskAt - installStarted,
      upMs: upAt - installStarted,
      quitMs: quitAt === null ? null : quitAt - installStarted,
      downloadedBytes: served.get(basename(candidateFile.url)) ?? 0,
      fileBytes: candidateFile.size,
    };
    writeFileSync(join(evidence, "timing.json"), `${JSON.stringify(timing, null, 2)}\n`);
    reportTiming(timing);
  } finally {
    platform.stop();
    server.close();
    for (const file of traceFiles()) {
      const logs = dirname(file);
      if (existsSync(logs))
        cpSync(logs, join(evidence, "logs", basename(dirname(dirname(logs)))), { recursive: true });
    }
  }
}

try {
  if (command === "fetch") fetchAssets();
  else if (command === "run") await run();
  else fail("usage: update-timing-proof.mjs fetch|run --kind ...");
  process.exit(0);
} catch (error) {
  console.error(`::error::Update timing failed: ${error.message}`);
  process.exit(1);
}
