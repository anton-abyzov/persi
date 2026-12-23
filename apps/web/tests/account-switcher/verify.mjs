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

const SCENES = {
  three: {
    expect: [
      "Accounts",
      "Alex Rivera",
      "Alex at Work",
      "alex.rivera@work.example.com",
      "Needs sign-in",
      "side-project@example.com",
      "Add account",
      "Sign out",
      "Remove an account",
      "Sign out of all accounts",
    ],
    reject: ["Up to five accounts. Remove one to add another."],
  },
  full: {
    expect: ["fifth@example.com", "Up to five accounts. Remove one to add another."],
    reject: ["Add account"],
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
    await page.goto(`${origin}/?scene=${scene}&theme=${theme}`);
    await page
      .getByRole("button", { name: /^Account:/ })
      .first()
      .waitFor({ timeout: 15_000 });
    await page
      .getByRole("button", { name: /^Account:/ })
      .first()
      .click();
    await page.locator("[data-account-rows]").waitFor({ timeout: 5_000 });
    await page.waitForTimeout(400);
    const text = await page.evaluate(() => document.body.innerText);
    for (const expected of spec.expect) {
      if (!text.includes(expected)) problems.push(`${theme} ${scene}: missing "${expected}"`);
    }
    for (const rejected of spec.reject) {
      if (text.includes(rejected)) problems.push(`${theme} ${scene}: unexpected "${rejected}"`);
    }
    const current = await page.locator('[data-account-row][aria-current="true"]').count();
    if (current !== 1) problems.push(`${theme} ${scene}: ${current} current rows, want 1`);
    if (errors.length) problems.push(`${theme} ${scene}: ${errors.join("; ")}`);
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
