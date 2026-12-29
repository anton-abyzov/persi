// Headless screenshots of the Claude options menu with and without Fast mode (2034). Run after building:
//   node node_modules/vite-plus/bin/vp build --config apps/web/tests/claude-fast-note/vite.config.ts
//   node apps/web/tests/claude-fast-note/verify.mjs /absolute/owned/report-dir
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

const { chromium } = process.env.STUDIO_PLAYWRIGHT_MODULE
  ? await import(NodeURL.pathToFileURL(process.env.STUDIO_PLAYWRIGHT_MODULE).href)
  : NodeModule.createRequire(NodePath.resolve("apps/server/package.json"))("playwright-core");
const site = NodePath.resolve(".artifacts/claude-fast-note/site");
const output = NodePath.resolve(process.argv[2] ?? ".artifacts/claude-fast-note/evidence");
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
const NOTE = "[data-claude-fast-unavailable]";
for (const [model, hasFast] of [
  ["claude-opus-5-6", false],
  ["claude-sonnet-5-6", false],
  ["claude-opus-5-5", true],
]) {
  for (const theme of ["light", "dark"]) {
    const page = await browser.newPage({
      viewport: { width: 520, height: 760 },
      deviceScaleFactor: 2,
    });
    const errors = [];
    page.on("pageerror", (error) => errors.push(String(error)));
    await page.goto(`${origin}/?model=${model}&theme=${theme}`);
    await page.locator("button").first().click();
    await page.getByText("Reasoning").first().waitFor({ timeout: 15_000 });
    await page.waitForTimeout(400);
    const notes = await page.locator(NOTE).count();
    const text = notes ? await page.locator(NOTE).innerText() : "";
    const where = `${model} ${theme}`;
    if (errors.length) problems.push(`${where}: ${errors.join("; ")}`);
    if (hasFast) {
      if (notes !== 0) problems.push(`${where}: the note shows on a model with Fast mode`);
      if (!(await page.getByText("Fast Mode").count()))
        problems.push(`${where}: no Fast Mode switch`);
    } else {
      if (notes !== 1) problems.push(`${where}: expected one note, found ${notes}`);
      for (const words of ["Not available on this model", "Fable 5.2, Opus 5.5, Opus 5"])
        if (!text.includes(words)) problems.push(`${where}: note lacks "${words}"`);
      // The row is disabled: a forced click must leave the menu open and save nothing.
      await page
        .locator(`${NOTE} [role=menuitemradio]`)
        .click({ force: true, timeout: 2_000 })
        .catch(() => {});
      const saved = await page.locator("[data-saved-options]").innerText();
      if (saved !== "[]") problems.push(`${where}: clicking the note saved ${saved}`);
    }
    await page.screenshot({ path: NodePath.join(output, `fast-note-${model}-${theme}.png`) });
    console.log(where, JSON.stringify(text.split("\n").filter(Boolean)));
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
