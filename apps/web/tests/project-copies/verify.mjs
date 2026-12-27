// Headless state-matrix captures and assertions for recognizing existing project copies (1543).
// Build & run from the repository root (or apps/web):
//   node node_modules/vite-plus/bin/vp build --config apps/web/tests/project-copies/vite.config.ts
//   node apps/web/tests/project-copies/verify.mjs /absolute/evidence-dir-outside-the-repository
// Always headless. Verifies desktop + 390px mobile in light & dark, keyboard/touch selection,
// zero clipped paths/actions, drift recovery, failed-link retry, and passive machine menu.
import * as NodeAssert from "node:assert/strict";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

const assert = NodeAssert.default;
const repository = NodeURL.fileURLToPath(new URL("../../../../", import.meta.url));
const site = NodePath.join(repository, ".artifacts/project-copies/site");

const output =
  process.argv[2] ??
  process.env.PROJECT_COPIES_EVIDENCE_DIR ??
  NodePath.join(NodeOS.tmpdir(), "studio-project-copies-screens");
if (!NodePath.isAbsolute(output))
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

async function assertNoHorizontalOverflow(page, label) {
  const report = await page.evaluate(() => {
    const vw = window.innerWidth;
    const rootOverflow = document.documentElement.scrollWidth - vw;
    const clippedButtons = [];
    for (const el of document.querySelectorAll("button, [role='menuitem']")) {
      const rect = el.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) continue;
      if (rect.right > vw + 2 || rect.left < -2) {
        clippedButtons.push(
          `${el.textContent?.trim() ?? "?"} (left=${Math.round(rect.left)}, right=${Math.round(rect.right)}, vw=${vw})`,
        );
      }
    }
    const dialog = document.querySelector("[role='dialog']");
    const dialogOverflow = dialog ? dialog.scrollWidth - dialog.clientWidth : 0;
    return { vw, rootOverflow, dialogOverflow, clippedButtons };
  });
  if (report.rootOverflow > 2) {
    throw new Error(
      `${label}: root horizontal overflow ${report.rootOverflow}px at vw=${report.vw}`,
    );
  }
  if (report.dialogOverflow > 2) {
    throw new Error(
      `${label}: dialog horizontal overflow ${report.dialogOverflow}px at vw=${report.vw}`,
    );
  }
  if (report.clippedButtons.length > 0) {
    throw new Error(`${label}: clipped interactive controls: ${report.clippedButtons.join("; ")}`);
  }
}

