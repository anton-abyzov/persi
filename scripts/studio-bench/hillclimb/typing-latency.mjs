#!/usr/bin/env node
// Typing latency benchmark: how long a typed character takes to reach the screen in the
// composer, on the owner-shaped fixture, with the main thread slowed the way a loaded
// machine slows it. Two or more server bundles on the same seed, in alternating order.
//
//   node scripts/studio-bench/hillclimb/typing-latency.mjs \
//     --build base=<dir>/apps/server/dist/bin.mjs --build head=<dir>/apps/server/dist/bin.mjs \
//     --out <evidence dir outside the repository> [--app-root <checkout>] [--seed-from <dir>]
//
// Each sample copies the seed (heavy scale with coordinator histories), starts the
// server and drives headless Chromium through one burst per scenario and CPU rate:
//   idle         a small thread, nothing streaming
//   others       the same, while --streaming-threads other threads stream
//   self         a thread that is streaming itself (and the others)
//   draft        idle, typing at the end of a --draft-chars draft
//   coordinator  the project page's prompt, while the others stream
//   stored       idle, but the browser already holds --stored-drafts saved drafts and as
//                long an edit log, and the typing pauses (--pause-ms every --pause-every
//                keys) so the draft store's saves land inside the burst
// A burst is --chars characters at a fixed --cadence (ms): keys are sent on the clock
// whether or not the page kept up, as a person types. --throttle lists CDP CPU slowdown
// rates (1 = this machine, 4 = a main thread that gets a quarter of the time).
// Latency bursts run with React's render audit off (it walks fibers in every commit);
// renders per key come from one extra --audit-chars burst per scenario at rate 1.
// --submit also times Enter, after the scenarios, at every rate: on an idle thread (the
// message is sent) and on a thread whose turn is running (it is queued or steers). Both
// threads run on an offline ACP stub added to the copied settings (typingSubmit.mjs);
// the seeded providers stay disabled. A refused send is reported as `blocked`, with
// Enter's own frame time. --submit-repeats 2 sends per case and rate. --profile saves a CPU profile of each burst of sample 0,
// --trace a Chromium timeline trace (style, layout and paint events) of the same bursts.
// Options: --samples 4, --chars 48, --cadence 110, --throttle 1,4, --streaming-threads 5,
// --stream-rate 2.5, --draft-chars 6000, --stored-drafts 2500, --pause-every 8,
// --pause-ms 450, --audit-chars 24, --scenarios idle,others,self,draft,coordinator
// (stored runs only when named).
// Results: <out>/samples.jsonl and <out>/summary.json (per build, scenario and rate:
// pooled percentiles over every key, medians of the per-sample percentiles, and paired
// deltas against the first build). Metric definitions: typingProbe.mjs.
// The browser is always headless.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import {
  copySeed,
  freePort,
  loadPlaywright,
  log,
  machine,
  probe,
  seed,
  sleep,
  startServer,
  startStreaming,
  stopServer,
} from "./lib.mjs";
import { openContext, waitInteractive, waitMark } from "./pageHarness.mjs";
import { settle, streamingPlan, switchInstrumentation, switchTo } from "./switchLoop.mjs";
import {
  DEFINITIONS_NOTE,
  dropSwitchKeyWatcher,
  seedStoredDrafts,
  typingProbe,
} from "./typingProbe.mjs";
import { renderCounts, rounded, stat, summarize } from "./typingReport.mjs";
import { environmentIdOf, readStoredDrafts, storedDraftNames } from "./typingStored.mjs";
import { addStubProvider, measureSubmits } from "./typingSubmit.mjs";

const here = NodePath.dirname(NodeURL.fileURLToPath(import.meta.url));
const root = NodePath.resolve(here, "../../..");
const SCENARIOS = ["idle", "others", "self", "draft", "coordinator", "stored"];
const DEFAULT_SCENARIOS = SCENARIOS.filter((name) => name !== "stored");
// Playwright maps ControlOrMeta to the browser platform's modifier.
const SELECT_ALL = "ControlOrMeta+A";
// Lowercase words and single spaces: no input rule, mention or command menu fires.
const SENTENCE =
  "the quick brown fox jumps over a lazy dog and then runs back home to rest for a while ";

