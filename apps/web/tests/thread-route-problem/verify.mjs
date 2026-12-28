// Headless check of a thread's page when it cannot show a conversation, in
// each state, light and dark. Run after building:
//   node node_modules/vite-plus/bin/vp build --config apps/web/tests/thread-route-problem/vite.config.ts
//   node apps/web/tests/thread-route-problem/verify.mjs /absolute/owned/report-dir
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

process.env.PWDEBUG = "0";
const { chromium } = process.env.STUDIO_PLAYWRIGHT_MODULE
  ? await import(NodeURL.pathToFileURL(process.env.STUDIO_PLAYWRIGHT_MODULE).href)
  : NodeModule.createRequire(NodePath.resolve("apps/server/package.json"))("playwright-core");
const site = NodePath.resolve(
  process.env.THREAD_ROUTE_PROBLEM_SITE ?? ".artifacts/thread-route-problem/site",
);
const output = NodePath.resolve(process.argv[2] ?? ".artifacts/thread-route-problem/evidence");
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

// What each state must show: the kind, a phrase of its text, and its buttons.
const BACK = "Back to Overview";
const EXPECT = {
  missing: {
    kind: "missing",
    text: "Studio Mac has no thread at this address. Desk Mac and Air were asked too and do not have it. The link is out of date, or the thread was removed.",
    buttons: ["Check again", BACK],
  },
  "missing-unasked": {
    kind: "missing",
    text: "Mini could not be asked, so it may be there.",
    buttons: ["Check again", BACK],
  },
  unchecked: {
    kind: "unchecked",
    text: "Studio Mac did not answer when asked for this thread.",
    buttons: ["Check again", BACK],
  },
  deleted: { kind: "deleted", text: "This thread was deleted", buttons: [BACK] },
  offline: { kind: "unreachable", text: "Studio Mac is offline.", buttons: [BACK] },
  asking: { kind: "opening", text: "Opening thread...", buttons: [] },
};

const problems = [];
const report = [];
for (const [state, want] of Object.entries(EXPECT)) {
  for (const theme of ["light", "dark"]) {
    const where = `${state} ${theme}`;
    const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(`${origin}/?state=${state}&theme=${theme}`);
    const fail = (what) => problems.push(`${where}: ${what}`);
    // A missing thread is only called so after a short wait, for one started just now.
    await page
      .waitForSelector(`[data-thread-route-problem=${want.kind}]`, { timeout: 8_000 })
      .catch(() => fail(`never showed ${want.kind}`));
    const facts = await page.evaluate(() => {
      const root = document.querySelector("[data-thread-route-problem]");
      return {
        kind: root?.getAttribute("data-thread-route-problem"),
        text: root?.textContent ?? "",
        buttons: [...(root?.querySelectorAll("button, a") ?? [])].map((node) => node.textContent),
        sideways: document.documentElement.scrollWidth > document.documentElement.clientWidth,
      };
    });
    if (!facts.text.includes(want.text)) fail(`missing text "${want.text}" in "${facts.text}"`);
    if (JSON.stringify(facts.buttons) !== JSON.stringify(want.buttons))
      fail(`buttons ${JSON.stringify(facts.buttons)}`);
    if (facts.sideways) fail("sideways scroll");
    if (errors.length > 0) fail(`page errors: ${errors.join("; ")}`);
    if (want.buttons.includes("Check again") && theme === "light") {
      await page.click("text=Check again");
      if ((await page.evaluate(() => window.fixtureRetries)) !== 1) fail("Check again did nothing");
    }
    const shot = NodePath.join(output, `${state}-${theme}.png`);
    await page.screenshot({ path: shot });
    report.push({ state, theme, kind: facts.kind, text: facts.text, shot });
    await page.close();
  }
}
await browser.close();
server.close();
await NodeFSP.writeFile(NodePath.join(output, "report.json"), JSON.stringify(report, null, 2));
if (problems.length > 0) {
  console.error(problems.join("\n"));
  process.exit(1);
}
console.log(`thread route problem: ${report.length} states checked, evidence in ${output}`);
