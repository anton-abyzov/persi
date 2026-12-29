// Headless screenshots and checks of the screens that offer to link an existing copy (2038).
// Run from the repository root after building:
//   node node_modules/vite-plus/bin/vp build --config apps/web/tests/copy-link/vite.config.ts
//   node apps/web/tests/copy-link/verify.mjs /absolute/evidence-dir-outside-the-repository
// Set STUDIO_TEST_CHROMIUM (or STUDIO_CHROME) to a headless Chromium. Always headless.
// Saves one PNG per view and exits non-zero when a view misses a text, a button or throws.
import * as NodeAssert from "node:assert/strict";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

const assert = NodeAssert.default;
const repository = NodeURL.fileURLToPath(new URL("../../../../", import.meta.url));
const site = NodePath.join(repository, ".artifacts/copy-link/site");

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

const button = (page, name) => page.getByRole("button", { name, exact: true });
const menuItem = (page, text) => page.getByRole("menuitem").filter({ hasText: text });
/** The primary button waits for a pick, and picking the project in this folder allows it. */
async function pick(page, primary, folder) {
  assert.equal(await button(page, primary).isDisabled(), true, `"${primary}" before a pick`);
  await page.locator("label").filter({ hasText: folder }).getByRole("radio").click();
  assert.equal(await button(page, primary).isEnabled(), true, `"${primary}" after a pick`);
}
/** The link review opened on this project. */
const linkOpensOn = (page, projectId) =>
  page.locator(`[data-link-candidate="${projectId}"]`).waitFor({ state: "attached" });

/**
 * Each view: how to reach it, the texts and buttons it must show, and what its link choice
 * does. `act` runs after the screenshot.
 */
const VIEWS = {
  "one-copy": {
    ready: (page) => button(page, "Link it").waitFor(),
    texts: ["m1 already has Release notes", "/work/release-notes"],
    buttons: ["Link it", "Add as a separate project", "Cancel"],
    act: async (page) => {
      await button(page, "Link it").click();
      await linkOpensOn(page, "notes-m1");
    },
  },
  "several-copies": {
    ready: async (page) => {
      await button(page, "Link it").waitFor();
      await pick(page, "Link it", "/work/drafts/release-notes");
    },
    texts: [
      "m1 already has Release notes",
      "Choose the copy to link to studio-host.",
      "/work/release-notes",
      "/work/drafts/release-notes",
    ],
    buttons: ["Link it", "Add as a separate project", "Cancel"],
    act: async (page) => {
      await button(page, "Link it").click();
      await linkOpensOn(page, "notes-drafts");
    },
  },
  "machine-picker": {
    ready: async (page) => {
      await page.locator("[data-draft-machine-picker] button").click();
      await menuItem(page, "Add to another machine").click();
      await menuItem(page, "Has 2 copies").click();
      await menuItem(page, "Add as a separate project").waitFor();
    },
    texts: [
      "m1 has this project in 2 folders. Pick one.",
      "/work/release-notes",
      "/work/drafts/release-notes",
      "Link",
      "Add as a separate project",
    ],
    buttons: [],
    act: async (page) => {
      const row = menuItem(page, "/work/drafts/release-notes");
      assert.match((await row.innerText()).trim(), /Link$/, "the copy's row ends in Link");
      await row.click();
      await linkOpensOn(page, "notes-drafts");
    },
  },
  "command-palette": {
    ready: (page) => button(page, "Clone and link").waitFor(),
    texts: ["Release notes is also on studio-host", "links the two as one project"],
    buttons: ["Clone and link", "Add as a separate project"],
    act: async (page) => {
      const clonedWith = (id) =>
        page.locator(`body[data-clone-linked-with="${id}"]`).waitFor({ state: "attached" });
      await button(page, "Clone and link").click();
      await clonedWith("notes");
      await button(page, "Add as a separate project").click();
      await clonedWith("none");
    },
  },
  "folder-copy": {
    ready: async (page) => {
      await button(page, "Link").waitFor();
      await pick(page, "Link", "/work/release-notes");
    },
    texts: ["Add Release notes to m1", "Already there? Link one", "/work/handbook"],
    buttons: ["Link", "Copy the folder"],
    act: async (page) => {
      await button(page, "Link").click();
      await linkOpensOn(page, "notes-m1");
    },
  },
};

const problems = [];
let browser;
try {
  const executablePath = process.env.STUDIO_TEST_CHROMIUM ?? process.env.STUDIO_CHROME;
  browser = await chromium.launch({
    headless: true,
    ...(executablePath ? { executablePath } : {}),
  });
  for (const [view, spec] of Object.entries(VIEWS)) {
    const context = await browser.newContext({
      reducedMotion: "reduce",
      locale: "en-US",
      colorScheme: "light",
      viewport: { width: 760, height: 560 },
      deviceScaleFactor: 2,
    });
    const page = await context.newPage();
    page.setDefaultTimeout(15_000);
    page.on("pageerror", (error) => problems.push(`${view}: ${error}`));
    await page.route("**/*", (route) =>
      route.request().url().startsWith(origin) ? route.continue() : route.abort(),
    );
    const screenshot = NodePath.join(output, `copy-link-${view}.png`);
    try {
      await page.goto(`${origin}/?view=${view}&theme=light`);
      await page.locator(`[data-view="${view}"]`).waitFor({ state: "attached" });
      await spec.ready(page);
      // Popups and fonts settle.
      await page.waitForTimeout(500);
      await page.screenshot({ path: screenshot });
      const text = await page.evaluate(() => document.body.innerText);
      for (const expected of spec.texts)
        if (!text.includes(expected)) problems.push(`${view}: missing "${expected}"`);
      for (const name of spec.buttons)
        if (!(await button(page, name).isVisible()))
          problems.push(`${view}: missing button "${name}"`);
      await spec.act(page);
      console.log(`checked: ${view} ${screenshot}`);
    } catch (error) {
      problems.push(`${view}: ${error instanceof Error ? error.message : String(error)}`);
      await page
        .screenshot({ path: NodePath.join(output, `copy-link-${view}-failed.png`) })
        .catch(() => undefined);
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
console.log(`ok: ${Object.keys(VIEWS).length} screenshots in ${output}`);
