// Headless screenshots and text checks of the account switcher menu (2005). Run after building:
//   node node_modules/vite-plus/bin/vp build --config apps/web/tests/account-switcher/vite.config.ts
//   node apps/web/tests/account-switcher/verify.mjs /absolute/owned/report-dir
// Set STUDIO_TEST_CHROMIUM (or STUDIO_CHROME) to a headless Chromium. Exits non-zero
// when a scene misses an expected text or throws.
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

const { chromium } = process.env.STUDIO_PLAYWRIGHT_MODULE
  ? await import(NodeURL.pathToFileURL(process.env.STUDIO_PLAYWRIGHT_MODULE).href)
  : NodeModule.createRequire(NodePath.resolve("apps/server/package.json"))("playwright-core");
const site = NodePath.resolve(".artifacts/account-switcher/site");
const output = NodePath.resolve(process.argv[2] ?? ".artifacts/account-switcher/evidence");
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

// `initials`: each row's avatar letters, so accounts that start alike are told apart.
// `quick`: the account the one-click avatar opens. `dot`: a gold unread dot on the button.
const SCENES = {
  // One account: the menu it always had, plus "Add account" beside Sign out.
  one: {
    expect: ["Alex Rivera", "Add account", "Sign out"],
    reject: ["Accounts", "Sign out of", "Remove an account"],
    initials: {},
    plain: true,
    rows: 0,
    quick: null,
    dot: false,
  },
  two: {
    expect: [
      "Alex at Work",
      "Needs sign-in",
      "Sign out of Alex Rivera",
      "Sign out of all accounts",
    ],
    reject: ["Opening"],
    initials: { main: "AR", a1: "AW" },
    quick: "a1",
    dot: false,
  },
  three: {
    expect: [
      "Accounts",
      "Alex Rivera",
      "Alex at Work",
      "alex.rivera@work.example.com",
      "Needs sign-in",
      "side-project@example.com",
      "Add account",
      "Sign out of Alex Rivera",
      "Remove an account",
      "Sign out of all accounts",
    ],
    reject: ["Up to five accounts. Remove one to add another."],
    initials: { main: "AR", a1: "AW", a2: "S" },
    quick: "a1",
    dot: true,
  },
  full: {
    expect: ["fifth@example.com", "Up to five accounts. Remove one to add another."],
    reject: ["Add account"],
    initials: { main: "AR", a1: "AW", a2: "S", a3: "FO", a4: "FI" },
    quick: "a1",
    dot: true,
  },
  opening: {
    expect: ["Opening Alex at Work…", "Opening…"],
    reject: [],
    initials: { main: "AR", a1: "AW", a2: "S" },
    quick: "a1",
    dot: true,
    busy: "a1",
  },
  narrow: {
    expect: ["Alex at Work", "Sign out of Alex Rivera"],
    reject: [],
    initials: { main: "AR", a1: "AW" },
    quick: "a1",
    dot: false,
    quickDot: true,
  },
};

const problems = [];
for (const theme of ["light", "dark"]) {
  for (const [scene, spec] of Object.entries(SCENES)) {
    const page = await browser.newPage({
      viewport: { width: 420, height: 760 },
      deviceScaleFactor: 2,
    });
    const errors = [];
    page.on("pageerror", (error) => errors.push(String(error)));
    const fail = (message) => problems.push(`${theme} ${scene}: ${message}`);
    await page.goto(`${origin}/?scene=${scene}&theme=${theme}`);
    const button = page.getByRole("button", { name: /^Account:/ }).first();
    await button.waitFor({ timeout: 15_000 });
    const closed = await page.evaluate(() => ({
      quick:
        document.querySelector("[data-account-quick-switch]")?.dataset.accountQuickSwitch ?? null,
      quickDot: !!document.querySelector("[data-account-quick-switch] [data-account-unread-dot]"),
      dot: [...document.querySelectorAll("[data-account-unread-dot]")].some(
        (dot) => !dot.closest("[data-account-quick-switch]"),
      ),
    }));
    if (closed.quick !== spec.quick) fail(`quick switch ${closed.quick}, want ${spec.quick}`);
    if (closed.dot !== spec.dot) fail(`button dot ${closed.dot}, want ${spec.dot}`);
    if (closed.quickDot !== (spec.quickDot ?? false)) fail(`quick switch dot ${closed.quickDot}`);
    await page.screenshot({
      path: NodePath.join(output, `account-switcher-${scene}-${theme}-closed.png`),
      clip: { x: 0, y: 680, width: 420, height: 80 },
    });
    await button.click();
    await page.locator(spec.rows === 0 ? "[data-account-add]" : "[data-account-rows]").waitFor({
      timeout: 5_000,
    });
    await page.waitForTimeout(400);
    const text = await page.evaluate(() => document.body.innerText);
    for (const expected of spec.expect) {
      if (!text.includes(expected)) fail(`missing "${expected}"`);
    }
    for (const rejected of spec.reject) {
      if (text.includes(rejected)) fail(`unexpected "${rejected}"`);
    }
    const rows = await page.evaluate(() =>
      [...document.querySelectorAll("[data-account-row]")].map((row) => {
        const avatar = row.querySelector("[data-account-initials]");
        return {
          id: row.dataset.accountRow,
          initials: avatar?.dataset.accountInitials ?? null,
          color: avatar?.dataset.machineColor ?? null,
          busy: row.getAttribute("aria-busy") === "true",
          current: row.getAttribute("aria-current") === "true",
        };
      }),
    );
    const current = rows.filter((row) => row.current).length;
    if (current !== (spec.rows === 0 ? 0 : 1)) fail(`${current} current rows`);
    const plainAvatar = await page
      .locator("[data-account-initials]")
      .first()
      .getAttribute("data-account-initials");
    if (spec.plain === true && plainAvatar !== "A") fail(`button avatar ${plainAvatar}, want A`);
    const hues = await page.locator("[data-machine-color]").count();
    if (spec.plain === true && hues !== 0) fail(`${hues} hued avatars with one account`);
    for (const row of rows) {
      const want = spec.initials[row.id];
      if (want !== undefined && row.initials !== want)
        fail(`${row.id} initials ${row.initials}, want ${want}`);
      if (spec.plain === true && row.color !== null) fail(`${row.id} has a hue with one account`);
    }
    const colors = rows.map((row) => row.color).filter((color) => color !== null);
    if (spec.plain !== true && new Set(colors).size !== rows.length)
      fail(`hues ${colors.join(",")} are not one per account`);
    const busy = rows.filter((row) => row.busy).map((row) => row.id);
    if (busy.join() !== (spec.busy ?? "")) fail(`busy rows ${busy.join()}`);
    // The menu stays inside the window and its rows never scroll sideways.
    const box = await page
      .locator("[data-account-add], [data-account-rows]")
      .first()
      .evaluate((node) => {
        const popup = node.closest("[role=menu]") ?? node;
        const rect = popup.getBoundingClientRect();
        return { right: rect.right, overflow: popup.scrollWidth - popup.clientWidth };
      });
    if (box.right > 420 || box.overflow > 1) fail(`menu overflows: ${JSON.stringify(box)}`);
    if (errors.length) fail(errors.join("; "));
    await page.screenshot({
      path: NodePath.join(output, `account-switcher-${scene}-${theme}.png`),
    });
    await page.close();
  }
}
await browser.close();
server.close();
if (problems.length) {
  console.error(problems.join("\n"));
  process.exit(1);
}
console.log(`ok: screenshots in ${output}`);
