// The Repository instruction file section on the Instructions tab: the file is named before
// anything is typed, "Draft for me" gives an editable list with a source per line, nothing
// is saved until Save, and Save sends the kept lines with the drafted ids. 1440 px and 390 px.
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
const output = process.env.PROJECT_UI_OUTPUT ?? "/tmp/studio-project-ui";
const port = Number(process.env.PROJECT_UI_PORT ?? 5788);
await NodeFSP.mkdir(output, { recursive: true });
const browser = await chromium.launch({
  headless: true,
  ...(process.env.PLAYWRIGHT_EXECUTABLE_PATH
    ? { executablePath: process.env.PLAYWRIGHT_EXECUTABLE_PATH }
    : {}),
});

// Brings the section to the top of the settings pane that scrolls it.
async function scrollPaneTo(target) {
  await target.evaluate((node) => {
    let pane = node.parentElement;
    while (pane && !/auto|scroll/.test(getComputedStyle(pane).overflowY)) pane = pane.parentElement;
    for (let outer = pane?.parentElement; outer; outer = outer.parentElement) outer.scrollTop = 0;
    if (pane) pane.scrollTop += node.getBoundingClientRect().top - pane.getBoundingClientRect().top;
  });
}
const saves = (page) =>
  page.evaluate(() =>
    window.__projectCalls
      .filter((call) => String(call.command) === "instructionFileSave")
      .map((call) => call.args.input),
  );

try {
  for (const width of [1440, 390]) {
    const page = await browser.newPage({ viewport: { width, height: width === 390 ? 844 : 1000 } });
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.goto(`http://127.0.0.1:${port}/`);
    await page.waitForLoadState("networkidle");
    await page.getByLabel("Project settings", { exact: true }).click();
    const dialog = page.getByRole("dialog");
    await dialog.waitFor();
    await dialog.getByRole("button", { name: "Instructions", exact: true }).click();
    const section = dialog.locator('[data-settings-section="repository-instruction-file"]');
    await section.waitFor();

    // The file is named, with why, before the first keystroke.
    NodeAssert.equal(
      await section.getByTestId("instruction-file-name").innerText(),
      "AGENTS.md does not exist yet. Saving creates it at the project root.",
    );
    const save = section.getByRole("button", { name: "Save AGENTS.md", exact: true });
    NodeAssert.ok(await save.isDisabled(), "nothing to save yet");

    await section.getByRole("button", { name: "Draft for me", exact: true }).click();
    const draft = section.getByTestId("instruction-draft");
    await draft.waitFor();
    NodeAssert.equal(await draft.getByRole("textbox").count(), 4);
    NodeAssert.match(await draft.innerText(), /From README\.md/);
    NodeAssert.match(
      await draft.innerText(),
      /1 drafted line was left out because it could widen what agents may do:/,
    );
    NodeAssert.match(await draft.innerText(), /skips a check or a review/);
    NodeAssert.deepEqual(await saves(page), [], "a draft writes nothing");

    await scrollPaneTo(section);
    for (const theme of ["light", "dark"]) {
      await page.evaluate(
        (dark) => document.documentElement.classList.toggle("dark", dark),
        theme === "dark",
      );
      await dialog.screenshot({
        path: NodePath.join(output, `instruction-file-draft-${width}-${theme}.png`),
      });
    }
    await page.evaluate(() => document.documentElement.classList.remove("dark"));
    const box = await section.boundingBox();
    NodeAssert.ok(box && box.x >= 0 && box.x + box.width <= width + 0.5, `fits ${width} px`);

    // Remove one line, add one, save: only then is the file written.
    await draft.getByRole("button", { name: "Remove rule 4", exact: true }).click();
    await draft.getByRole("button", { name: "Add a line", exact: true }).click();
    await draft.getByRole("textbox", { name: "Rule 4", exact: true }).fill("Ask before a release.");
    await save.click();
    await section.getByText("Saved AGENTS.md.", { exact: false }).waitFor();
    const [sent] = await saves(page);
    NodeAssert.equal(sent.expectedHash, null);
    NodeAssert.deepEqual(
      sent.contents.split("\n").filter(Boolean).length,
      4,
      "four lines are written",
    );
    NodeAssert.match(sent.contents, /^- Run `pnpm test` before every commit\.\n/);
    NodeAssert.match(sent.contents, /- Ask before a release\.\n$/);
    NodeAssert.deepEqual(
      sent.draftedRules.map((rule) => rule.id),
      ["rule-1", "rule-2", "rule-3"],
    );
    await section.getByText("Where drafted rules came from").waitFor();
    await scrollPaneTo(section);
    await dialog.screenshot({ path: NodePath.join(output, `instruction-file-saved-${width}.png`) });
    NodeAssert.deepEqual(errors, []);
    await page.close();
  }
  console.log(`instruction file check passed; screenshots in ${output}`);
} finally {
  await browser.close();
}
