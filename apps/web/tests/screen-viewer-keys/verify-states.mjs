// Headless screenshots and checks of the screen viewer without a picture (2074).
// Run after building the fixture (see verify.mjs):
//   node apps/web/tests/screen-viewer-keys/verify-states.mjs /absolute/owned/report-dir [--shots-only]
// Set STUDIO_TEST_CHROMIUM (or STUDIO_CHROME) to a headless Chromium. Exits non-zero when the
// notice is off centre or overflows, a state shows two Close buttons, or focus lands on an action.
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

const { chromium } = process.env.STUDIO_PLAYWRIGHT_MODULE
  ? await import(NodeURL.pathToFileURL(process.env.STUDIO_PLAYWRIGHT_MODULE).href)
  : NodeModule.createRequire(NodePath.resolve("apps/server/package.json"))("playwright-core");
const site = NodePath.resolve(".artifacts/screen-viewer-keys/site");
const output = NodePath.resolve(process.argv[2] ?? ".artifacts/screen-viewer-keys/states");
const shotsOnly = process.argv.includes("--shots-only");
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

const SIZES = { desktop: { width: 1440, height: 900 }, narrow: { width: 360, height: 760 } };
const SCENES = [
  "connecting",
  "waiting",
  "code",
  "locked",
  "live",
  "ended",
  "stopped",
  "refused",
  "dropped",
  "nokey",
  "keychanged",
  "claim-asking",
  "claim-failed",
  "claim-elsewhere",
];
const OVER = ["ended", "stopped", "refused", "dropped", "nokey", "keychanged"];
const problems = [];
const check = (ok, words) => void (ok ? null : problems.push(words));
const open = async (scene, theme, size) => {
  const page = await browser.newPage({ viewport: SIZES[size], deviceScaleFactor: 2 });
  page.on("pageerror", (error) => problems.push(`${scene}: ${String(error)}`));
  await page.goto(`${origin}/?scene=${scene}&theme=${theme}`);
  await page.locator("[data-screen-message],[data-screen-elsewhere]").waitFor({ timeout: 15_000 });
  return page;
};
const closes = (page) => page.getByRole("button", { name: "Close", exact: true }).count();
/** Where the notice sits in its stage, and whether anything is cut off. */
const measure = (page) =>
  page.evaluate(() => {
    const notice = document.querySelector("[data-screen-message],[data-screen-elsewhere]");
    const stage = notice.closest("[data-screen-stage]") ?? notice.parentElement;
    const a = notice.getBoundingClientRect();
    const b = stage.getBoundingClientRect();
    return {
      centre: (a.top + a.height / 2 - b.top) / b.height,
      stageHeight: b.height,
      insideX: a.left >= 0 && a.right <= window.innerWidth + 0.5,
      pageScrollsX: document.documentElement.scrollWidth > window.innerWidth,
      // The header's own button stays at the right edge, also on a row that wrapped.
      headerButtonRight: (() => {
        const button = [...document.querySelectorAll("header button")].at(-1);
        return button ? window.innerWidth - button.getBoundingClientRect().right : null;
      })(),
      header: (() => {
        const header = document.querySelector("header");
        if (header === null) return true;
        return [...header.querySelectorAll("*")].every(
          (el) => el.getBoundingClientRect().right <= window.innerWidth + 0.5,
        );
      })(),
    };
  });

for (const theme of ["dark", "light"]) {
  for (const size of Object.keys(SIZES)) {
    for (const scene of SCENES) {
      const page = await open(scene, theme, size).catch(() => null);
      if (page === null) {
        // The claim scenes exist only once the claim notice is its own view.
        check(shotsOnly, `${theme} ${size}: scene ${scene} did not render`);
        continue;
      }
      await page.screenshot({ path: NodePath.join(output, `${scene}-${size}-${theme}.png`) });
      if (!shotsOnly) {
        const at = await measure(page);
        const where = `${theme} ${size} ${scene}`;
        check(at.insideX && !at.pageScrollsX, `${where}: the notice or page overflows sideways`);
        check(at.header, `${where}: the header clips`);
        check(
          at.headerButtonRight === null || at.headerButtonRight <= 24,
          `${where}: the header button is ${at.headerButtonRight}px from the right edge`,
        );
        if (at.stageHeight >= 480)
          check(
            at.centre >= 0.4 && at.centre <= 0.5,
            `${where}: the notice centre is at ${at.centre.toFixed(3)} of the stage`,
          );
        if (OVER.includes(scene) || scene.startsWith("claim-"))
          check((await closes(page)) <= 1, `${where}: ${await closes(page)} Close buttons`);
        if (OVER.includes(scene)) check((await closes(page)) === 1, `${where}: no Close button`);
      }
      await page.close();
    }
  }
}

