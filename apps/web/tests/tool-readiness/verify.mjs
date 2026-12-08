// Headless check of the composer's computer use and Chrome readiness popover in
// each state, light and dark, at 1280 and 390 px. Run after building:
//   node node_modules/vite-plus/bin/vp build --config apps/web/tests/tool-readiness/vite.config.ts
//   node apps/web/tests/tool-readiness/verify.mjs /absolute/owned/report-dir
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

process.env.PWDEBUG = "0";
const { chromium } = process.env.STUDIO_PLAYWRIGHT_MODULE
  ? await import(NodeURL.pathToFileURL(process.env.STUDIO_PLAYWRIGHT_MODULE).href)
  : NodeModule.createRequire(NodePath.resolve("apps/server/package.json"))("playwright-core");
const site = NodePath.resolve(process.env.TOOL_READINESS_SITE ?? ".artifacts/tool-readiness/site");
const output = NodePath.resolve(process.argv[2] ?? ".artifacts/tool-readiness/evidence");
await NodeFSP.mkdir(output, { recursive: true });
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
const executablePath = process.env.STUDIO_TEST_CHROMIUM ?? process.env.STUDIO_CHROME;
const browser = await chromium.launch({
  headless: true,
  ...(executablePath ? { executablePath } : {}),
});

// What each state must show: the chip level, each row's level, the pane
// controls (button = opens here, text = names the machine) and the Chrome link.
const EXPECT = {
  ready: {
    chip: "ready",
    computer: "ready",
    chrome: "ready",
    text: "ordinary apps on Office Mac without an app card",
  },
  "ready-supervised": {
    chip: "ready",
    computer: "ready",
    chrome: "ready",
    text: "Each app asks on a card",
  },
  "full-access-plan": {
    chip: "ready",
    computer: "ready",
    chrome: "ready",
    text: "Full access skips app cards only in Build mode",
  },
  windows: {
    chip: "restricted",
    computer: "unavailable",
    chrome: "restricted",
    text: "macOS only",
    pair: true,
  },
  "computer-off": {
    chip: "restricted",
    computer: "restricted",
    chrome: "ready",
    text: "Agent computer access is off",
  },
  "missing-permissions": {
    chip: "restricted",
    computer: "restricted",
    chrome: "restricted",
    buttons: ["screen-recording", "accessibility"],
    pair: true,
    text: "Screen Recording and Accessibility on",
  },
  "remote-mac": {
    chip: "restricted",
    computer: "restricted",
    chrome: "ready",
    plain: ["screen-recording", "accessibility"],
    text: "On Office Mac: System Settings > Privacy & Security > Accessibility",
  },
  "no-desktop-app": {
    chip: "restricted",
    computer: "restricted",
    chrome: "ready",
    text: "The SpecWithCode app is not open on Office Mac",
  },
  "chrome-via-peer": {
    chip: "unknown",
    computer: "ready",
    chrome: "unknown",
    pair: true,
    text: "Chrome on Desk Mac (Work) has allowed Office Mac",
  },
  "chrome-peer-waiting": {
    chip: "restricted",
    computer: "ready",
    chrome: "restricted",
    pair: true,
    text: "Chrome on Desk Mac is waiting for its owner to allow Office Mac",
  },
  "not-owner": {
    chip: "restricted",
    computer: "restricted",
    chrome: "ready",
    text: "Only the owner of",
  },
  locked: { chip: "restricted", computer: "restricted", chrome: "ready", text: "is locked" },
  "chrome-not-connected": {
    chip: "restricted",
    computer: "ready",
    chrome: "restricted",
    pair: true,
    text: "paired on Office Mac but not connected",
  },
  "chrome-missing": {
    chip: "unavailable",
    computer: "ready",
    chrome: "unavailable",
    text: "Google Chrome is not installed",
  },
  offline: { chip: "unknown", computer: "unknown", chrome: "unknown", text: "offline" },
};

