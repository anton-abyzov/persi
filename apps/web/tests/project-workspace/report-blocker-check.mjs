// A collapsed report card with a Blockers section shows that section in full
// directly below the card (`?report&blocker`), while a card without blockers
// (`?report`) stays unchanged. Always headless.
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
await NodeFSP.mkdir(output, { recursive: true });

const measureOnly = process.env.REPORT_BLOCKER_MEASURE_ONLY === "1";
const origin = `http://127.0.0.1:${process.env.PROJECT_UI_PORT ?? 5788}`;
const browser = await chromium.launch({
  headless: true,
  ...(process.env.PLAYWRIGHT_EXECUTABLE
    ? { executablePath: process.env.PLAYWRIGHT_EXECUTABLE }
    : {}),
});

const errors = [];
const results = [];

try {
  for (const [width, height] of [
    [1440, 1000],
    [390, 844],
  ]) {
    for (const theme of ["light", "dark"]) {
      const label = `${width}-${theme}`;
      const context = await browser.newContext({ viewport: { width, height } });
      const page = await context.newPage();
      page.on("pageerror", (error) => errors.push(`${label}: ${error.message}`));

      await page.goto(`${origin}/?report&blocker`);
      await page.waitForLoadState("networkidle");
      await page.evaluate(
        (dark) => document.documentElement.classList.toggle("dark", dark),
        theme === "dark",
      );

      const conversation = page.getByLabel("Coordinator conversation");
      const card = conversation.locator('[data-report-artifact="true"]');
      await card.first().waitFor({ timeout: 10000 });
      NodeAssert.equal(await card.count(), 1, `${label}: one report card`);

      // Wait for initial auto-scroll to settle, then scroll the conversation up so the card and blockers are both visible.
      await page.waitForTimeout(300);
      const convBox = await conversation.boundingBox();
      if (convBox) {
        await page.mouse.move(convBox.x + convBox.width / 2, convBox.y + convBox.height / 2);
        for (let step = 0; step < 8; step++) {
          const box = await card.boundingBox();
          if (box && box.y >= 64) break;
          await page.mouse.wheel(0, -300);
          await page.waitForTimeout(60);
        }
      }
      await page.waitForTimeout(150);

      const blockers = conversation.locator('[data-report-blockers="true"]');
      const blockerCount = await blockers.count();
      const cardBox = await card.boundingBox();
      const blockerBox = blockerCount === 1 ? await blockers.boundingBox() : null;
      const blockerText = blockerCount === 1 ? ((await blockers.textContent()) ?? "") : "";
      const threadLink =
        blockerCount === 1
          ? blockers.getByRole("button", { name: /Consolidate the skills/ })
          : null;
      const threadLinkCount = threadLink ? await threadLink.count() : 0;

      // Capture the full viewport with the report card and its Blockers section in view.
      await page.screenshot({
        path: NodePath.join(output, `report-blocker-${label}.png`),
      });

      let linkOpenedThread = false;
      if (!measureOnly) {
        NodeAssert.equal(blockerCount, 1, `${label}: renders blockers below card`);
        NodeAssert.ok(
          cardBox && cardBox.y >= 0 && blockerBox && blockerBox.y >= cardBox.y + cardBox.height - 1,
          `${label}: blockers sit below the card (${JSON.stringify({ cardBox, blockerBox })})`,
        );
        NodeAssert.ok(
          blockerBox && blockerBox.x >= 0 && blockerBox.x + blockerBox.width <= width + 1,
          `${label}: blockers fit the viewport width (${JSON.stringify(blockerBox)})`,
        );
        NodeAssert.ok(
          blockerBox && blockerBox.y + blockerBox.height <= height + 1,
          `${label}: blockers fit inside the viewport height (${JSON.stringify(blockerBox)})`,
        );
        const overflow = await blockers.evaluate(
          (element) => element.scrollWidth - element.clientWidth,
        );
        NodeAssert.ok(
          overflow <= 1,
          `${label}: blockers do not overflow horizontally (${overflow}px)`,
        );
        NodeAssert.ok(
          blockerText.includes("Do you approve these seven captions word for word?"),
          `${label}: includes full blocker question`,
        );
        NodeAssert.ok(
          blockerText.includes("Approve all") && blockerText.includes("Send edits"),
          `${label}: includes options`,
        );
        NodeAssert.ok(
          blockerText.includes("I recommend approving all seven."),
          `${label}: includes recommendation`,
        );
        NodeAssert.equal(threadLinkCount, 1, `${label}: renders clickable thread link`);
        await threadLink.click();
        await page.getByRole("button", { name: "Send worker reply" }).waitFor({ timeout: 5000 });
        linkOpenedThread = true;
      }

      // A report card without blockers stays unchanged.
      await page.goto(`${origin}/?report`);
      await page.waitForLoadState("networkidle");
      await page.evaluate(
        (dark) => document.documentElement.classList.toggle("dark", dark),
        theme === "dark",
      );
      const plainCard = conversation.locator('[data-report-artifact="true"]');
      await plainCard.first().waitFor({ timeout: 10000 });
      NodeAssert.equal(await plainCard.count(), 1, `${label}: one plain report card`);
      const plainBlockers = await conversation.locator('[data-report-blockers="true"]').count();
      if (!measureOnly) {
        NodeAssert.equal(plainBlockers, 0, `${label}: plain report card renders no blockers`);
      }

      results.push({
        label,
        blockerCount,
        cardBox,
        blockerBox,
        threadLinkCount,
        linkOpenedThread,
        plainBlockers,
      });
      await context.close();
    }
  }
} finally {
  await browser.close();
}

NodeAssert.deepEqual(errors, [], `Page errors: ${errors.join("; ")}`);
await NodeFSP.writeFile(
  NodePath.join(output, "report-blocker-check.json"),
  JSON.stringify({ measureOnly, results }, null, 2),
);
console.log(JSON.stringify({ measureOnly, results }, null, 2));
