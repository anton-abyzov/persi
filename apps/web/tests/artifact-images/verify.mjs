// Headless check that host images load in the artifact strip and the viewer, also when the
// machine is busy or a file's first URL is dead. Run after building:
//   node node_modules/vite-plus/bin/vp build --config apps/web/tests/artifact-images/vite.config.ts
//   node apps/web/tests/artifact-images/verify.mjs /absolute/owned/report-dir
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeZlib from "node:zlib";

process.env.PWDEBUG = "0";
const { chromium } = process.env.STUDIO_PLAYWRIGHT_MODULE
  ? await import(NodeURL.pathToFileURL(process.env.STUDIO_PLAYWRIGHT_MODULE).href)
  : NodeModule.createRequire(NodePath.resolve("apps/server/package.json"))("playwright-core");
const site = NodePath.resolve(
  process.env.ARTIFACT_IMAGES_SITE ?? ".artifacts/artifact-images/site",
);
const output = NodePath.resolve(process.argv[2] ?? ".artifacts/artifact-images/evidence");
await NodeFSP.mkdir(output, { recursive: true });

const TILES = 6;
// A thumbnail is smaller than the full image, so a tile shows which one it asked for.
const SIZES = { thumb: [320, 180], full: [960, 540] };
const COLOURS = {
  one: [214, 93, 72],
  two: [219, 158, 54],
  three: [88, 160, 92],
  four: [58, 142, 178],
  five: [98, 104, 196],
  six: [170, 86, 160],
};

/** A PNG chunk: length, type, data and CRC. */
function chunk(type, data) {
  const body = Buffer.concat([Buffer.from(type), data]);
  const size = Buffer.alloc(4);
  size.writeUInt32BE(data.length);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(NodeZlib.crc32(body));
  return Buffer.concat([size, body, crc]);
}

