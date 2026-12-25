// A project whose folder is not there (`?missing-folder`): the notice names why and where
// threads run meanwhile, Try again clears it once the folder is back, Clone again shows
// only for a deleted folder with a saved repository, and the failed coordinator offers
// Try again and Relink but no other model. Always headless. Start serve.mjs first, then:
//   node tests/project-workspace/missing-folder-check.mjs /absolute/owned/report-dir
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
const output = NodePath.resolve(process.argv[2] ?? "/tmp/studio-missing-folder");
await NodeFSP.mkdir(output, { recursive: true });
const origin = `http://127.0.0.1:${process.env.PROJECT_UI_PORT ?? 5788}`;
const browser = await chromium.launch({
  headless: true,
  ...(process.env.PLAYWRIGHT_EXECUTABLE_PATH
    ? { executablePath: process.env.PLAYWRIGHT_EXECUTABLE_PATH }
    : {}),
});

// As the app switches themes: no transition can leave a capture half way.
async function setDark(page, on) {
  await page.evaluate((dark) => {
    const root = document.documentElement;
    root.classList.add("no-transitions");
    root.classList.toggle("dark", dark);
    root.style.backgroundColor = "";
    document.body.style.backgroundColor = "";
    void root.offsetHeight;
  }, on);
}
const buttons = (scope) =>
  scope
    .getByRole("button")
    .evaluateAll((nodes) => nodes.map((node) => node.textContent.trim()).filter(Boolean));
const calls = (page, command) =>
  page.evaluate(
    (name) => window.__projectCalls.filter((call) => call.command === name).length,
    command,
  );

// On a cold cache Vite finds the settings dialog's dependencies only when it first opens,
// then reloads the page under it. Open it once here, so no reload lands inside a check.
async function warmSettings() {
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  await page.goto(`${origin}/?missing-folder=link&recovery=folder`);
  for (let attempt = 1; ; attempt += 1) {
    try {
      const card = page.locator("[data-coordinator-failure]");
      await card.getByRole("button", { name: "Relink…", exact: true }).click({ timeout: 90_000 });
      await page.locator("#project-folder-title").waitFor({ timeout: 15_000 });
      break;
    } catch (error) {
      if (attempt === 3) throw error;
      await page.reload();
    }
  }
  await page.close();
}

const results = [];
try {
  await warmSettings();
  for (const state of ["link", "deleted"]) {
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(`${origin}/?missing-folder=${state}&recovery=folder`);
    const notice = page.locator('[data-project-folder-health="missing"]');
    await notice.waitFor({ timeout: 90_000 });

    const text = await notice.innerText();
    NodeAssert.ok(
      text.includes(
        "Project folder /Users/example/Projects/release-notes is missing on studio-host.",
      ),
      text,
    );
    NodeAssert.equal(
      text.includes(
        'It is a link to /Volumes/Example Drive/release-notes, and the drive "Example Drive" is not connected.',
      ),
      state === "link",
      text,
    );
    NodeAssert.ok(
      text.includes(
        "Threads run in the app folder /Users/example/Persi/Projects/release-notes until it is back.",
      ),
      text,
    );
    NodeAssert.deepEqual(
      await buttons(notice),
      state === "link" ? ["Relink…", "Try again"] : ["Relink…", "Try again", "Clone again"],
    );

    // The stored sentence of an earlier release gets the same card as a new failure.
    const card = page.locator("[data-coordinator-failure]");
    await card.waitFor();
    NodeAssert.match(
      await card.locator("[data-coordinator-failure-body]").innerText(),
      /project folder is missing.*app folder/i,
    );
    const actions = await buttons(card);
    NodeAssert.ok(actions.includes("Try again"), actions.join());
    NodeAssert.ok(actions.includes("Relink…"), actions.join());
    NodeAssert.ok(!actions.includes("Switch model"), actions.join());

    for (const theme of ["light", "dark"]) {
      await setDark(page, theme === "dark");
      await page.screenshot({
        path: NodePath.join(output, `missing-folder-${state}-${theme}.png`),
        animations: "disabled",
      });
    }
    await setDark(page, false);

    await card.getByRole("button", { name: "Relink…", exact: true }).click();
    await page.locator("#project-folder-title").waitFor();
    await page.keyboard.press("Escape");
    await page.locator("#project-folder-title").waitFor({ state: "hidden" });

    await card.getByRole("button", { name: "Try again", exact: true }).click();
    await page.waitForFunction(() => window.__projectCalls.some((call) => call.command === "send"));
    NodeAssert.equal(await calls(page, "send"), 1);

    const before = await calls(page, "folderCheck");
    await page.evaluate(() => {
      window.__folderBack = true;
    });
    await notice.getByRole("button", { name: "Try again", exact: true }).click();
    await notice.waitFor({ state: "detached" });
    NodeAssert.ok((await calls(page, "folderCheck")) > before);
    NodeAssert.deepEqual(errors, []);
    results.push({ state, notice: text, card: actions });
    await page.close();
  }
} finally {
  await browser.close();
}
await NodeFSP.writeFile(
  NodePath.join(output, "missing-folder.json"),
  JSON.stringify(results, null, 2),
);
console.log(JSON.stringify(results));
