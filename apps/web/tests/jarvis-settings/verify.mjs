// Headless screenshots and checks of Settings > Persi Jarvis as a page: what stays in sight in each
// state, that Advanced rests closed, and that opening the page or Advanced saves nothing. Run after
// building:
//   node node_modules/vite-plus/bin/vp build --config apps/web/tests/jarvis-settings/vite.config.ts --outDir /abs/site
//   node apps/web/tests/jarvis-settings/verify.mjs /abs/site /abs/screenshots
// Set STUDIO_TEST_CHROMIUM (or STUDIO_CHROME) to a headless Chromium, or let playwright-core
// find its own. Exits non-zero when a state misses an expected text, shows a rejected one, has
// other controls in sight, saves, scrolls sideways, throws, or a screenshot is missing.
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

const { chromium } = process.env.STUDIO_PLAYWRIGHT_MODULE
  ? await import(NodeURL.pathToFileURL(process.env.STUDIO_PLAYWRIGHT_MODULE).href)
  : NodeModule.createRequire(NodePath.resolve("apps/server/package.json"))("playwright-core");
const [siteArg, outputArg] = process.argv.slice(2);
if (!siteArg || !outputArg || !NodePath.isAbsolute(siteArg) || !NodePath.isAbsolute(outputArg)) {
  console.error("usage: verify.mjs <absolute site directory> <absolute output directory>");
  process.exit(2);
}
const site = NodePath.resolve(siteArg);
const output = NodePath.resolve(outputArg);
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
// Headless only: a launch failure is reported, never retried with a visible window.
const browser = await chromium.launch({
  headless: true,
  ...(executablePath ? { executablePath } : {}),
});

const READY = [
  "Use Persi Jarvis",
  "Start",
  "Change the planning model",
  "Speak replies",
  "Change Shortcut",
];
const APPLE = "Hears you: Apple speech on this Mac. Free, and your audio never leaves this Mac.";
const SENDS = "Sends your screen and requests to OpenAI.";
const QUIET =
  "While this is off, no paid GPT-Live session opens. Turn it on and GPT-Live hears you and speaks for $0.05 a minute on your OpenAI API key.";
const STATES = {
  ready: {
    controls: READY,
    expect: [SENDS, "GPT-6.1 Terra, Faster on your ChatGPT plan", APPLE, "Advanced"],
    reject: [
      "Where the model runs",
      "Who receives your screen",
      "microphone audio",
      "Show plan details",
      QUIET,
    ],
  },
  "live-quiet": {
    controls: READY,
    expect: [SENDS, APPLE, QUIET],
    reject: ["microphone audio", "only listens"],
  },
  "live-speaks": {
    controls: READY,
    expect: [
      "Hears you: OpenAI GPT-Live voice. Paid with your OpenAI API key, $0.05 a minute while open.",
      "Sends microphone audio and Persi's replies to OpenAI GPT-Live.",
    ],
    reject: [APPLE, QUIET],
  },
  signed_out: {
    controls: [READY[0], "Copy codex login", "Show plan details", ...READY.slice(1)],
    expect: [
      "Codex is installed on this Mac but not signed in.",
      "in Terminal and choose Sign in with ChatGPT. Then check again.",
    ],
    opens: { button: "Show plan details", row: "#live-agent-plan" },
  },
  limit_reached: {
    controls: [READY[0], "Show plan details", ...READY.slice(1)],
    expect: [
      "Your ChatGPT plan allowance, shared by ChatGPT and Codex, is reached for now.",
      "Steps are refused until it resets at",
    ],
    opens: { button: "Show plan details", row: "#live-agent-plan" },
  },
  "no-voice": {
    controls: [...READY.slice(0, 3), "Allow voice access", ...READY.slice(3)],
    expect: ["Voice still needs access. Allow it under Permissions, or type."],
    reject: ["Microphone and Speech Recognition are only needed for voice."],
    opens: { button: "Allow voice access", row: "#live-agent-permissions" },
  },
  "not-agreed": {
    controls: [READY[0], "Start", "Agree and allow", ...READY.slice(2)],
    expect: ["Who receives your screen", "Agree before the first start."],
    reject: [SENDS],
    startOff: true,
  },
  "no-access": {
    expect: ["Permissions", "Allow Screen Recording", "Open permission list"],
    reject: ["Who receives your screen"],
  },
  "needs-setup": {
    controls: [READY[0], "Finish setup", ...READY.slice(1)],
    expect: ["Choose a model.", "Not chosen yet"],
    startOff: true,
  },
  off: {
    controls: ["Use Persi Jarvis", "Set up"],
    expect: ["Set up Persi Jarvis", "Advanced"],
    reject: ["Speak replies", "Model and speed"],
  },
  "advanced-open": {
    query: "state=live-quiet",
    open: true,
    expect: [
      "Sharing and access",
      "You agreed to send to these companies.",
      "Where the model runs",
      "When OpenAI limits the chosen model for a moment, Persi Jarvis uses another tested model of your plan until it is free again.",
      "Speech to text",
      "Speak replies is off, so Persi hears you with speech recognition on this Mac and opens no paid GPT-Live session.",
      "Safety and spending",
      "Spend cap per session",
      "Text window",
    ],
    // Its font, size and reset show only while the window is on.
    reject: ["Text window font", "Star on GitHub", "Who does what"],
  },
};