const VIEWS = {
  "same-commit-external": {
    ready: (page) => button(page, "Use existing folder on Mini").waitFor(),
    texts: [
      "Folder found on Mini",
      "/srv/work/github/alt-checkouts/team-alpha/fortnite-3js-existing",
      "Local files and secrets not checked",
      "Details",
    ],
    forbid: ["No copy found in checked folders"],
    buttons: ["Use existing folder on Mini", "Choose another folder", "Cancel"],
  },
  "linked-clean": {
    ready: (page) => button(page, "Open it").waitFor(),
    texts: ["Already on Mini", "/srv/work/github/fortnite-3js"],
    forbid: ["Add as a separate project"],
    buttons: ["Review differences", "Open it", "Cancel"],
  },
  "linked-dirty": {
    ready: async (page) => {
      await button(page, "Open it").waitFor();
      await page.getByText("4 uncommitted").waitFor();
    },
    texts: ["Already on Mini", "/srv/work/github/fortnite-3js", "4 uncommitted"],
    forbid: ["Add as a separate project"],
    buttons: ["Review differences", "Open it", "Cancel"],
  },
  "different-commits": {
    ready: (page) => button(page, "Use existing folder on Mini").waitFor(),
    texts: [
      "Folder found on Mini",
      "/srv/work/github/feature-work/fortnite-3js",
      "Local files and secrets not checked",
    ],
    forbid: [],
    buttons: ["Use existing folder on Mini", "Choose another folder", "Cancel"],
  },
  "several-candidates": {
    ready: async (page) => {
      await button(page, "Use existing folder on Mini").waitFor();
      assert.equal(
        await button(page, "Use existing folder on Mini").isDisabled(),
        true,
        "primary button disabled before choosing a candidate",
      );
    },
    texts: [
      "Choose a folder on Mini",
      "/srv/work/github/main-copy/fortnite-3js",
      "/srv/work/github/worktrees/fortnite-3js-wt-shader-pass",
      "Linked worktree",
      "Local files and secrets not checked",
    ],
    forbid: [],
    buttons: ["Use existing folder on Mini", "Browse on Mini", "Choose another folder", "Cancel"],
    act: async (page, { isMobile }) => {
      const radios = page.getByRole("radio");
      assert.equal(await radios.count(), 2, "two candidate radio buttons");
      if (isMobile) {
        // Touch/tap selection on the second candidate (linked worktree).
        await page.locator("label").nth(1).tap();
      } else {
        // Keyboard selection: focus first radio, ArrowDown selects second, ArrowUp selects first.
        await radios.first().focus();
        await page.keyboard.press("ArrowDown");
        assert.equal(await button(page, "Use existing folder on Mini").isEnabled(), true);
        await page.keyboard.press("ArrowUp");
      }
      assert.equal(
        await button(page, "Use existing folder on Mini").isEnabled(),
        true,
        "primary button enabled after selecting candidate",
      );
    },
  },
  "occupied-unrelated": {
    ready: async (page) => {
      await page.getByText("This folder holds another project").waitFor();
      await page.getByText("That folder is a checkout of a different repository.").waitFor();
    },
    texts: [
      "This folder holds another project",
      "/home/anton/Projects/fortnite-3js",
      "That folder is a checkout of a different repository.",
    ],
    forbid: [],
    buttons: ["Browse…", "Cancel"],
  },
  "no-remote": {
    ready: (page) => page.getByText("no Git remote").waitFor(),
    texts: ["no Git remote", "Copy the whole folder"],
    forbid: ["Folder found on Mini"],
    buttons: ["Cancel"],
  },
  "partial-umbrella": {
    ready: async (page) => {
      await page.getByText("Search stopped before checking every folder").waitFor();
      await page.locator("details summary").click();
      await page.getByText("Stopped after checking the folder entry limit.").waitFor();
    },
    texts: [
      "Search stopped before checking every folder",
      "Checked folders",
      "/srv/work/github/specweave-umb",
      "Stopped after checking the folder entry limit.",
    ],
    forbid: ["No copy found in checked folders"],
    buttons: ["Cancel"],
  },
  "old-machine": {
    ready: (page) => page.getByText("Could not check Mini").waitFor(),
    texts: ["Could not check Mini", "Update Persi on Mini"],
    forbid: ["No copy found in checked folders", "Same commit"],
    buttons: ["Retry", "Cancel"],
  },
  "offline-machine": {
    ready: (page) => page.getByText("Could not check Mini").waitFor(),
    texts: ["Could not check Mini", "not connected"],
    forbid: ["No copy found in checked folders", "Same commit"],
    buttons: ["Cancel"],
  },
  "permission-denied": {
    ready: (page) => page.getByText("Could not check Mini").waitFor(),
    texts: ["Could not check Mini", "permission to inspect folders on Mini"],
    forbid: ["No copy found in checked folders", "Same commit"],
    buttons: ["Retry", "Cancel"],
  },
  "drift-and-retry": {
    ready: (page) => button(page, "Use existing folder on Mini").waitFor(),
    texts: ["Folder found on Mini", "/srv/work/github/fortnite-3js-drift"],
    forbid: [],
    buttons: ["Use existing folder on Mini", "Cancel"],
    act: async (page) => {
      // First click triggers drift refusal and automatic re-discovery.
      await button(page, "Use existing folder on Mini").click();
      await page.getByText("This folder changed since it was checked.").waitFor();
      assert.equal(await page.evaluate(() => document.body.dataset.driftAttempts), "1");
      assert.equal(
        await page.evaluate(() => Number(document.body.dataset.discoverCalls) >= 2),
        true,
      );
      // Second click registers, first link attempt fails -> shows Retry link.
      await button(page, "Use existing folder on Mini").click();
      await page.getByText("Added on Mini; linking needs retry").waitFor();
      await button(page, "Retry link").waitFor();
      await button(page, "Retry link").click();
      await page.locator("body[data-linked-retry-ok='true']").waitFor({ state: "attached" });
    },
  },
  "machine-menu": {
    ready: async (page) => {
      await page.getByRole("button", { name: /M4/ }).first().click();
      await page.getByText("On this project").waitFor();
      await page.getByText("Add or link").waitFor();
    },
    texts: ["On this project", "Mini", "Add or link", "Folder found · use existing"],
    forbid: [],
    buttons: [],
    act: async (page) => {
      // Opening the machine menu must trigger ZERO disk discovery RPCs (AC-08).
      const calls = await page.evaluate(() => document.body.dataset.discoverCalls);
      assert.equal(calls, "0", `expected 0 discovery calls on menu open, got ${calls}`);
    },
  },
};