function parseArgs(argv) {
  const options = {
    builds: [],
    scale: "heavy",
    samples: 4,
    out: null,
    appRoot: root,
    keep: false,
    seedFrom: null,
    chars: 48,
    cadence: 110,
    throttle: [1, 4],
    scenarios: DEFAULT_SCENARIOS,
    streamingThreads: 5,
    streamRate: 2.5,
    draftChars: 6000,
    storedDrafts: 2500,
    pauseEvery: 8,
    pauseMs: 450,
    auditChars: 24,
    submit: false,
    submitRepeats: 2,
    profile: false,
    trace: false,
  };
  for (let index = 0; index < argv.length; index++) {
    const flag = argv[index];
    const value = () => argv[++index];
    if (flag === "--build") {
      const [name, ...rest] = value().split("=");
      options.builds.push({ name, entry: NodePath.resolve(rest.join("=")) });
    } else if (flag === "--scale") options.scale = value();
    else if (flag === "--samples") options.samples = Number(value());
    else if (flag === "--out") options.out = NodePath.resolve(value());
    else if (flag === "--app-root") options.appRoot = NodePath.resolve(value());
    else if (flag === "--seed-from") options.seedFrom = NodePath.resolve(value());
    else if (flag === "--keep-state") options.keep = true;
    else if (flag === "--chars") options.chars = Number(value());
    else if (flag === "--cadence") options.cadence = Number(value());
    else if (flag === "--throttle") options.throttle = value().split(",").map(Number);
    else if (flag === "--scenarios") options.scenarios = value().split(",").filter(Boolean);
    else if (flag === "--streaming-threads") options.streamingThreads = Number(value());
    else if (flag === "--stream-rate") options.streamRate = Number(value());
    else if (flag === "--draft-chars") options.draftChars = Number(value());
    else if (flag === "--stored-drafts") options.storedDrafts = Number(value());
    else if (flag === "--pause-every") options.pauseEvery = Number(value());
    else if (flag === "--pause-ms") options.pauseMs = Number(value());
    else if (flag === "--audit-chars") options.auditChars = Number(value());
    else if (flag === "--submit") options.submit = true;
    else if (flag === "--submit-repeats") options.submitRepeats = Number(value());
    else if (flag === "--profile") options.profile = true;
    else if (flag === "--trace") options.trace = true;
    else throw new Error(`Unknown flag ${flag}`);
  }
  if (options.builds.length < 1) throw new Error("Pass at least one --build name=path");
  if (!options.out) throw new Error("Pass --out <directory outside the repository>");
  if (options.scenarios.some((name) => !SCENARIOS.includes(name)))
    throw new Error(`--scenarios takes ${SCENARIOS.join(", ")}`);
  if (options.throttle.some((rate) => !(rate >= 1))) throw new Error("--throttle rates are >= 1");
  if (!(options.storedDrafts >= 1) || !(options.pauseEvery >= 1) || !(options.pauseMs >= 0))
    throw new Error("--stored-drafts and --pause-every are >= 1, --pause-ms >= 0");
  if (!(options.auditChars >= 1)) throw new Error("--audit-chars is >= 1");
  for (const build of options.builds)
    if (!NodeFS.existsSync(build.entry)) throw new Error(`No server entry at ${build.entry}`);
  return options;
}

const options = parseArgs(process.argv.slice(2));
const burstText = SENTENCE.repeat(Math.ceil(options.chars / SENTENCE.length)).slice(
  0,
  options.chars,
);

/**
 * Sends each key on the clock, without waiting for the page to answer the one before.
 * With a rhythm, the typist also stops for `pauseMs` after every `every` keys.
 */
async function typeAtCadence(page, text, cadenceMs, rhythm = null) {
  const sent = [];
  const started = performance.now();
  for (let index = 0; index < text.length; index++) {
    const pauses = rhythm === null ? 0 : Math.floor(index / rhythm.every) * rhythm.pauseMs;
    const wait = started + index * cadenceMs + pauses - performance.now();
    if (wait > 0) await sleep(wait);
    sent.push(page.keyboard.press(text[index]).catch(() => {}));
  }
  await Promise.all(sent);
}