const problems = [];
const shots = [];
for (const theme of ["light", "dark"]) {
  for (const [state, spec] of Object.entries(STATES)) {
    const where = `${theme} ${state}`;
    const page = await browser.newPage({
      viewport: { width: 860, height: 640 },
      deviceScaleFactor: 2,
      colorScheme: theme,
    });
    const errors = [];
    page.on("pageerror", (error) => errors.push(String(error)));
    await page.goto(`${origin}/?${spec.query ?? `state=${state}`}&theme=${theme}`);
    await page.locator("#live-agent-enabled").waitFor({ timeout: 15_000 });
    await page.waitForTimeout(400);
    const closed = await page.evaluate(() => {
      const all = [...document.querySelectorAll("details")];
      return all.length === 1 && !all[0].open;
    });
    if (!closed) problems.push(`${where}: Advanced is not one closed section`);
    if (spec.open) {
      // The Change button of the model row opens Advanced and puts focus inside it.
      await page.getByRole("button", { name: "Change the planning model" }).click();
      const inside = await page.evaluate(
        () =>
          document.querySelector("#live-agent-advanced").open &&
          !!document.activeElement?.closest("#live-agent-advanced"),
      );
      if (!inside) problems.push(`${where}: Change did not open Advanced at the model`);
    }
    const text = await page.evaluate(() => document.body.innerText);
    for (const want of spec.expect)
      if (!text.includes(want)) problems.push(`${where}: missing "${want}"`);
    for (const reject of spec.reject ?? [])
      if (text.includes(reject)) problems.push(`${where}: unexpected "${reject}"`);
    const controls = await page.evaluate(() =>
      [...document.querySelectorAll("button, input, [role=switch], [role=radio]")]
        .filter((node) => !node.closest("details") && node.checkVisibility())
        .filter((node) => node.getAttribute("aria-hidden") !== "true")
        .map((node) => node.getAttribute("aria-label") ?? node.innerText),
    );
    if (spec.controls && JSON.stringify(controls) !== JSON.stringify(spec.controls))
      problems.push(`${where}: controls ${JSON.stringify(controls)}`);
    if (spec.startOff && !(await page.getByRole("button", { name: "Start" }).isDisabled()))
      problems.push(`${where}: Start is on`);
    const saves = await page.evaluate(() => window.__jarvisSaves);
    if (saves.length) problems.push(`${where}: saved ${JSON.stringify(saves)}`);
    const sideways = await page.evaluate(
      () => document.documentElement.scrollWidth > document.documentElement.clientWidth,
    );
    if (sideways) problems.push(`${where}: scrolls sideways`);
    if (errors.length) problems.push(`${where}: ${errors.join("; ")}`);
    await page.evaluate(() => document.activeElement?.blur());
    const file = NodePath.join(output, `jarvis-settings-${state}-${theme}.png`);
    await page.screenshot({ path: file, fullPage: true });
    shots.push(file);
    console.log(where, controls.length, "controls in sight");
    if (spec.opens) {
      // After the picture, so it shows the page as it opens.
      await page.getByRole("button", { name: spec.opens.button }).click();
      const focused = await page.evaluate(
        (row) =>
          document.querySelector("#live-agent-advanced").open &&
          !!document.activeElement?.closest(row),
        spec.opens.row,
      );
      if (!focused) problems.push(`${where}: ${spec.opens.button} did not open ${spec.opens.row}`);
      if ((await page.evaluate(() => window.__jarvisSaves)).length)
        problems.push(`${where}: ${spec.opens.button} saved`);
    }
    await page.close();
  }
}
await browser.close();
server.close();
for (const file of shots) {
  const size = await NodeFSP.stat(file)
    .then((s) => s.size)
    .catch(() => 0);
  if (size === 0) problems.push(`missing screenshot ${file}`);
}
if (shots.length !== Object.keys(STATES).length * 2) problems.push("not every state was shot");
if (problems.length) {
  console.error(problems.join("\n"));
  process.exit(1);
}
console.log(`ok: ${shots.length} screenshots in ${output}`);
