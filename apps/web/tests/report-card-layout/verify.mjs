// Headless layout check of the thread's report cards (1994). A card is as wide as its thread
// pane, which can be 300px inside a 1600px window, so the header is measured at pane widths
// from 240px to 960px in a wide window, and in phone viewports, in light and dark:
//   - the title is at least 120px wide and at most 2 lines tall;
//   - every header button is inside the card and no two overlap;
//   - the header does not scroll sideways;
//   - a pane of the same width lays out the same in an 800px and a 1600px window.
// Run after building (always headless):
//   node node_modules/vite-plus/bin/vp build --config apps/web/tests/report-card-layout/vite.config.ts
//   node apps/web/tests/report-card-layout/verify.mjs /absolute/evidence-dir [name-prefix]
// Exits 1 when a check fails; the screenshots and probe.json are written either way.
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

const { chromium } = process.env.STUDIO_PLAYWRIGHT_MODULE
  ? await import(NodeURL.pathToFileURL(process.env.STUDIO_PLAYWRIGHT_MODULE).href)
  : NodeModule.createRequire(NodePath.resolve("apps/server/package.json"))("playwright-core");
const site = NodePath.resolve(".artifacts/report-card-layout/site");
const output = NodePath.resolve(process.argv[2] ?? ".artifacts/report-card-layout/evidence");
const prefix = process.argv[3] ?? "report-card";
await NodeFSP.mkdir(output, { recursive: true });

const PANE_WIDTHS = [240, 280, 300, 340, 380, 420, 480, 520, 560, 640, 720, 840, 960];
const PANE_SHOTS = new Set([300, 420, 560, 720, 960]);
const PHONES = [320, 375, 430];
const TITLE_FLOOR = 120;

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

/** Each card's header, measured relative to the card. */
const measure = () =>
  [...document.querySelectorAll("#pane > [data-case]")].map((box) => {
    const card = box.querySelector(".html-report-card").getBoundingClientRect();
    const head = box.querySelector(".html-report-card-head");
    const title = head.querySelector(".html-report-card-title");
    const rect = (el) => {
      const r = el.getBoundingClientRect();
      const round = (n) => Math.round(n * 10) / 10;
      return {
        left: round(r.left - card.left),
        top: round(r.top - card.top),
        right: round(r.right - card.left),
        bottom: round(r.bottom - card.top),
      };
    };
    return {
      name: box.dataset.case,
      cardWidth: Math.round(card.width * 10) / 10,
      headOverflow: head.scrollWidth - head.clientWidth,
      title: rect(title),
      titleLines: Math.round(
        title.getBoundingClientRect().height / parseFloat(getComputedStyle(title).lineHeight),
      ),
      buttons: [...head.querySelectorAll("button")].map((button) => ({
        label: button.textContent.trim(),
        ...rect(button),
      })),
    };
  });

function check(cards, where, problems) {
  for (const card of cards) {
    const at = `${where} ${card.name}`;
    const titleWidth = card.title.right - card.title.left;
    if (titleWidth < TITLE_FLOOR)
      problems.push(`${at}: title is ${titleWidth}px wide (floor ${TITLE_FLOOR}px)`);
    if (card.titleLines > 2) problems.push(`${at}: title takes ${card.titleLines} lines`);
    if (card.headOverflow > 1) problems.push(`${at}: header overflows by ${card.headOverflow}px`);
    for (const [index, button] of card.buttons.entries()) {
      if (button.left < -0.5 || button.right > card.cardWidth + 0.5)
        problems.push(`${at}: "${button.label}" leaves the card (${button.left}..${button.right})`);
      const overlaps = (other) =>
        button.left < other.right - 0.5 &&
        other.left < button.right - 0.5 &&
        button.top < other.bottom - 0.5 &&
        other.top < button.bottom - 0.5;
      if (overlaps(card.title)) problems.push(`${at}: "${button.label}" overlaps the title`);
      for (const other of card.buttons.slice(index + 1))
        if (overlaps(other)) problems.push(`${at}: "${button.label}" overlaps "${other.label}"`);
    }
  }
}

const problems = [];
const probe = {};
for (const theme of ["light", "dark"]) {
  const open = async (viewport) => {
    const page = await browser.newPage({ viewport, deviceScaleFactor: 2 });
    page.on("pageerror", (error) => problems.push(`${theme}: page error ${error}`));
    await page.goto(`${origin}/?theme=${theme}`);
    await page.locator(".html-report-card").first().waitFor({ timeout: 15_000 });
    await page.evaluate(() => document.fonts.ready);
    return page;
  };

  // Phones: the pane is the viewport less the chat lane's padding.
  for (const width of PHONES) {
    const page = await open({ width, height: 900 });
    const cards = await page.evaluate(measure);
    probe[`${theme}/phone-${width}`] = cards;
    check(cards, `${theme} phone ${width}px`, problems);
    await page.screenshot({
      path: NodePath.join(output, `${prefix}-phone-${width}-${theme}.png`),
      fullPage: true,
    });
    await page.close();
  }

  // A thread pane of each width inside a wide window.
  const page = await open({ width: 1600, height: 900 });
  const atPane = async (width) => {
    await page.evaluate((px) => {
      document.querySelector("#pane").style.width = `${px}px`;
    }, width);
    return page.evaluate(measure);
  };
  for (const width of PANE_WIDTHS) {
    const cards = await atPane(width);
    probe[`${theme}/pane-${width}`] = cards;
    check(cards, `${theme} pane ${width}px`, problems);
    if (PANE_SHOTS.has(width))
      await page.locator("#pane").screenshot({
        path: NodePath.join(output, `${prefix}-pane-${width}-${theme}.png`),
      });
  }
  // The header follows the card's width, not the window's: a pane of the same width lays
  // out the same in a narrower window. (A phone is not compared this way, since the app's
  // buttons are larger below 640px; it passes the checks above on its own.)
  await page.setViewportSize({ width: 800, height: 900 });
  const same = (list) => JSON.stringify(list.map(({ title, buttons }) => ({ title, buttons })));
  for (const width of PANE_WIDTHS.filter((px) => px <= 720)) {
    const cards = await atPane(width);
    if (same(cards) !== same(probe[`${theme}/pane-${width}`]))
      problems.push(`${theme}: a ${width}px pane differs between an 800px and a 1600px window`);
  }
  await page.close();
}
await browser.close();
server.close();
await NodeFSP.writeFile(
  NodePath.join(output, `${prefix}-probe.json`),
  JSON.stringify({ problems, probe }, null, 1),
);
if (problems.length > 0) {
  console.error(`${problems.length} layout problems:\n${problems.slice(0, 40).join("\n")}`);
  process.exit(1);
}
console.log(`report card layout ok: ${Object.keys(probe).length} sizes, evidence in ${output}`);