/**
 * One burst where the focus is. Returns the keys' latencies and what the main thread
 * did meanwhile. The CPU rate applies from 1.5 s before the first key to the last frame.
 * `audit` turns on the render audit, which adds its own work to every React commit:
 * such a burst gives render counts only, never latency.
 */
async function burst({
  page,
  cdp,
  rate,
  text = burstText,
  audit = false,
  rhythm = null,
  profileTo = null,
  traceTo = null,
}) {
  await page.evaluate((on) => window.__ty.resetAudit(on), audit);
  await cdp.send("Emulation.setCPUThrottlingRate", { rate });
  await sleep(1_500);
  if (profileTo) {
    await cdp.send("Profiler.enable");
    await cdp.send("Profiler.setSamplingInterval", { interval: 250 });
    await cdp.send("Profiler.start");
  }
  if (traceTo)
    await page
      .context()
      .browser()
      .startTracing(page, {
        path: traceTo,
        categories: [
          "devtools.timeline",
          "disabled-by-default-devtools.timeline",
          "blink.user_timing",
        ],
      });
  const from = await page.evaluate((on) => {
    window.__ty.resetAudit(on);
    return { index: window.__ty.begin(), at: performance.now() };
  }, audit);
  const before = await cdp.send("Performance.getMetrics");
  const wallStart = performance.now();
  await typeAtCadence(page, text, options.cadence, rhythm);
  // Every key is on screen, or 20 s have passed (those keys count as lost).
  await page
    .waitForFunction(
      (index) => window.__ty.keys.slice(index).every((key) => !key.tracked || key.painted !== null),
      from.index,
      { timeout: 20_000, polling: 50 },
    )
    .catch(() => {});
  const seconds = (performance.now() - wallStart) / 1000;
  const after = await cdp.send("Performance.getMetrics");
  if (traceTo) await page.context().browser().stopTracing();
  if (profileTo) {
    const { profile } = await cdp.send("Profiler.stop");
    NodeFS.writeFileSync(profileTo, JSON.stringify(profile));
    await cdp.send("Profiler.disable");
  }
  await cdp.send("Emulation.setCPUThrottlingRate", { rate: 1 });
  const page_ = await page.evaluate((from) => {
    const ty = window.__ty;
    return {
      keys: ty.keys.slice(from.index),
      audit: ty.audit,
      ...ty.collect(from.at),
      pageSeconds: (performance.now() - from.at) / 1000,
    };
  }, from);
  await page.evaluate(() => window.__ty.resetAudit(false));
  const metric = (list, name) => list.metrics.find((entry) => entry.name === name)?.value ?? 0;
  const delta = (name) => metric(after, name) - metric(before, name);
  const tracked = page_.keys.filter((key) => key.tracked);
  const shown = tracked.filter((key) => key.painted !== null);
  const total = shown.map((key) => key.painted - key.down);
  // The browser's own input-to-next-paint for the same keys (reported from 16 ms up).
  const reported = tracked.flatMap((key) => {
    const entry = page_.events.find((event) => Math.abs(event.start - key.down) < 0.5);
    return entry ? [entry.duration] : [];
  });
  const keys = Math.max(1, tracked.length);
  return {
    key: stat(total),
    wait: stat(shown.map((key) => key.seen - key.down)),
    work: stat(shown.map((key) => key.changed - key.seen)),
    frame: stat(shown.map((key) => key.painted - key.changed)),
    render: stat(shown.map((key) => key.painted - key.frameAt)),
    inp: stat(reported),
    inp_share: reported.length / keys,
    typed: tracked.length,
    lost: tracked.length - shown.length,
    untracked: page_.keys.length - tracked.length,
    busy_share: delta("TaskDuration") / seconds,
    script_share: delta("ScriptDuration") / seconds,
    layout_share: (delta("LayoutDuration") + delta("RecalcStyleDuration")) / seconds,
    blocked_ms_per_s: page_.blocking / page_.pageSeconds,
    longest_task_ms: page_.longestTask,
    commits_per_key: page_.audit.commits / keys,
    probe_full_reads: page_.fullReads,
    ...(audit ? renderCounts(page_.audit, keys) : {}),
    loafs: page_.loafs,
    raw: rounded(total),
  };
}