// Capture matrix:
// - Desktop light (900x680) for ALL 13 views
// - Mobile 390px light (390x780, hasTouch) for ALL 13 views
// - Desktop dark & Mobile 390px dark for representative key states (all dialogs + menu)
const DARK_VIEWS = new Set([
  "same-commit-external",
  "linked-dirty",
  "several-candidates",
  "partial-umbrella",
  "permission-denied",
  "machine-menu",
]);

const CONFIGS = [
  { name: "desktop-light", width: 900, height: 680, theme: "light", isMobile: false, all: true },
  { name: "mobile390-light", width: 390, height: 780, theme: "light", isMobile: true, all: true },
  { name: "desktop-dark", width: 900, height: 680, theme: "dark", isMobile: false, all: false },
  { name: "mobile390-dark", width: 390, height: 780, theme: "dark", isMobile: true, all: false },
];

const problems = [];
let screenshots = 0;
let browser;

try {
  const executablePath = process.env.STUDIO_TEST_CHROMIUM ?? process.env.STUDIO_CHROME;
  browser = await chromium.launch({
    headless: true,
    ...(executablePath ? { executablePath } : {}),
  });

  for (const cfg of CONFIGS) {
    for (const [view, spec] of Object.entries(VIEWS)) {
      if (!cfg.all && !DARK_VIEWS.has(view)) continue;
      const context = await browser.newContext({
        reducedMotion: "reduce",
        locale: "en-US",
        colorScheme: cfg.theme,
        viewport: { width: cfg.width, height: cfg.height },
        deviceScaleFactor: 2,
        hasTouch: cfg.isMobile,
      });
      const page = await context.newPage();
      page.setDefaultTimeout(15_000);
      const tag = `${view} (${cfg.name})`;
      page.on("pageerror", (error) => problems.push(`${tag}: pageerror ${error}`));
      await page.route("**/*", (route) =>
        route.request().url().startsWith(origin) ? route.continue() : route.abort(),
      );
      const screenshot = NodePath.join(output, `project-copies-${view}-${cfg.name}.png`);
      try {
        await page.goto(`${origin}/?view=${view}&theme=${cfg.theme}`);
        await page.locator(`[data-view="${view}"]`).waitFor({ state: "attached" });
        await spec.ready(page);
        await page.waitForTimeout(250);
        await assertNoHorizontalOverflow(page, tag);
        await page.screenshot({ path: screenshot });
        screenshots += 1;

        const text = await page.evaluate(() => document.body.innerText);
        for (const expected of spec.texts)
          if (!text.includes(expected)) problems.push(`${tag}: missing "${expected}"`);
        for (const forbidden of spec.forbid)
          if (text.includes(forbidden))
            problems.push(`${tag}: unexpected forbidden "${forbidden}"`);
        for (const name of spec.buttons)
          if (!(await button(page, name).isVisible()))
            problems.push(`${tag}: missing button "${name}"`);

        if (spec.act && cfg.theme === "light") {
          await spec.act(page, { isMobile: cfg.isMobile });
          if (view === "drift-and-retry" && !cfg.isMobile) {
            await page.screenshot({
              path: NodePath.join(output, `project-copies-${view}-after-retry-${cfg.name}.png`),
            });
            screenshots += 1;
          }
        }
        console.log(`checked: ${tag} -> ${screenshot}`);
      } catch (error) {
        problems.push(`${tag}: ${error instanceof Error ? error.message : String(error)}`);
        await page
          .screenshot({
            path: NodePath.join(output, `project-copies-${view}-${cfg.name}-failed.png`),
          })
          .catch(() => undefined);
      }
      await context.close();
    }
  }
} finally {
  await browser?.close();
  server.close();
}

if (problems.length > 0) {
  console.error(problems.join("\n"));
  process.exit(1);
}
console.log(`ok: ${screenshots} screenshots verified in ${output}`);
