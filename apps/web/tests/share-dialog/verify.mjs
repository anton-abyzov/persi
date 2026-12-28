// Headless checks and screenshots of the Share files dialog and its link forms (2080).
// Run from the repository root after building:
//   node node_modules/vite-plus/bin/vp build --config apps/web/tests/share-dialog/vite.config.ts
//   node apps/web/tests/share-dialog/verify.mjs /absolute/evidence-dir-outside-the-repository
// Set STUDIO_TEST_CHROMIUM (or STUDIO_CHROME) to a headless Chromium. Always headless.
// Every scene is driven with real clicks. Saves PNGs per scene and exits non-zero when a
// control is dead, a reason is missing or a command differs from what the person chose.
import * as NodeAssert from "node:assert/strict";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

const assert = NodeAssert.default;
const repository = NodeURL.fileURLToPath(new URL("../../../../", import.meta.url));
const site = NodePath.join(repository, ".artifacts/share-dialog/site");

const output = process.argv[2];
if (!output || !NodePath.isAbsolute(output))
  throw new Error("Give an absolute evidence directory outside the repository.");
const fromRepository = NodePath.relative(repository, NodePath.resolve(output));
if (
  fromRepository !== ".." &&
  !fromRepository.startsWith(`..${NodePath.sep}`) &&
  !NodePath.isAbsolute(fromRepository)
)
  throw new Error(`The evidence directory is inside the repository: ${output}`);
await NodeFSP.access(NodePath.join(site, "index.html"));
await NodeFSP.mkdir(output, { recursive: true });

process.env.PWDEBUG = "0";
const { chromium } = process.env.STUDIO_PLAYWRIGHT_MODULE
  ? await import(NodeURL.pathToFileURL(process.env.STUDIO_PLAYWRIGHT_MODULE).href)
  : NodeModule.createRequire(NodePath.join(repository, "apps/server/package.json"))(
      "playwright-core",
    );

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

const CHANNELS = ["Private link", "Public link", "Share with a person"];
const MACHINE = "studio-host";
const TITLE = "Release notes";
const button = (page, name) => page.getByRole("button", { name, exact: true });
const text = (page) => page.evaluate(() => document.body.innerText);
const calls = (page, name) =>
  page.evaluate((wanted) => window.shareDialogCalls.filter((call) => call.name === wanted), name);
/** The form a channel opens: the topmost dialog. */
const form = (page) => page.getByRole("dialog").last();
const create = (page) => form(page).getByRole("button", { name: "Create link", exact: true });

async function channels(page, enabled) {
  for (const name of CHANNELS)
    assert.equal(await button(page, name).isEnabled(), enabled, `"${name}" enabled`);
}
async function says(page, expected, absent = []) {
  const body = await text(page);
  assert.ok(body.includes(expected), `missing "${expected}"`);
  for (const phrase of absent) assert.ok(!body.includes(phrase), `still says "${phrase}"`);
}
/** A blocked scene: the three channels are off and one sentence says why. */
const blocked = (reason) => async (page) => {
  await channels(page, false);
  await says(page, reason, ["Turn on Web links and connect this machine to Connect."]);
};

