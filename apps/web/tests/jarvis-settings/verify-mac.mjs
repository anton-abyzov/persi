// Run with the fixture build and a private evidence directory, like verify.mjs.
// --baseline also works with the old layout, for a matched comparison.
import * as NodeAssert from "node:assert/strict";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";

const { chromium } = NodeModule.createRequire(NodePath.resolve("apps/server/package.json"))(
  "playwright-core",
);
const site = NodePath.resolve(process.argv[2]);
const output = NodePath.resolve(process.argv[3]);
const baseline = process.argv.includes("--baseline");
await NodeFSP.mkdir(output, { recursive: true });
const types = { ".js": "text/javascript", ".css": "text/css", ".woff2": "font/woff2" };
const server = NodeHttp.createServer(async (req, res) => {
  const path = new URL(req.url, "http://localhost").pathname;
  const file = NodePath.resolve(site, path === "/" ? "index.html" : "." + path);
  if (!file.startsWith(site + NodePath.sep)) return res.writeHead(403).end();
  try {
    const bytes = await NodeFSP.readFile(file);
    res.writeHead(200, { "Content-Type": types[NodePath.extname(file)] ?? "text/html" }).end(bytes);
  } catch {
    res.writeHead(404).end();
  }
});
await new Promise((done) => server.listen(0, "127.0.0.1", done));
const browser = await chromium.launch({
  headless: true,
  executablePath: process.env.STUDIO_TEST_CHROMIUM,
});
const origin = "http://127.0.0.1:" + server.address().port;
const results = [];
try {
  const cases = ["ready", "classic", "not-agreed", "running", "no-voice", "paid"].map((state) => [
    state,
    "en",
    860,
  ]);
  for (const lang of ["en", "ru", "es", "fr", "de", "ja", "ko", "zh-CN", "pt-BR"]) {
    if (!baseline || lang === "en") cases.push(["ready", lang, 375]);
  }
  cases.push(["paid", "de", 375], ["no-voice", "ru", 375], ["ready", "en", 650]);
  if (!baseline) {
    cases.push(
      ["paid", "en", 1800],
      ["saved-keys", "en", 860],
      ["saved-keys", "en", 1800],
      ["saved-keys", "de", 375],
    );
  }
  for (const [state, lang, width] of cases) {
    const id = [state, lang, width].join("-");
    const errors = [];
    const page = await browser.newPage({ viewport: { width, height: 790 }, colorScheme: "light" });
    page.on("pageerror", (error) => errors.push(String(error)));
    page.setDefaultTimeout(8000);
    await page.goto(origin + "/?both&state=" + state + "&lang=" + lang);
    await page.locator("#live-agent-enabled").waitFor();
    await page.locator("section").first().locator('[role="switch"]').waitFor();
    await page.evaluate(() => document.fonts.ready);
    const first = page.locator("section").first();
    const top = await first.locator("button").allTextContents();
    const shortcut = page.locator('input[placeholder="Control+Alt+H"]').first();
    const y = (await shortcut.count()) ? Math.round((await shortcut.boundingBox()).y) : null;
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
    await page.screenshot({ path: NodePath.resolve(output, id + ".png"), fullPage: true });
    if (!baseline) {
      const classic = page.locator("#live-agent-enabled");
      if (lang === "en") {
        NodeAssert.ok(
          await classic.getByRole("switch", { name: "Enable classic controls" }).isVisible(),
        );
      } else {
        NodeAssert.ok(!(await classic.innerText()).includes("Enable classic controls"), id);
        NodeAssert.ok(!(await first.innerText()).includes("Use classic Persi Jarvis"), id);
      }
      NodeAssert.equal(overflow, 0, id + " scrolls horizontally");
      if (state === "classic") NodeAssert.equal(await page.locator("select").count(), 0);
      else {
        if (state === "paid" || state === "saved-keys") {
          const saved = state === "saved-keys";
          const keyRows = page.locator("[data-jarvis2-key-slot]");
          NodeAssert.equal(await keyRows.count(), saved ? 3 : 2, id);
          for (const row of await keyRows.all()) {
            const field = row.locator('input[type="password"]');
            const actions = row.getByRole("button");
            NodeAssert.equal(await field.inputValue(), "", id);
            NodeAssert.equal(await actions.count(), saved ? 2 : 1, id);
            if (saved) {
              const hint = await field.getAttribute("aria-description");
              NodeAssert.ok(hint && hint === (await field.getAttribute("title")), id);
            }
            const inputBox = await field.boundingBox();
            NodeAssert.ok(inputBox && inputBox.width > 0, id);
            for (const button of await actions.all()) {
              const box = await button.boundingBox();
              NodeAssert.ok(box && box.width > 0 && box.x >= 0 && box.x + box.width <= width, id);
              if (width >= 860) {
                // The field and button heights can differ. Compare their vertical centers.
                const offset = box.y + box.height / 2 - (inputBox.y + inputBox.height / 2);
                NodeAssert.ok(
                  Math.abs(offset) <= 1,
                  id + " key action wrapped by " + offset + "px",
                );
              }
            }
          }
        }
        if (lang === "en" && width === 860) {
          NodeAssert.ok(y !== null && y < 790, id + " shortcut below fold");
          if (state === "running") {
            const stop = first.getByRole("button", { name: "Stop Persi Jarvis" });
            NodeAssert.ok(await stop.isEnabled());
            NodeAssert.ok((await stop.boundingBox()).y < 790);
          }
          if (state === "not-agreed")
            NodeAssert.ok(
              await page
                .getByRole("region", { name: "Persi Jarvis recipient consent" })
                .isVisible(),
            );
          if (state === "no-voice")
            NodeAssert.ok(
              await page.getByRole("button", { name: "Open Microphone Settings" }).isVisible(),
            );
          if (state === "paid") {
            NodeAssert.ok(await page.locator('input[type="number"]').first().isVisible());
            NodeAssert.equal(await page.locator('input[type="password"]:visible').count(), 2);
          }
        }
        const details = page.locator("#jarvis2-advanced");
        NodeAssert.equal(await details.getAttribute("open"), null);
        await details.locator("summary").focus();
        await page.keyboard.press("Enter");
        await details.locator("select").waitFor();
        NodeAssert.equal(
          await page.evaluate(() => document.documentElement.scrollWidth - innerWidth),
          0,
          id,
        );
        if (lang === "en" && width === 860 && state === "ready") {
          await page.screenshot({ path: NodePath.resolve(output, "advanced.png"), fullPage: true });
        }
      }
    }
    NodeAssert.deepEqual(
      await page.evaluate(() => [...window.__jarvisSaves, ...window.__jarvis2Calls]),
      [],
      id,
    );
    NodeAssert.deepEqual(errors, [], id);
    results.push({ id, shortcutY: y, overflow, top });
    await page.close();
  }
  console.log(results.length, "headless Mac fixture cases passed");
} finally {
  await browser.close();
  server.close();
  await NodeFSP.writeFile(
    NodePath.resolve(output, "results.json"),
    JSON.stringify(results, null, 2),
  );
}
