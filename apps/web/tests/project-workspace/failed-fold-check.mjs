// The Threads pane with one recent and three old failures (`?failed-fold`): Failed sits
// right under Needs you, shows the recent row and keeps the rest behind "3 older", which
// opens in place. Always headless.
import * as NodeAssert from "node:assert/strict";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
process.env.PWDEBUG = "0";
process.env.PLAYWRIGHT_HTML_OPEN = "never";
const { chromium } = await import(
  process.env.PLAYWRIGHT_MODULE
    ? NodeURL.pathToFileURL(process.env.PLAYWRIGHT_MODULE).href
    : "playwright"
);
const output = process.env.UI_EVIDENCE_DIR;
NodeAssert.ok(output, "Use a new explicit evidence directory");
await NodeFSP.mkdir(output, { recursive: false });
const origin = `http://127.0.0.1:${process.env.PROJECT_UI_PORT ?? 5788}`;
const browser = await chromium.launch({
  headless: true,
  ...(process.env.PLAYWRIGHT_EXECUTABLE
    ? { executablePath: process.env.PLAYWRIGHT_EXECUTABLE }
    : {}),
});
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(`${origin}/?failed-fold`);
  const pane = page.getByLabel("Project threads");
  const sections = pane.locator(".sws-thread-group");
  await sections.first().waitFor();
  const order = await sections.evaluateAll((nodes) =>
    nodes.map((node) => (node.dataset.olderFailures ? "Failed older" : node.dataset.group)),
  );
  NodeAssert.deepEqual(order.slice(0, 3), ["Needs you", "Failed", "Failed older"]);
  const failed = pane.locator('[data-group="Failed"]:not([data-older-failures])');
  const older = pane.locator("[data-older-failures]");
  const rows = (section) =>
    section
      .locator(".sws-thread-row")
      .evaluateAll((nodes) => nodes.map((node) => node.dataset.threadId));
  NodeAssert.match(await failed.locator(".sws-group-bar").innerText(), /Failed\s*4/);
  NodeAssert.deepEqual(await rows(failed), ["failed-new"]);
  NodeAssert.match(await older.locator(".sws-group-bar").innerText(), /3 older/);
  NodeAssert.deepEqual(await rows(older), []);
  await page.screenshot({ path: NodePath.join(output, "failed-fold-folded.png") });
  await pane.screenshot({ path: NodePath.join(output, "failed-fold-folded-pane.png") });

  await older.locator(".sws-group-bar").click();
  NodeAssert.deepEqual(await rows(older), ["failed-old-1", "failed-old-2", "failed-old-3"]);
  await pane.screenshot({ path: NodePath.join(output, "failed-fold-open-pane.png") });
  NodeAssert.deepEqual(errors, []);
  const result = { order, folded: ["failed-new"], older: 3 };
  await NodeFSP.writeFile(NodePath.join(output, "failed-fold.json"), JSON.stringify(result));
  console.log(JSON.stringify(result));
} finally {
  await browser.close();
}