/** Each scene: `check` runs after the dialog shows its file list; `shot` saves a PNG. */
const SCENES = {
  "links-off": async (page, shot) => {
    await channels(page, true);
    await says(page, "Web links is off on this machine", ["connect this machine to Connect"]);
    // The reason sits under the four actions, not between them.
    const edges = await page.evaluate(
      (names) => {
        const footer = document.querySelector("[data-slot=dialog-footer]");
        const bottoms = [...footer.querySelectorAll("button")]
          .filter((node) => names.includes(node.textContent))
          .map((node) => node.getBoundingClientRect().bottom);
        const hint = footer.querySelector("[data-link-hint]");
        return { bottoms, hint: hint?.getBoundingClientRect().top ?? null };
      },
      ["Save as zip", ...CHANNELS],
    );
    assert.equal(edges.bottoms.length, 4, "four actions in the footer");
    assert.ok(edges.hint !== null, "the reason is in the footer");
    assert.ok(
      edges.bottoms.every((bottom) => bottom <= edges.hint + 1),
      "the reason is below every action",
    );
    await shot("dialog");

    await button(page, "Share with a person").click();
    await form(page).getByRole("heading", { name: "Share with a person" }).waitFor();
    await says(page, "Sending to a named Persi account is not available yet.");
    assert.equal(await form(page).getByLabel("Access").inputValue(), "copy", "copies allowed");
    const toggle = form(page).getByRole("switch", { name: "Web links" });
    assert.equal(await toggle.isChecked(), false, "Web links starts off");
    assert.equal(await create(page).isDisabled(), true, "Create link waits for Web links");
    await shot("person-setup");

    await toggle.click();
    await page.waitForFunction(() =>
      window.shareDialogCalls.some((call) => call.name === "updateSettings"),
    );
    assert.deepEqual(await calls(page, "updateSettings"), [
      { name: "updateSettings", input: { patch: { shareWebLinks: true } } },
    ]);
    await create(page).click();
    await page.getByRole("heading", { name: "Link created" }).waitFor();
    const [grant] = await calls(page, "share:grant");
    assert.equal(grant.input.channel, "private-link");
    assert.equal(grant.input.permission, "copy");
    await says(page, "Open in Persi");
    await shot("person-receipt");
    await form(page).getByRole("button", { name: "Close", exact: true }).click();
    // The dialog now offers links without being reopened.
    await says(page, TITLE, ["Web links is off on this machine"]);
    await channels(page, true);
  },
  "links-on": async (page, shot) => {
    await channels(page, true);
    await button(page, "Private link").click();
    await form(page).getByRole("heading", { name: "Private link" }).waitFor();
    assert.equal(await form(page).getByLabel("Access").inputValue(), "view", "view by default");
    assert.equal(await form(page).getByRole("switch").count(), 0, "no switch when links are on");
    await shot("private-form");
    await create(page).click();
    await page.getByRole("heading", { name: "Link created" }).waitFor();
    await form(page).getByRole("button", { name: "Close", exact: true }).click();

    await button(page, "Public link").click();
    await form(page).getByRole("heading", { name: "Public link" }).waitFor();
    assert.equal(await create(page).isDisabled(), true, "a public link needs the title typed");
    await form(page).getByLabel("Type the exact title to confirm").fill(TITLE);
    await create(page).click();
    await page.getByRole("heading", { name: "Link created" }).waitFor();
    assert.deepEqual(
      (await calls(page, "share:grant")).map(({ input }) => [input.channel, input.permission]),
      [
        ["private-link", "view"],
        ["public-link", "view"],
      ],
    );
  },
  "not-linked": async (page, shot) => {
    await channels(page, true);
    await says(page, "This machine is not linked to Connect", ["Turn on Web links"]);
    await button(page, "Private link").click();
    await form(page).getByRole("heading", { name: "Private link" }).waitFor();
    assert.equal(await create(page).isDisabled(), true, "no link without Connect");
    await shot("form");
    await form(page).getByRole("button", { name: "Open Machines settings" }).click();
    await page
      .locator(`body[data-navigated="/settings/machines?machine=${MACHINE}"]`)
      .waitFor({ state: "attached" });
  },
  "signed-out": blocked("Sign in to Connect to create links."),
  "no-access": blocked("Settings access on this machine is required to create links."),
  offline: async (page, shot) => {
    await blocked("This machine is offline.")(page);
    // A disabled label is not text to select.
    await button(page, "Share with a person").dblclick({ force: true });
    assert.equal(await page.evaluate(() => String(getSelection())), "", "label selected as text");
    await shot("dialog");
  },
  refused: async (page, shot) => {
    await button(page, "Private link").click();
    const toggle = form(page).getByRole("switch", { name: "Web links" });
    await toggle.click();
    await form(page).getByRole("alert").waitFor();
    await says(page, "Only a person using Persi can change Web links.");
    assert.equal(await toggle.isChecked(), false, "the switch stays off");
    assert.equal(await create(page).isDisabled(), true, "no link after a refusal");
    await shot("form");
  },
  "single-page": async (page, shot) => {
    await button(page, "Leave out").click();
    await page.getByText("No files selected").waitFor();
    await shot("empty");
    await button(page, "Restore selection").click();
    await button(page, "Leave out").waitFor();
  },
  "preview-error": async (page, shot) => {
    await button(page, "Leave out").first().click();
    await page.getByText("The bundle exceeds 4 GB.").waitFor();
    await shot("failed");
    await button(page, "Undo the last change").click();
    await page.getByText("The bundle exceeds 4 GB.").waitFor({ state: "detached" });
    await page.locator('[aria-busy="false"]').waitFor();
    assert.equal(await button(page, "Leave out").first().isEnabled(), true, "choices work again");
  },
  excluded: async (page) => {
    const list = page.locator("details");
    assert.equal(await list.evaluate((node) => node.open), true, "six rows start open");
    await button(page, "Leave out").first().click();
    await page.getByText("Excluded (7)").waitFor();
    assert.equal(await list.evaluate((node) => node.open), true, "the list closed by itself");
    await list.locator("summary").click();
    await button(page, "Leave out").first().click();
    await page.getByText("Excluded (8)").waitFor();
    assert.equal(await list.evaluate((node) => node.open), false, "the list reopened by itself");
  },
};

const problems = [];
let browser;
let shots = 0;
try {
  const executablePath = process.env.STUDIO_TEST_CHROMIUM ?? process.env.STUDIO_CHROME;
  browser = await chromium.launch({
    headless: true,
    ...(executablePath ? { executablePath } : {}),
  });
  for (const [scene, check] of Object.entries(SCENES)) {
    const context = await browser.newContext({
      reducedMotion: "reduce",
      locale: "en-US",
      colorScheme: "dark",
      viewport: { width: 900, height: 760 },
      deviceScaleFactor: 2,
    });
    const page = await context.newPage();
    page.setDefaultTimeout(10_000);
    page.on("pageerror", (error) => problems.push(`${scene}: ${error}`));
    await page.route("**/*", (route) =>
      route.request().url().startsWith(origin) ? route.continue() : route.abort(),
    );
    const shot = async (name) => {
      // Popups and fonts settle.
      await page.waitForTimeout(400);
      await page.screenshot({ path: NodePath.join(output, `share-dialog-${scene}-${name}.png`) });
      shots += 1;
    };
    try {
      await page.goto(`${origin}/?scene=${scene}&theme=dark`);
      await page.getByRole("heading", { name: "Share files" }).waitFor();
      await page.getByText("Included (").waitFor();
      await button(page, "Save as zip").waitFor();
      await page.waitForTimeout(400);
      await check(page, shot);
      console.log(`checked: ${scene}`);
    } catch (error) {
      problems.push(`${scene}: ${error instanceof Error ? error.message.split("\n")[0] : error}`);
      await shot("failed").catch(() => undefined);
    }
    await context.close();
  }
} finally {
  await browser?.close();
  server.close();
}
if (problems.length) {
  console.error(problems.join("\n"));
  process.exit(1);
}
console.log(`ok: ${Object.keys(SCENES).length} scenes, ${shots} screenshots in ${output}`);