/**
 * Renders per key for a scenario, from a short burst at rate 1 with the audit on. The
 * caller removes what it typed.
 */
async function auditRenders(page, cdp) {
  const text = burstText.slice(0, options.auditChars);
  const result = await burst({ page, cdp, rate: 1, text, audit: true });
  return {
    renders_per_key: result.renders_per_key,
    renders_total_per_key: result.renders_total_per_key,
    top_renders: result.top_renders,
    audit_commits_per_key: result.commits_per_key,
    audit_keys: result.typed,
    audit_lost: result.lost,
  };
}

async function focusComposer(page) {
  const editor = page.getByTestId("composer-editor").first();
  await editor.click();
  await page.waitForFunction(
    () => document.activeElement?.getAttribute?.("data-testid") === "composer-editor",
    null,
    { timeout: 10_000 },
  );
}

async function clearEditor(page) {
  await page.keyboard.press(SELECT_ALL);
  await page.keyboard.press("Backspace");
  await sleep(150);
}

/** Opens a thread from the sidebar and leaves the caret in its empty composer. */
async function openThread(page, thread) {
  await switchTo(page, thread);
  await settle(page);
  await focusComposer(page);
  await clearEditor(page);
}

// Init scripts of every measured page: switchTo needs switchInstrumentation, whose own
// per-key watcher is dropped so the only probe work per key is typingProbe's.
const PAGE_SCRIPTS = [dropSwitchKeyWatcher, switchInstrumentation, typingProbe];

