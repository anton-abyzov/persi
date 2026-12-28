// Headless checks and screenshots of another machine's card in Settings > Machines (2081). Run
// after building:
//   node node_modules/vite-plus/bin/vp build --config apps/web/tests/machines-card/vite.config.ts
//   node apps/web/tests/machines-card/verify.mjs /absolute/owned/report-dir [before|after]
// The second argument names the screenshots, and `after` (the default) also runs the checks in
// AFTER. Set STUDIO_TEST_CHROMIUM (or STUDIO_CHROME) to a headless Chromium. Exits non-zero when
// a check fails or a scene throws.
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

const { chromium } = process.env.STUDIO_PLAYWRIGHT_MODULE
  ? await import(NodeURL.pathToFileURL(process.env.STUDIO_PLAYWRIGHT_MODULE).href)
  : NodeModule.createRequire(NodePath.resolve("apps/server/package.json"))("playwright-core");
const site = NodePath.resolve(".artifacts/machines-card/site");
const output = NodePath.resolve(process.argv[2] ?? ".artifacts/machines-card/evidence");
const stage = process.argv[3] ?? "after";
if (stage !== "before" && stage !== "after") throw new Error(`Not a stage: ${stage}`);
await NodeFSP.mkdir(output, { recursive: true });
const MIME = { ".js": "text/javascript", ".css": "text/css", ".woff2": "font/woff2" };
const server = NodeHttp.createServer(async (req, res) => {
  try {
    const pathname = new URL(req.url, "http://localhost").pathname;
    const file = NodePath.resolve(site, `.${pathname === "/" ? "/index.html" : pathname}`);
    if (!file.startsWith(site + NodePath.sep)) return void res.writeHead(403).end();
    const body = await NodeFSP.readFile(file);
    res.writeHead(200, { "Content-Type": MIME[NodePath.extname(file)] ?? "text/html" }).end(body);
  } catch {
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

const problems = [];
let passed = 0;
let pictures = 0;
const check = (name, ok, detail = "") => {
  if (ok) passed++;
  else problems.push(`${name}${detail === "" ? "" : `: ${detail}`}`);
};
const equal = (name, got, want) =>
  check(
    name,
    JSON.stringify(got) === JSON.stringify(want),
    `got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`,
  );

/** The moment mocks.tsx counts its dates from. */
const NOW = new Date("2026-12-27T15:00:00.000Z");
const LAPTOP = { width: 1280, height: 800 };
const DESKTOP = { width: 1728, height: 1117 };

/** The page's own cards, not the older card nested in one. */
const cardOf = (page, machine) =>
  page.locator(
    `[data-settings-page-scroll] li.machine-card[aria-label="${machine}"]:not(li.machine-card li)`,
  );
/** Shows what the closed card leaves out. */
const openCard = (card) => card.locator("[data-machine-fold]").first().click();
/** Shows the setup and repair part of an open card. */
async function openDetails(page, card) {
  await card.locator("[data-machine-more]").first().click();
  await page.locator("[data-connection-details]").click();
  await card.locator('[data-slot="connection-details"]').waitFor();
}

const count = (card, selector) => card.locator(selector).count();
/** Two frames: React has drawn whatever the last event caused. */
const drawn = (page) =>
  page.evaluate(
    () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))),
  );

/** What each scene shows. `readiness` is the screen line's tone; null when the card is closed. */
const SCENES = {
  "a-folded": { query: "dated", themes: ["light", "dark"], readiness: null },
  "b-open": {
    query: "dated",
    themes: ["light", "dark"],
    sizes: [LAPTOP, DESKTOP],
    open: "card",
    readiness: "missing",
  },
  "c-details": {
    query: "dated",
    themes: ["light", "dark"],
    sizes: [LAPTOP, DESKTOP],
    open: "details",
    readiness: "missing",
  },
  "d-renewable": { query: "renewable", open: "card", readiness: "missing" },
  "e-offline": { query: "offline", open: "card", readiness: "unknown", online: false },
  "f-additional": {
    query: "additional",
    machine: "Attic Linux",
    open: "card",
    readiness: "ready",
    directions: { incoming: "no", outgoing: "no" },
  },
  "g-no-manage": { query: "no-manage", open: "details", readiness: "missing" },
  "h-other-account": { query: "other-account", open: "details", readiness: "missing" },
};

/** Checks that hold only for the card before 2081, by scene. */
const BEFORE = {
  "c-details": async ({ card, name }) => {
    equal(`${name}: access step`, await count(card, '[data-setup-step="outgoing"]'), 1);
    equal(`${name}: nested card`, await count(card, "li.machine-card"), 1);
    // The nested card has its tools only while the machine counts as saved here.
    for (const tool of ["Provision", "Check readiness", "Terminal on Garden Mac"])
      equal(`${name}: ${tool}`, await card.getByRole("button", { name: tool }).count(), 1);
    const text = await card.innerText();
    check(`${name}: accounts list`, text.includes("ana@example.test"));
    check(`${name}: saved here`, text.includes("Saved here"));
  },
  "e-offline": async ({ card, name }) =>
    equal(
      `${name}: screen line`,
      await card
        .locator("[data-screen-share-readiness]")
        .getAttribute("data-screen-share-readiness"),
      "unknown",
    ),
};
/** Checks of the card 2081 builds, by scene, each with the same argument as in BEFORE. */
const AFTER = {};

