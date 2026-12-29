// Headless check of Settings > Machines > Storage (2102): the 30-day freed line under the app
// folder size in each state the server can send, and the two idle cleanup switches. Run after
// building:
//   node node_modules/vite-plus/bin/vp build --config apps/web/tests/storage-settings/vite.config.ts
//   node apps/web/tests/storage-settings/verify.mjs /absolute/owned/report-dir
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
  process.env.STORAGE_SETTINGS_SITE ?? ".artifacts/storage-settings/site",
);
const output = NodePath.resolve(process.argv[2] ?? ".artifacts/storage-settings/evidence");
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

const APPARENT =
  "This is the apparent size: copies that share disk space count in full, so the disk gained less.";
// What the freed line must say in each state; null: no line at all.
const FREED = {
  some: `Cleanup removed at least 7.3 GB in the last 30 days, 5 items. Some sizes could not be measured. ${APPARENT}`,
  nothing: "Cleanup removed nothing in the last 30 days.",
  absent: null,
  // The run's newer total wins over the measurement's "nothing".
  run: `Cleanup removed 12 GB in the last 30 days, 2 items. ${APPARENT}`,
};
const SWITCHES = [
  ["Remove dependencies and build output of idle worktrees", "removeIdleRebuildable"],
  ["Remove idle checks copies and old downloads", "removeIdleAppData"],
];
const RUNS = [
  ["some", "light", "storage-settings.png"],
  ["some", "dark", "storage-settings-dark.png"],
  ["nothing", "light", "storage-settings-nothing.png"],
  ["absent", "light", "storage-settings-absent.png"],
  ["run", "light", "storage-settings-run.png"],
];

const problems = [];
const report = [];
for (const [freed, theme, name] of RUNS) {
  const where = `${freed} ${theme}`;
  const fail = (what) => problems.push(`${where}: ${what}`);
  const page = await browser.newPage({ viewport: { width: 1100, height: 900 } });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(`${origin}/?freed=${freed}&theme=${theme}`);
  await page
    .waitForSelector("text=App folder size", { timeout: 10_000 })
    .catch(() => fail("the app folder row never showed"));
  const facts = await page.evaluate(
    (labels) => {
      const line = document.querySelector("[data-storage-cleanup-freed]");
      return {
        freed: line?.textContent ?? null,
        switches: labels.map((label) => {
          const node = document.querySelector(`[aria-label="${label}"]`);
          return node === null ? null : node.getAttribute("aria-checked");
        }),
        sideways: document.documentElement.scrollWidth > document.documentElement.clientWidth,
      };
    },
    SWITCHES.map(([label]) => label),
  );
  if (facts.freed !== FREED[freed]) fail(`freed line ${JSON.stringify(facts.freed)}`);
  if (facts.switches.some((state) => state !== "true"))
    fail(`switches ${JSON.stringify(facts.switches)} (both are on by default)`);
  if (facts.sideways) fail("sideways scroll");
  if (theme === "light" && freed === "some") {
    for (const [label, key] of SWITCHES) {
      await page.click(`[aria-label="${label}"]`);
      const calls = await page.evaluate(() => window.fixture.calls);
      const last = calls.at(-1);
      if (
        JSON.stringify(last) !==
        JSON.stringify({ call: "updateSettings", input: { storageCleanup: { [key]: false } } })
      )
        fail(`${label} saved ${JSON.stringify(last)}`);
    }
    await page.reload();
    await page.waitForSelector("text=App folder size", { timeout: 10_000 }).catch(() => undefined);
  }
  if (errors.length > 0) fail(`page errors: ${errors.join("; ")}`);
  const shot = NodePath.join(output, name);
  await page.screenshot({ path: shot, fullPage: true });
  report.push({ freed, theme, line: facts.freed, switches: facts.switches, shot });
  await page.close();
}
await browser.close();
server.close();
await NodeFSP.writeFile(
  NodePath.join(output, "storage-settings-report.json"),
  JSON.stringify(report, null, 2),
);
if (problems.length > 0) {
  console.error(problems.join("\n"));
  process.exit(1);
}
console.log(`storage settings: ${report.length} pages checked, evidence in ${output}`);