// A short window: the notice scrolls inside the stage instead of being cut off.
{
  const page = await browser.newPage({ viewport: { width: 360, height: 420 } });
  await page.goto(`${origin}/?scene=keychanged&theme=dark`);
  await page.locator("[data-screen-message]").waitFor({ timeout: 15_000 });
  await page.screenshot({ path: NodePath.join(output, "keychanged-short-dark.png") });
  if (!shotsOnly) {
    const close = page.getByRole("button", { name: "Close", exact: true });
    const box = await close.boundingBox();
    check(
      box !== null && box.y >= 0 && box.y + box.height <= 420,
      "short: Close is out of view in a 360x420 window before any scrolling",
    );
    check(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
      "short: the page scrolls sideways",
    );
  }
  await page.close();
}

// Ending a live view: End is pressed, the view is over, and no button holds a ring it did not earn.
for (const how of ["mouse", "keyboard"]) {
  const page = await open("live", "dark", "desktop");
  const end = page.getByRole("button", { name: "End", exact: true });
  if (how === "mouse") await end.click();
  else {
    await end.focus();
    await page.keyboard.press("Enter");
  }
  await page.locator("[data-screen-viewer='ended']").waitFor({ timeout: 5_000 });
  await page.screenshot({ path: NodePath.join(output, `ended-after-end-${how}.png`) });
  if (!shotsOnly) {
    const focus = await page.evaluate(() => {
      const active = document.activeElement;
      return {
        tag: active?.tagName ?? "",
        notice: active?.hasAttribute("data-screen-message") ?? false,
        ring:
          active === null ? false : active.matches(":focus-visible") && active.tagName === "BUTTON",
      };
    });
    check(focus.notice, `${how}: after End focus is on ${focus.tag}, not the notice`);
    check(!focus.ring, `${how}: a button shows a focus ring after End`);
    check((await closes(page)) === 1, `${how}: ${await closes(page)} Close buttons after End`);
    await page.keyboard.press("Tab");
    const first = await page.evaluate(() => document.activeElement?.textContent ?? "");
    check(first === "View again", `${how}: Tab from the notice reaches "${first}"`);
    // The ring fades in: wait for it, then read what is drawn.
    const ring = () =>
      page.evaluate(async () => {
        const active = document.activeElement;
        await Promise.all(active.getAnimations().map((animation) => animation.finished));
        return active.matches(":focus-visible") && getComputedStyle(active).boxShadow !== "none";
      });
    check(await ring(), `${how}: View again shows no keyboard focus ring`);
    await page.screenshot({ path: NodePath.join(output, `ended-tab-view-again-${how}.png`) });
    await page.keyboard.press("Tab");
    check(await ring(), `${how}: Close shows no keyboard focus ring`);
    await page.keyboard.press("Enter");
    check(
      (await page.evaluate(() => window.calls.closed)) === 1,
      `${how}: Close by keyboard did not close`,
    );
    await page.keyboard.press("Shift+Tab");
    await page.keyboard.press("Enter");
    check(
      (await page.evaluate(() => window.calls.retried)) === 1,
      `${how}: View again by keyboard did not retry`,
    );
  }
  await page.close();
}

await browser.close();
server.close();
if (problems.length > 0) {
  console.error(problems.join("\n"));
  process.exit(1);
}
console.log(
  `screen viewer states: ${shotsOnly ? "shots saved" : "all checks passed"} in ${output}`,
);
