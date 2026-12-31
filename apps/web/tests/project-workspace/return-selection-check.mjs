import * as NodeAssert from "node:assert/strict";
import * as NodeFSP from "node:fs/promises";
import * as NodeURL from "node:url";

const assert = NodeAssert.default;

const { chromium } = await import(NodeURL.pathToFileURL(process.env.PLAYWRIGHT_MODULE).href);
process.env.PWDEBUG = "0";
process.env.PLAYWRIGHT_HTML_OPEN = "never";
const out = process.env.UI_EVIDENCE_DIR;
assert.ok(out);
await NodeFSP.mkdir(out, { recursive: true });
const browser = await chromium.launch({
  headless: true,
  executablePath: process.env.PLAYWRIGHT_EXECUTABLE_PATH,
});
const checks = [];
const host = `http://127.0.0.1:${process.env.PROJECT_UI_PORT ?? 5837}`;

async function checkProjectRows(width) {
  const page = await browser.newPage({ viewport: { width, height: 900 } });
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  const url = `${host}/?returnSelection&switch&projectRows`;
  await page.goto(url);
  const atlas = page.locator('[data-project-key="atlas"] a');
  const beacon = page.locator('[data-project-key="beacon"] a');
  const chat = page.locator("#project-prompt:visible");
  const panel = page.locator("#project-threads-pane:visible");
  const wide = width > 760;
  const coverChat = async () => {
    await chat.waitFor();
    if (wide) await page.getByRole("button", { name: "Expand panel" }).click();
    else await page.getByRole("button", { name: /^Overview/ }).click();
    await panel.waitFor();
    await chat.waitFor({ state: "hidden" });
  };
  const checkChat = async () => {
    await chat.waitFor({ timeout: 5000 });
    assert.equal(await panel.isVisible(), wide);
    assert.equal(await chat.inputValue(), "Keep this draft");
  };
  await chat.fill("Keep this draft");
  await coverChat();
  await atlas.click();
  await checkChat();
  await coverChat();
  await beacon.click();
  await page.getByRole("heading", { name: "Beacon", exact: true }).waitFor();
  await atlas.press("Enter");
  await checkChat();
  await page.screenshot({ path: `${out}/project-return-${width}.png` });
  await coverChat();
  const show = page.getByRole("button", { name: "Show coordinator chat" });
  await show.focus();
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.press("Tab");
  assert.ok(await show.evaluate((button) => button === document.activeElement));
  await page.keyboard.press("Enter");
  await checkChat();
  if (!wide) await page.getByRole("button", { name: /^Overview/ }).click();
  await panel.locator(".sws-thread-open").first().click();
  const worker = page.getByText(/Native thread fixture/);
  await worker.waitFor();
  if (wide) await coverChat();
  const storageState = await page.context().storageState();
  await atlas.click();
  await checkChat();
  assert.equal(await worker.isVisible(), wide);
  await page.close();

  // Start another renderer with only persisted data, including Atlas's saved worker.
  const fresh = await browser.newPage({ storageState, viewport: { width, height: 900 } });
  fresh.on("pageerror", (e) => errors.push(e.message));
  await fresh.goto(`${url}&project=beacon`);
  await fresh.locator('[data-project-key="atlas"] a').click();
  await fresh.getByRole("heading", { name: "Atlas Studio", exact: true }).waitFor();
  await fresh.locator("#project-prompt:visible").waitFor();
  assert.equal(await fresh.getByText(/Native thread fixture/).isVisible(), wide);
  assert.deepEqual(errors, []);
  checks.push({
    case: "project row, retained page, keyboard, worker and fresh start",
    width,
    pass: true,
  });
  await fresh.close();
}
try {
  for (const width of [1440, 600]) await checkProjectRows(width);
  for (const baseline of [true, false]) {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.goto(`${host}/?returnSelection&switch${baseline ? "&baseline" : ""}`);
    await page.waitForLoadState("networkidle");
    const nav = page.getByRole("navigation", { name: "Projects" });
    await page
      .getByRole("button", { name: "Open thread Consolidate the skills, Working", exact: true })
      .first()
      .click();
    await page.getByText("Native thread fixture", { exact: false }).waitFor();
    const thread = new URL(page.url()).searchParams.get("thread");
    await nav.getByRole("button", { name: "beacon", exact: true }).click();
    await nav.getByRole("button", { name: "atlas", exact: true }).click();
    if (baseline) assert.equal(new URL(page.url()).searchParams.get("thread"), null);
    else {
      assert.equal(new URL(page.url()).searchParams.get("thread"), thread);
      await page.getByText(`Native thread fixture · ${thread}`, { exact: true }).waitFor();
    }
    await page.screenshot({ path: `${out}/${baseline ? "before" : "after"}.png`, fullPage: true });
    checks.push({
      case: baseline ? "baseline reproduces overview" : "return restores worker",
      pass: true,
    });
    if (!baseline) {
      await page.reload();
      await page.waitForLoadState("networkidle");
      await page.getByText(`Native thread fixture · ${thread}`, { exact: true }).waitFor();
      checks.push({ case: "reload retains worker", pass: true });
      for (let i = 0; i < 4; i++) {
        await nav.getByRole("button", { name: "beacon", exact: true }).click();
        await nav.getByRole("button", { name: "atlas", exact: true }).click();
      }
      assert.equal(new URL(page.url()).searchParams.get("thread"), thread);
      checks.push({ case: "rapid returns retain worker", pass: true });
      await nav.getByRole("button", { name: "Explicit overview", exact: true }).click();
      await nav.getByRole("button", { name: "beacon", exact: true }).click();
      await nav.getByRole("button", { name: "atlas", exact: true }).click();
      assert.equal(new URL(page.url()).searchParams.get("thread"), null);
      checks.push({ case: "explicit overview retained", pass: true });
      await nav.getByRole("button", { name: "Direct worker link", exact: true }).click();
      await page.getByText("Native thread fixture · review", { exact: true }).waitFor();
      await nav.getByRole("button", { name: "beacon", exact: true }).click();
      await nav.getByRole("button", { name: "atlas", exact: true }).click();
      assert.equal(new URL(page.url()).searchParams.get("thread"), "review");
      checks.push({ case: "direct link wins and becomes remembered destination", pass: true });
    }
    assert.deepEqual(errors, []);
    await page.close();
  }
} finally {
  await browser.close();
  await NodeFSP.writeFile(`${out}/receipt.json`, JSON.stringify({ checks }, null, 2));
}