/** The checks true of the card before and after 2081. */
async function always({ page, card, name, scene }) {
  equal(`${name}: one card`, await card.count(), 1);
  const open = scene.open !== undefined;
  equal(
    `${name}: directions`,
    await card
      .locator("[data-direction]")
      .evaluateAll((rows) =>
        Object.fromEntries(
          rows.map((row) => [row.dataset.direction, row.dataset.directionAllowed]),
        ),
      ),
    open ? (scene.directions ?? { incoming: "yes", outgoing: "yes" }) : {},
  );
  if (scene.online !== false)
    equal(
      `${name}: screen line`,
      await card
        .locator("[data-screen-share-readiness]")
        .evaluateAll((lines) => lines.map((line) => line.dataset.screenShareReadiness)),
      scene.readiness === null ? [] : [scene.readiness],
    );
  if (scene.readiness === "missing")
    equal(`${name}: ask button`, await count(card, "[data-screen-share-ask-setup]"), 1);

  // The sheet is the app's own, at its real size, and nothing in it is wider than it.
  const box = await page.evaluate(() => {
    const sheet = document.querySelector("[data-app-sheet]");
    const scroll = sheet.querySelector("[data-settings-page-scroll]");
    const { width, height, right } = sheet.getBoundingClientRect();
    const past = [...scroll.querySelectorAll("button, a, input, p, h3")]
      .filter((element) => element.getClientRects().length > 0)
      .filter((element) => element.getBoundingClientRect().right > right)
      .map((element) => element.textContent);
    return {
      width,
      height,
      past,
      sideways: [sheet, scroll].some((element) => element.scrollWidth > element.clientWidth),
    };
  });
  const { width, height } = page.viewportSize();
  equal(
    `${name}: sheet size`,
    [box.width, box.height],
    [Math.min(1180, width - 80), Math.min(880, height - 80)],
  );
  equal(`${name}: nothing past the sheet`, [box.past, box.sideways], [[], false]);
}

async function shoot(page, file) {
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({
    path: NodePath.join(output, `${stage}-${file}.png`),
    animations: "disabled",
  });
  pictures++;
}

/** Opens one scene on a fresh page, runs its checks, takes its pictures and reports errors. */
async function run(id, scene, theme, viewport) {
  const name = `${id} ${theme} ${viewport.width}`;
  const context = await browser.newContext({
    viewport,
    deviceScaleFactor: 2,
    // The card prints dates the reader's way.
    locale: "en-US",
    timezoneId: "UTC",
    reducedMotion: "reduce",
  });
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });
  // Nothing here talks to a server: a request elsewhere is a read the fixture forgot.
  await context.route(
    (url) => url.origin !== origin,
    (route) => {
      errors.push(`request to ${route.request().url()}`);
      return route.abort();
    },
  );
  try {
    await page.clock.setFixedTime(NOW);
    await page.goto(`${origin}/?scene=${scene.query}&theme=${theme}`);
    const card = cardOf(page, scene.machine ?? "Garden Mac");
    await card.waitFor();
    if (scene.open !== undefined) {
      await openCard(card);
      if (scene.online !== false) await card.locator("[data-screen-share-readiness]").waitFor();
      if (scene.open === "details") await openDetails(page, card);
    }
    // Menus put the focus back on their button; a picture shows the card at rest.
    await page.evaluate(() => document.activeElement?.blur());
    await page.mouse.move(0, 0);
    await drawn(page);
    const given = { page, card, name, scene };
    await always(given);
    await (stage === "before" ? BEFORE : AFTER)[id]?.(given);

    const file = `${id}-${theme}-${viewport.width}`;
    const scroll = page.locator("[data-settings-page-scroll]");
    await scroll.evaluate((element) => element.scrollTo(0, 0));
    await shoot(page, file);
    // A card longer than the sheet has a second picture of its end.
    if (await scroll.evaluate((element) => element.scrollHeight > element.clientHeight)) {
      await scroll.evaluate((element) => element.scrollTo(0, element.scrollHeight));
      await shoot(page, `${file}-end`);
    }

    // A machine off this machine's own list still has both setup steps to open.
    if (id === "f-additional") {
      await scroll.evaluate((element) => element.scrollTo(0, 0));
      await openDetails(page, card);
      equal(
        `${name}: setup steps`,
        await card
          .locator("[data-setup-step]")
          .evaluateAll((steps) => steps.map((step) => step.dataset.setupStep)),
        ["outgoing", "incoming"],
      );
    }
  } catch (error) {
    problems.push(`${name}: ${error}`);
  }
  equal(`${name}: no errors`, errors, []);
  await context.close();
}

for (const [id, scene] of Object.entries(SCENES))
  for (const viewport of scene.sizes ?? [LAPTOP])
    for (const theme of scene.themes ?? ["dark"]) await run(id, scene, theme, viewport);

await browser.close();
server.close();
if (problems.length > 0) {
  console.error(problems.join("\n"));
  console.error(`${problems.length} failed, ${passed} passed`);
  process.exit(1);
}
console.log(`${passed} checks passed, ${pictures} pictures in ${output}`);