async function sample({ browser, build, seedDir, scratch, fixture, index }) {
  const baseDir = NodePath.join(scratch, `${build.name}-${index}`);
  copySeed(seedDir, baseDir);
  if (options.submit) addStubProvider(baseDir, process.execPath);
  const port = await freePort();
  const probePort = await freePort();
  const server = await startServer({ entry: build.entry, baseDir, port, probePort });
  const origin = `http://127.0.0.1:${port}`;
  const row = {
    build: build.name,
    sample: index,
    page_errors: 0,
    bursts: {},
    submit: {},
    streams: [],
  };
  const timeoutMs = 120_000;
  const session = { credential: server.credential, cookies: null };
  let stream = null;
  const contexts = [];
  /** A page of a new context, on the home page once it is interactive. */
  const openHome = async (extraScript = null) => {
    const context = await openContext(browser, origin, session, PAGE_SCRIPTS);
    contexts.push(context);
    if (extraScript) await context.addInitScript(extraScript.script, extraScript.arg);
    const page = await context.newPage();
    page.on("pageerror", () => row.page_errors++);
    const cdp = await context.newCDPSession(page);
    await cdp.send("Performance.enable");
    const homeText = ` chats in ${fixture.projects} projects`;
    await page.addInitScript((text) => window.__hc.watch("home", text), homeText);
    await page.goto(origin + "/", { waitUntil: "commit", timeout: timeoutMs });
    await waitInteractive(page, await waitMark(page, "home", timeoutMs));
    return { context, page, cdp };
  };
  try {
    if (!(await probe(probePort, "/writer")).writer)
      throw new Error(
        `${build.name} has no BenchEventWriter: streaming needs it (ab.sh overlays it)`,
      );
    // The streaming threads head the sidebar; the typed-in threads are the next newest.
    const others = streamingPlan(fixture, options.streamingThreads);
    const streamingIds = new Set(others.map((thread) => thread.id));
    const free = (fixture.recentThreads ?? []).filter((thread) => !streamingIds.has(thread.id));
    if (free.length < 4) throw new Error("fixture has too few recent threads");
    const [quiet, own] = free;
    const startStream = async (threads) => {
      stream = startStreaming({
        appRoot: options.appRoot,
        probePort,
        threadIds: threads.map((thread) => thread.id),
        rate: options.streamRate,
        tag: `${build.name}-${index}-${threads.length}-${Date.now() % 100000}`,
      });
      // Let the stream reach a steady state before measuring.
      await sleep(3_000);
    };
    const stopStream = async () => {
      if (stream === null) return;
      const result = await stream.stop();
      stream = null;
      row.streams.push(result);
      if (
        result.error ||
        result.failures > 0 ||
        !(result.writesPerSecondPerThread >= 0.9 * options.streamRate)
      )
        throw new Error(`streaming load off target: ${JSON.stringify(result)}`);
    };
    // Alternate the rate order by sample so neither rate always meets a warmer window.
    const rates = index % 2 === 0 ? options.throttle : options.throttle.toReversed();
    // A short unmeasured burst first: the editor's code paths are compiled before the clock runs.
    const warm = async ({ page, cdp }) => {
      await burst({ page, cdp, rate: 1, text: burstText.slice(0, 12) });
      await clearEditor(page);
    };
    // Latency bursts at every rate, then one render-audit burst for the whole scenario.
    const run = async (scenario, view, { rhythm = null, warmUp = true } = {}) => {
      const { page, cdp } = view;
      if (warmUp) await warm(view);
      const names = [];
      for (const rate of rates) {
        const name = `${scenario}@${rate}x`;
        const evidence = (kind) =>
          NodePath.join(options.out, `${build.name}-${scenario}-${rate}x.${kind}`);
        row.bursts[name] = await burst({
          page,
          cdp,
          rate,
          rhythm,
          profileTo: options.profile && index === 0 ? evidence("cpuprofile") : null,
          traceTo: options.trace && index === 0 ? evidence("trace.json") : null,
        });
        names.push(name);
        await clearEditor(page);
        await settle(page);
      }
      const audit = await auditRenders(page, cdp);
      await clearEditor(page);
      await settle(page);
      for (const name of names) Object.assign(row.bursts[name], audit);
    };

    if (options.scenarios.includes("stored")) {
      // Its own context: the saved drafts must not reach the other scenarios.
      const names = storedDraftNames(build.entry);
      const environmentId = await environmentIdOf(origin);
      const seedArg = { ...names, environmentId, count: options.storedDrafts };
      const view = await openHome({ script: seedStoredDrafts, arg: seedArg });
      await openThread(view.page, quiet);
      // The warm-up burst also proves the drafts survived the store's hydrate: once the
      // store has saved the typed draft (300 ms after the last key), the saved entry is
      // rewritten from the store's state, seeded drafts included.
      await burst({ ...view, rate: 1, text: burstText.slice(0, 12) });
      await sleep(1_500);
      const typedKey = `${environmentId}:${quiet.id}`;
      const check = await readStoredDrafts(view.page, { ...names, typedKey });
      await clearEditor(view.page);
      row.stored = {
        drafts_seeded: options.storedDrafts,
        names_from_source: names.fromSource,
        ...check,
      };
      if (check.seed_error) throw new Error(`stored: seeding failed: ${check.seed_error}`);
      if (check.typed_prompt === null)
        throw new Error(`stored: the store never saved the typed draft under ${names.draftKey}`);
      if (check.drafts_kept < options.storedDrafts)
        throw new Error(`stored: ${check.drafts_kept} of ${options.storedDrafts} drafts kept`);
      const rhythm = { every: options.pauseEvery, pauseMs: options.pauseMs };
      await run("stored", view, { rhythm, warmUp: false });
      await view.context.close();
    }
    const mainScenarios = DEFAULT_SCENARIOS.some((name) => options.scenarios.includes(name));
    if (!mainScenarios && !options.submit) return row;
    const view = await openHome();
    const { page, cdp } = view;
    if (options.scenarios.includes("idle")) {
      await openThread(page, quiet);
      await run("idle", view);
    }
    if (options.scenarios.includes("draft")) {
      await openThread(page, quiet);
      const filler = "Notes from the review, kept as one long draft before sending. ";
      await page.keyboard.insertText(
        filler.repeat(Math.ceil(options.draftChars / filler.length)).slice(0, options.draftChars),
      );
      await settle(page);
      row.draft_chars = await page.evaluate(
        () => document.activeElement?.textContent?.length ?? null,
      );
      // The draft stays for every rate: only the burst is removed between them.
      await burst({ page, cdp, rate: 1, text: burstText.slice(0, 12) });
      for (let key = 0; key < 12; key++) await page.keyboard.press("Backspace");
      const names = [];
      for (const rate of rates) {
        row.bursts[`draft@${rate}x`] = await burst({ page, cdp, rate });
        names.push(`draft@${rate}x`);
        for (let key = 0; key < burstText.length; key++) await page.keyboard.press("Backspace");
        await settle(page);
      }
      const audit = await auditRenders(page, cdp);
      const typed = Math.min(options.auditChars, burstText.length);
      for (let key = 0; key < typed; key++) await page.keyboard.press("Backspace");
      for (const name of names) Object.assign(row.bursts[name], audit);
      await clearEditor(page);
    }
    const streaming = ["others", "self", "coordinator"].some((name) =>
      options.scenarios.includes(name),
    );
    if (streaming) {
      if (options.scenarios.includes("others") || options.scenarios.includes("coordinator")) {
        await openThread(page, quiet);
        await startStream(others);
        if (options.scenarios.includes("others")) await run("others", view);
        if (options.scenarios.includes("coordinator")) {
          await page.locator("a.sws-side-row").filter({ hasText: "load-bench-1" }).first().click();
          const prompt = page.locator("#project-prompt:enabled:not([readonly])");
          await prompt.waitFor({ timeout: 20_000 });
          await prompt.click();
          await settle(page);
          await run("coordinator", view);
        }
        await stopStream();
      }
      if (options.scenarios.includes("self")) {
        await openThread(page, own);
        await startStream([own, ...others]);
        await focusComposer(page);
        await run("self", view);
        await stopStream();
      }
    }
    if (options.submit) {
      row.submit = await measureSubmits({
        page,
        cdp,
        origin,
        projectId: "load-bench-project-0",
        tag: `${build.name}-${index}`,
        rates,
        repeats: options.submitRepeats,
        focusComposer,
        clearEditor,
        shotDir: index === 0 ? options.out : null,
      });
      // Without a running turn the "running" sends are plain sends under the wrong name.
      if (!row.submit.running_state?.startsWith("running"))
        throw new Error(`submit: ${row.submit.running_state}`);
    }
  } catch (error) {
    row.error = String(error?.message ?? error).slice(0, 500);
  } finally {
    if (stream !== null) await stream.stop().catch(() => {});
    for (const context of contexts) await context.close().catch(() => {});
    await stopServer(server.child);
    if (!options.keep) NodeFS.rmSync(baseDir, { recursive: true, force: true });
  }
  return row;
}