const problems = [];
const report = [];
for (const [state, want] of Object.entries(EXPECT)) {
  for (const theme of ["light", "dark"]) {
    for (const width of [1280, 390]) {
      const where = `${state} ${theme} ${width}`;
      const page = await browser.newPage({ viewport: { width, height: 900 } });
      const errors = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await page.goto(`${origin}/?state=${state}&theme=${theme}`);
      await page.waitForSelector("[data-testid=tool-readiness-panel]");
      const facts = await page.evaluate(() => {
        const root = document.documentElement;
        const panel = document.querySelector("[data-testid=tool-readiness-panel]");
        const box = panel.getBoundingClientRect();
        const row = (tool) => document.querySelector(`[data-tool-readiness=${tool}]`);
        return {
          chip: document.querySelector("[data-testid=tool-readiness-chip]")?.dataset.level,
          computer: row("computer-use")?.dataset.level,
          chrome: row("chrome")?.dataset.level,
          text: panel.textContent,
          buttons: [...panel.querySelectorAll("button[data-system-settings-pane]")].map(
            (node) => node.dataset.systemSettingsPane,
          ),
          plain: [...panel.querySelectorAll("[data-system-settings-unavailable]")].map(
            (node) => node.dataset.systemSettingsPane,
          ),
          pair: [...panel.querySelectorAll("a")].some((a) =>
            a.getAttribute("href").startsWith("/settings/chrome?machine=fixture"),
          ),
          sideways: root.scrollWidth > root.clientWidth,
          inside: box.left >= 0 && box.right <= root.clientWidth + 0.5,
          // Nothing cut off inside the popover: every box ends inside the popup.
          clipped: (() => {
            let popup = panel.parentElement;
            while (
              popup &&
              getComputedStyle(popup).overflow === "visible" &&
              popup !== document.body
            )
              popup = popup.parentElement;
            const edge = (popup ?? panel).getBoundingClientRect().right;
            return (
              [...panel.querySelectorAll("*")].some(
                (node) => node.getBoundingClientRect().right > edge + 0.5,
              ) || box.right > edge + 0.5
            );
          })(),
        };
      });
      const fail = (what) => problems.push(`${where}: ${what}`);
      for (const key of ["chip", "computer", "chrome"])
        if (facts[key] !== want[key]) fail(`${key} is ${facts[key]}, want ${want[key]}`);
      if (!facts.text.includes(want.text)) fail(`missing text "${want.text}"`);
      if (JSON.stringify(facts.buttons) !== JSON.stringify(want.buttons ?? []))
        fail(`pane buttons ${JSON.stringify(facts.buttons)}`);
      if (JSON.stringify(facts.plain) !== JSON.stringify(want.plain ?? []))
        fail(`pane text ${JSON.stringify(facts.plain)}`);
      if (facts.pair !== (want.pair ?? false)) fail(`Chrome pairing link ${facts.pair}`);
      if (facts.sideways) fail("sideways scroll");
      if (!facts.inside) fail("popover off the side");
      if (facts.clipped) fail("text cut off inside the popover");
      if (errors.length > 0) fail(`page errors: ${errors.join("; ")}`);
      if (want.buttons && theme === "light" && width === 1280) {
        await page.click("button[data-system-settings-pane=screen-recording]");
        const calls = await page.evaluate(() => window.fixtureCalls);
        if (JSON.stringify(calls) !== JSON.stringify([["openSystemSettings", "screen-recording"]]))
          fail(`pane click recorded ${JSON.stringify(calls)}`);
      }
      const shot = NodePath.join(output, `${state}-${theme}-${width}.png`);
      await page.screenshot({ path: shot });
      report.push({ state, theme, width, ...facts, text: undefined, shot });
      await page.close();
    }
  }
}
// The overflow menu: closed it reads nothing; open it shows the same readiness,
// read from the execution machine and the machine lending its Chrome.
for (const theme of ["light", "dark"]) {
  for (const width of [1280, 390]) {
    const where = `overflow ${theme} ${width}`;
    const fail = (what) => problems.push(`${where}: ${what}`);
    const page = await browser.newPage({ viewport: { width, height: 900 } });
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(`${origin}/?view=overflow&theme=${theme}`);
    const trigger = page.getByRole("button", { name: "More composer controls" });
    await trigger.waitFor();
    if ((await page.evaluate(() => window.fixtureCalls.length)) !== 0)
      fail("read machine status while the menu was closed");
    await trigger.focus();
    await page.keyboard.press("Enter");
    const section = page.locator("[data-testid=tool-readiness-menu-section]");
    await section.waitFor();
    // Let the menu's open transition finish, then require it still open and opaque.
    await page.waitForTimeout(500);
    const shown = await page.evaluate(() => {
      const node = document.querySelector("[data-testid=tool-readiness-menu-section]");
      if (!node) return "gone";
      for (let el = node; el; el = el.parentElement) {
        const style = getComputedStyle(el);
        if (Number(style.opacity) < 0.99) return `opacity ${style.opacity}`;
        if (style.visibility === "hidden" || style.display === "none") return "hidden";
      }
      return "shown";
    });
    if (shown !== "shown") fail(`menu section is ${shown} after opening`);
    const facts = await page.evaluate(() => {
      const root = document.documentElement;
      const node = document.querySelector("[data-testid=tool-readiness-menu-section]");
      const box = node.getBoundingClientRect();
      const row = (tool) => node.querySelector(`[data-tool-readiness=${tool}]`);
      return {
        text: node.textContent,
        computer: row("computer-use")?.dataset.level,
        chrome: row("chrome")?.dataset.level,
        reads: window.fixtureCalls.map((call) => call[1]),
        inside: box.left >= 0 && box.right <= root.clientWidth + 0.5 && box.top >= 0,
        // Nothing cut off: every box inside the section ends inside the menu popup.
        clipped: (() => {
          let popup = node.parentElement;
          while (popup && getComputedStyle(popup).overflow === "visible" && popup !== document.body)
            popup = popup.parentElement;
          const edge = (popup ?? node).getBoundingClientRect().right;
          return [...node.querySelectorAll("*")].some(
            (child) => child.getBoundingClientRect().right > edge + 0.5,
          );
        })(),
      };
    });
    if (facts.computer !== "restricted") fail(`computer is ${facts.computer}`);
    if (facts.chrome !== "unknown") fail(`chrome is ${facts.chrome}`);
    for (const text of [
      "SpecWithCode needs Accessibility on Office Mac",
      "On Office Mac: System Settings > Privacy & Security > Accessibility",
      "Chrome on Desk Mac (Work) has allowed Office Mac",
    ])
      if (!facts.text.includes(text)) fail(`missing "${text}"`);
    for (const key of [
      "exec:computerUseReadiness",
      "exec:browserExtensionStatus",
      "desk:browserExtensionStatus",
    ])
      if (!facts.reads.includes(key)) fail(`did not read ${key}`);
    if (!facts.inside) fail("menu section off screen");
    if (facts.clipped) fail("text cut off inside the menu");
    if (errors.length > 0) fail(`page errors: ${errors.join("; ")}`);
    const shot = NodePath.join(output, `overflow-${theme}-${width}.png`);
    await page.screenshot({ path: shot });
    // The menu's own action reaches the pairing page for the thread's machine.
    await section.getByRole("link", { name: "Pair Chrome on Office Mac" }).click();
    const followed = await page.evaluate(() =>
      window.fixtureCalls.filter((call) => call[0] === "link").map((call) => call[1]),
    );
    if (!followed.includes("/settings/chrome?machine=exec"))
      fail(`pairing link not followed (${JSON.stringify(followed)})`);
    report.push({ state: "overflow", theme, width, ...facts, text: undefined, shot });
    await page.close();
  }
}
await browser.close();
server.close();
await NodeFSP.writeFile(
  NodePath.join(output, "report.json"),
  JSON.stringify({ problems, report }, null, 2),
);
console.log(`${report.length} views, ${problems.length} problems; evidence in ${output}`);
for (const problem of problems) console.log(`  ${problem}`);
process.exit(problems.length === 0 ? 0 : 1);
