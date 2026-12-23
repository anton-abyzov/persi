// Run against serve.mjs. With the coordinator off its saved model (`?fallback=picker`:
// Claude Opus 5.5 saved, Codex running, the host's providers in), the chip names what
// runs now and the Models popover it opens names the saved pick. The popover must say
// both: the fallback status first (now, meant for, the way back), then the Coordinator
// row marked as the saved pick with the running model beside it.
import * as NodeAssert from "node:assert/strict";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
const { chromium } = await import(
  process.env.PLAYWRIGHT_MODULE
    ? NodeURL.pathToFileURL(process.env.PLAYWRIGHT_MODULE).href
    : "playwright"
);
process.env.PWDEBUG = "0";
process.env.PLAYWRIGHT_HTML_OPEN = "never";
const output = process.env.UI_EVIDENCE_DIR ?? process.env.PROJECT_UI_OUTPUT;
NodeAssert.ok(output, "Set UI_EVIDENCE_DIR to an evidence directory");
const port = process.env.PROJECT_UI_PORT ?? 5788;
await NodeFSP.mkdir(output, { recursive: true });
// COORDINATOR_POPOVER_MEASURE_ONLY=1 records what failed instead of stopping, to
// photograph a build without the fix; its screenshots are named "before".
const measureOnly = process.env.COORDINATOR_POPOVER_MEASURE_ONLY === "1";
const stage = measureOnly ? "before" : "after";
const failures = [];
const check = (condition, message) => {
  if (condition) return;
  if (!measureOnly) NodeAssert.fail(message);
  failures.push(message);
};
const browser = await chromium.launch({
  headless: true,
  ...(process.env.PLAYWRIGHT_EXECUTABLE_PATH
    ? { executablePath: process.env.PLAYWRIGHT_EXECUTABLE_PATH }
    : {}),
});
const probe = [];
try {
  for (const theme of ["light", "dark"]) {
    const page = await browser.newPage({
      viewport: { width: 1440, height: 900 },
      colorScheme: theme,
    });
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(`http://127.0.0.1:${port}/?fallback=picker`);
    await page.waitForLoadState("networkidle");
    await page.locator('[aria-label="Coordinator conversation"]:visible').waitFor();
    const chip = page.locator('button[aria-label^="Coordinator model:"]:visible').first();
    await chip.waitFor();
    const chipLabel = (await chip.getAttribute("aria-label")) ?? "";
    // The chip names the running model and carries the fallback state.
    check(/running on/.test(chipLabel), `${theme}: the chip does not name a running model`);
    check(
      (await chip.locator('[data-model-state="fallback"]').count()) === 1,
      `${theme}: the chip has no fallback state`,
    );
    await chip.click();
    const popover = page.locator("[data-project-models-popover]");
    await popover.waitFor();
    const read = await popover.evaluate((node) => {
      const text = (selector) => node.querySelector(selector)?.textContent?.trim() ?? null;
      const choose = node.querySelector('[data-project-models-choose="coordinator"]');
      return {
        now: text("[data-fallback-status] [data-fallback-now]"),
        pick: text("[data-fallback-status] [data-fallback-pick]"),
        returns: node
          .querySelector("[data-fallback-status] [data-fallback-return]")
          ?.getAttribute("data-fallback-return"),
        running: text('[data-project-models-row="coordinator"] [data-coordinator-running]'),
        runningKind:
          node
            .querySelector('[data-project-models-row="coordinator"] [data-coordinator-running]')
            ?.getAttribute("data-coordinator-running") ?? null,
        saved: choose?.textContent?.trim() ?? null,
        savedMarked: choose?.hasAttribute("data-coordinator-saved-pick") ?? false,
        chooseLabel: choose?.getAttribute("aria-label") ?? null,
      };
    });
    probe.push({ theme, chipLabel, ...read });
    await page.screenshot({
      path: NodePath.join(output, `coordinator-popover-fallback-${stage}-${theme}.png`),
      animations: "disabled",
    });
    await popover.screenshot({
      path: NodePath.join(output, `coordinator-popover-fallback-${stage}-${theme}-popover.png`),
      animations: "disabled",
    });
    check(read.saved?.includes("Opus 5.5"), `${theme}: the row does not name the saved pick`);
    check(read.now !== null, `${theme}: the popover does not say what runs now`);
    check(
      read.now !== null && chipLabel.includes(read.now),
      `${theme}: the popover's running model (${read.now}) is not the chip's (${chipLabel})`,
    );
    check(read.pick?.includes("Opus 5.5"), `${theme}: the status does not name the saved pick`);
    check(read.returns === "auto", `${theme}: the status does not say how it returns`);
    check(read.runningKind === "fallback", `${theme}: the row does not name the running model`);
    check(read.savedMarked, `${theme}: the row's model is not marked as the saved pick`);
    check(
      read.now !== null && read.chooseLabel?.includes(read.now) === true,
      `${theme}: the row's accessible name leaves out the running model`,
    );
    if (!measureOnly) {
      // The row still opens the list titled for the coordinator, with the same status.
      await popover.locator('[data-project-models-choose="coordinator"]').click();
      await page.locator("[data-model-picker-content]").waitFor();
      check(
        (await page.locator("[data-model-picker-content] [data-fallback-status]").count()) === 1,
        `${theme}: the model list lost its fallback status`,
      );
    }
    if (!measureOnly) {
      // The popover's settings link lands on the tab that holds the coordinator's model.
      await page.keyboard.press("Escape");
      await page.locator("[data-model-picker-popup]").waitFor({ state: "hidden" });
      await chip.click();
      await popover.locator("[data-project-models-settings]").click();
      await page
        .getByRole("dialog")
        .locator('button[data-tab="models"][aria-current="page"]')
        .waitFor();
    }
    check(errors.length === 0, `${theme}: page errors: ${errors.join("; ")}`);
    await page.close();
  }
} finally {
  await browser.close();
}
await NodeFSP.writeFile(
  NodePath.join(output, `coordinator-popover-fallback-${stage}.json`),
  `${JSON.stringify({ stage, failures, probe }, null, 2)}\n`,
);
console.log(
  measureOnly
    ? `Measured without stopping: ${failures.length} failed expectation(s).`
    : "Coordinator Models popover names the running model beside the saved pick.",
);