async function main() {
  NodeFS.mkdirSync(options.out, { recursive: true });
  const scratch = NodeFS.mkdtempSync(NodePath.join(options.out, "state-"));
  const seedDir = NodePath.join(scratch, "seed");
  let fixture;
  if (options.seedFrom) {
    fixture = JSON.parse(
      NodeFS.readFileSync(NodePath.join(options.seedFrom, "fixture.json"), "utf8"),
    );
    if (fixture.scale !== options.scale || !fixture.navigation)
      throw new Error(`--seed-from holds ${fixture.scale} (navigation ${fixture.navigation})`);
    copySeed(options.seedFrom, seedDir);
    log(`reusing seed ${options.seedFrom}`);
  } else {
    log(`seeding ${options.scale} into ${seedDir}`);
    // Coordinator histories: the coordinator scenario types on a project page.
    process.env.STUDIO_BENCH_NAVIGATION = "1";
    fixture = { ...seed(options.appRoot, seedDir, options.scale), navigation: true };
    NodeFS.writeFileSync(NodePath.join(seedDir, "fixture.json"), JSON.stringify(fixture));
    log(`seeded ${fixture.threads} threads, ${fixture.events} events in ${fixture.seedMs} ms`);
  }
  if (!fixture.recentThreads) throw new Error("the typing benchmark needs --scale heavy or owner");
  const playwright = loadPlaywright(options.appRoot);
  const launch = () =>
    playwright.chromium.launch({
      headless: true,
      ...(process.env.STUDIO_TEST_CHROMIUM
        ? { executablePath: process.env.STUDIO_TEST_CHROMIUM }
        : {}),
    });
  let browser = await launch();
  const rows = [];
  const samplesFile = NodePath.join(options.out, "samples.jsonl");
  try {
    for (let index = 0; index < options.samples; index++) {
      // ABBA order: neither build always runs first on a warming machine.
      const order = index % 2 === 0 ? options.builds : options.builds.toReversed();
      for (const build of order) {
        if (!browser.isConnected()) browser = await launch();
        const row = await sample({ browser, build, seedDir, scratch, fixture, index });
        row.loadavg = machine().loadavg[0];
        rows.push(row);
        NodeFS.appendFileSync(samplesFile, JSON.stringify(row) + "\n");
        const brief = Object.entries(row.bursts)
          .map(
            ([name, burst]) =>
              `${name} ${Math.round(burst.key.p50)}/${Math.round(burst.key.p95)}` +
              (burst.lost ? ` lost ${burst.lost}` : "") +
              (burst.untracked ? ` untracked ${burst.untracked}` : ""),
          )
          .join(" | ");
        const ms = (value) => (value === null ? "none" : Math.round(value));
        const submits = ["idle", "running"]
          .flatMap((kind) => (row.submit[kind] ?? []).map((item) => [kind, item]))
          .map(([kind, item]) =>
            item.blocked
              ? `submit ${kind}@${item.rate}x blocked: ${item.blocked}`
              : `submit ${kind}@${item.rate}x clear/shown ${ms(item.clear_ms)}/${ms(item.shown_ms)}`,
          )
          .join(" | ");
        log(
          `${build.name}#${index} key p50/p95 ms: ${brief}` +
            (submits ? ` | ${submits}` : "") +
            (row.error ? ` ERROR ${row.error}` : ""),
        );
      }
    }
  } finally {
    await browser.close().catch(() => {});
    if (!options.keep) NodeFS.rmSync(scratch, { recursive: true, force: true });
  }
  const summary = {
    scale: options.scale,
    fixture: { ...fixture, recentThreads: fixture.recentThreads?.length },
    samples: options.samples,
    chars: options.chars,
    cadenceMs: options.cadence,
    throttle: options.throttle,
    scenarios: options.scenarios,
    streamingThreads: options.streamingThreads,
    streamRate: options.streamRate,
    draftChars: options.draftChars,
    storedDrafts: options.storedDrafts,
    pause: { every: options.pauseEvery, ms: options.pauseMs },
    auditChars: options.auditChars,
    builds: options.builds,
    harness: {
      appRoot: options.appRoot,
      key: NodeFS.existsSync(NodePath.join(options.appRoot, ".persi-bench-built"))
        ? NodeFS.readFileSync(NodePath.join(options.appRoot, ".persi-bench-built"), "utf8").trim()
        : null,
    },
    machine: machine(),
    definitions: DEFINITIONS_NOTE,
    result: summarize(rows, options.builds),
  };
  NodeFS.writeFileSync(
    NodePath.join(options.out, "summary.json"),
    JSON.stringify(summary, null, 2),
  );
  console.log(JSON.stringify(summary.result, null, 2));
  // Lost or untracked keys and sends that never showed are left out of the times above,
  // so a run that has any of them must not pass as a clean result.
  const incomplete = (row) =>
    Object.values(row.bursts).some((burst) => burst.lost > 0 || burst.untracked > 0) ||
    ["idle", "running"].some((kind) =>
      (row.submit?.[kind] ?? []).some((item) => item.shown_ms === null),
    );
  if (rows.some((row) => row.error || row.page_errors || incomplete(row))) process.exitCode = 1;
}

await main();