/** One flat colour with a lighter diagonal band. */
function png([width, height], colour) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8);
  const rows = Buffer.alloc(height * (1 + width * 3));
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const lift = Math.abs(x / width - y / height) < 0.2 ? 40 : 0;
      rows.set(
        colour.map((value) => Math.min(255, value + lift)),
        y * (1 + width * 3) + 1 + x * 3,
      );
    }
  }
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", header),
    chunk("IDAT", NodeZlib.deflateSync(rows)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

const SESSION = JSON.stringify({
  authenticated: true,
  auth: {
    policy: "loopback-browser",
    bootstrapMethods: ["one-time-token"],
    sessionMethods: ["browser-session-cookie"],
    sessionCookieName: "fixture",
  },
  scopes: ["orchestration:read", "filesystem:read"],
  permissions: ["orchestration:read", "filesystem:read"],
  sessionMethod: "browser-session-cookie",
});
const MIME = {
  ".js": "text/javascript",
  ".css": "text/css",
  ".woff2": "font/woff2",
  ".svg": "image/svg+xml",
  ".png": "image/png",
};
let missed = [];
const server = NodeHttp.createServer(async (req, res) => {
  const { pathname } = new URL(req.url, "http://localhost");
  try {
    if (pathname === "/api/auth/session") {
      return void res.writeHead(200, { "Content-Type": "application/json" }).end(SESSION);
    }
    const asset = /^\/api\/assets\/files\/(thumb|full)\/\d+\/capture-(\w+)\.png$/.exec(pathname);
    if (asset) {
      const body = png(SIZES[asset[1]], COLOURS[asset[2]]);
      return void res.writeHead(200, { "Content-Type": "image/png" }).end(body);
    }
    const file = NodePath.resolve(site, `.${pathname === "/" ? "/index.html" : pathname}`);
    if (!file.startsWith(site + NodePath.sep)) return void res.writeHead(403).end();
    const body = await NodeFSP.readFile(file);
    res.writeHead(200, { "Content-Type": MIME[NodePath.extname(file)] ?? "text/html" }).end(body);
  } catch {
    missed.push(pathname);
    res.writeHead(404).end();
  }
});
await new Promise((done) => server.listen(0, "127.0.0.1", done));
const origin = `http://127.0.0.1:${server.address().port}`;
const executablePath = process.env.STUDIO_TEST_CHROMIUM ?? process.env.STUDIO_CHROME;
const browser = await chromium.launch({
  headless: true,
  ...(executablePath ? { executablePath } : {}),
});

const STAGE = "[data-artifact-stage]";
const STRIP = ".viewer-thread-artifacts-list";
const RETRY = "[data-artifact-retry]";
const BUSY = "capture-one.png could not be loaded yet. The machine is busy checking files.";
const FAILED = "capture-one.png could not be loaded from the host.";
// A refused request takes 1, 2 and 4 second pauses before it settles, and a tile asks for
// two more such rounds, 5 seconds apart.
const SETTLE_MS = 60_000;
// Longer than a tile waits before it asks again.
const QUIET_MS = 8_000;
// React takes a failed image away right after its error event, not in the same frame.
const BROKEN_LIMIT_MS = 250;

/** Watches every frame: what each tile showed, and how long a broken image stayed up. */
function watchFrames() {
  const seen = { longestBrokenMs: 0, tiles: {}, retryShown: false };
  window.fixtureSeen = seen;
  const brokenSince = new Map();
  const frame = (now) => {
    for (const image of document.querySelectorAll(
      ".viewer-thread-artifacts-list img, [data-artifact-stage] img",
    )) {
      if (!image.complete || image.naturalWidth > 0) {
        brokenSince.delete(image);
        continue;
      }
      if (!brokenSince.has(image)) brokenSince.set(image, now);
      seen.longestBrokenMs = Math.max(seen.longestBrokenMs, now - brokenSince.get(image));
    }
    for (const image of brokenSince.keys()) if (!image.isConnected) brokenSince.delete(image);
    for (const tile of document.querySelectorAll("[data-strip-artifact]")) {
      const steps = (seen.tiles[tile.getAttribute("aria-label")] ??= []);
      const image = tile.querySelector("img");
      const step = !image ? "icon" : image.complete && image.naturalWidth > 0 ? "image" : "pending";
      if (steps.at(-1) !== step) steps.push(step);
    }
    seen.retryShown ||= document.querySelector("[data-artifact-retry]") !== null;
    requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
}

const readFacts = (page) =>
  page.evaluate(
    ({ stage, strip }) => {
      const read = (root) =>
        [...document.querySelectorAll(`${root} img`)].map((image) => ({
          ok: image.complete && image.naturalWidth > 0,
          width: image.naturalWidth,
        }));
      const tiles = read(strip);
      const viewer = read(stage);
      return {
        tileImages: tiles.length,
        tileIcons: document.querySelectorAll(`${strip} .artifact-card-icon`).length,
        tileWidths: [...new Set(tiles.map((image) => image.width))],
        viewerImages: viewer.length,
        viewerWidth: viewer[0]?.width ?? null,
        brokenImages: [...tiles, ...viewer].filter((image) => !image.ok).length,
        stageText: document.querySelector(stage)?.textContent ?? "",
        requests: window.fixtureRequests,
        seen: window.fixtureSeen,
      };
    },
    { stage: STAGE, strip: STRIP },
  );

/** Off-screen tiles load only once they are scrolled to. */
async function loadTiles(page) {
  for (const tile of await page.locator("[data-strip-artifact]").all()) {
    await tile.scrollIntoViewIfNeeded();
  }
  await page.waitForFunction(
    ({ strip, tiles }) => {
      const images = [...document.querySelectorAll(`${strip} img`)];
      return images.length === tiles && images.every((i) => i.complete && i.naturalWidth > 0);
    },
    { strip: STRIP, tiles: TILES },
    { timeout: SETTLE_MS },
  );
}
const viewerLoads = (page) =>
  page.waitForFunction(
    (stage) => {
      const image = document.querySelector(`${stage} img`);
      return image?.complete && image.naturalWidth > 0;
    },
    STAGE,
    { timeout: SETTLE_MS },
  );
const everyRequest = (facts, variant, count) =>
  Object.entries(facts.requests)
    .filter(([key]) => key.startsWith(`${variant}:`))
    .every(([, asked]) => asked === count);

/** What must hold whenever every image ends up loaded. */
function expectLoaded(facts, fail) {
  if (facts.tileImages !== TILES) fail(`${facts.tileImages} tile images, want ${TILES}`);
  if (facts.tileWidths.join() !== String(SIZES.thumb[0]))
    fail(`tiles are not thumbnails: widths ${facts.tileWidths}`);
  if (facts.viewerWidth !== SIZES.full[0]) fail(`viewer image width ${facts.viewerWidth}`);
  if (facts.stageText.includes("could not be loaded")) fail(`error text "${facts.stageText}"`);
}

const SCENARIOS = {
  ok: {
    themes: ["light", "dark"],
    async run({ page, fail }) {
      await viewerLoads(page);
      await loadTiles(page);
      const facts = await readFacts(page);
      expectLoaded(facts, fail);
      if (facts.seen.retryShown) fail("Try again showed");
      if (!everyRequest(facts, "thumb", 1) || !everyRequest(facts, "full", 1))
        fail("a file was asked for more than once");
    },
  },
  // Nothing is pressed: the request's own retry recovers before the viewer reports a failure.
  "busy-then-ok": {
    async run({ page, fail }) {
      await viewerLoads(page);
      await loadTiles(page);
      const facts = await readFacts(page);
      expectLoaded(facts, fail);
      if (!everyRequest(facts, "thumb", 2) || !everyRequest(facts, "full", 2))
        fail("want one refusal and one answer per file");
    },
  },
  // Nothing is pressed: each request gave up after its retries. The viewer asked again at once,
  // and each tile 5 seconds later.
  "busy-long-then-ok": {
    async run({ page, fail }) {
      await viewerLoads(page);
      await loadTiles(page);
      const facts = await readFacts(page);
      expectLoaded(facts, fail);
      if (!everyRequest(facts, "thumb", 5) || !everyRequest(facts, "full", 5))
        fail("want four refusals and one answer per file");
    },
  },
  "bytes-fail-then-ok": {
    async run({ page, fail, shoot }) {
      await loadTiles(page);
      const retry = page.locator(RETRY);
      await retry.waitFor({ timeout: SETTLE_MS });
      const before = await readFacts(page);
      if (!before.stageText.includes(FAILED)) fail(`no failure text in "${before.stageText}"`);
      if (before.viewerImages > 0) fail("the viewer kept the image that failed");
      await shoot("before-try-again");
      await retry.click();
      await viewerLoads(page);
      const facts = await readFacts(page);
      expectLoaded(facts, fail);
      if (!everyRequest(facts, "thumb", 2) || !everyRequest(facts, "full", 2))
        fail("want one dead URL and one working URL per file");
      const dead = missed.filter((path) => path.startsWith("/api/assets/gone/")).length;
      if (dead !== TILES + 1) fail(`${dead} dead URLs were loaded, want ${TILES + 1}`);
      for (const [tile, steps] of Object.entries(facts.seen.tiles)) {
        const lastIcon = steps.lastIndexOf("icon");
        if (steps.at(-1) !== "image" || lastIcon <= steps.indexOf("pending"))
          fail(`${tile} did not go from the icon to the image: ${steps.join(" > ")}`);
      }
    },
  },
  "always-busy": {
    async run({ page, fail }) {
      // The viewer asks for one more round by itself, and each tile for two.
      await page.waitForFunction(
        ({ retry, tiles }) => {
          const asked = Object.entries(window.fixtureRequests);
          const thumbs = asked.filter(([key]) => key.startsWith("thumb:"));
          return (
            window.fixtureRequests["full:capture-one.png"] >= 8 &&
            thumbs.length === tiles &&
            thumbs.every(([, count]) => count >= 12) &&
            document.querySelector(retry)?.disabled === false
          );
        },
        { retry: RETRY, tiles: TILES },
        { timeout: SETTLE_MS },
      );
      await page.waitForTimeout(QUIET_MS);
      if (!(await page.getByText(BUSY, { exact: true }).isVisible())) fail("no busy message");
      if (!(await page.getByRole("button", { name: "Try again" }).isVisible()))
        fail("no Try again button");
      const facts = await readFacts(page);
      if (facts.tileIcons !== TILES) fail(`${facts.tileIcons} tile icons, want ${TILES}`);
      if (facts.tileImages + facts.viewerImages > 0) fail("an image element is on the page");
      if (!everyRequest(facts, "thumb", 12) || !everyRequest(facts, "full", 8))
        fail(`asking did not stop: ${JSON.stringify(facts.requests)}`);
    },
  },
};

const results = [];
for (const [scenario, { themes = ["light"], run }] of Object.entries(SCENARIOS)) {
  for (const theme of themes) {
    missed = [];
    const problems = [];
    const fail = (what) => problems.push(what);
    const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } });
    page.on("pageerror", (error) => fail(`page error: ${error.message}`));
    await page.addInitScript(watchFrames);
    const shots = [];
    const shoot = async (suffix) => {
      const path = NodePath.join(
        output,
        `${[scenario, theme, suffix].filter(Boolean).join("-")}.png`,
      );
      await page.screenshot({ path });
      shots.push(NodePath.basename(path));
    };
    await page.goto(`${origin}/?scenario=${scenario}&theme=${theme}`);
    try {
      await page.waitForSelector("[data-strip-artifact]", { timeout: 15_000 });
      await run({ page, fail, shoot });
    } catch (error) {
      fail(String(error.message).split("\n")[0]);
    }
    const facts = await readFacts(page);
    if (facts.brokenImages > 0) fail(`${facts.brokenImages} broken images`);
    if (facts.seen.longestBrokenMs > BROKEN_LIMIT_MS)
      fail(`a broken image stayed up for ${facts.seen.longestBrokenMs} ms`);
    await shoot();
    await page.close();
    results.push({ scenario, theme, pass: problems.length === 0, problems, ...facts, shots });
  }
}
await browser.close();
server.close();
await NodeFSP.writeFile(NodePath.join(output, "result.json"), JSON.stringify(results, null, 2));
for (const { scenario, theme, pass, problems, ...facts } of results) {
  console.log(
    `${pass ? "pass" : "FAIL"} ${scenario} ${theme}: ${facts.tileImages} tile images, ${facts.tileIcons} icons, ${facts.viewerImages} viewer images, ${facts.brokenImages} broken${problems.map((problem) => `\n  ${problem}`).join("")}`,
  );
}
if (results.some((result) => !result.pass)) process.exit(1);
