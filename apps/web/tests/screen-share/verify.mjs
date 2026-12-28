// Headless checks and screenshots of the screen sharing reminder and the asking card's screen
// line (2081). Run after building:
//   node node_modules/vite-plus/bin/vp build --config apps/web/tests/screen-share/vite.config.ts
//   node apps/web/tests/screen-share/verify.mjs /absolute/owned/report-dir
// Set STUDIO_TEST_CHROMIUM (or STUDIO_CHROME) to a headless Chromium. Exits non-zero when a
// check fails or a scene throws.
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

const { chromium } = process.env.STUDIO_PLAYWRIGHT_MODULE
  ? await import(NodeURL.pathToFileURL(process.env.STUDIO_PLAYWRIGHT_MODULE).href)
  : NodeModule.createRequire(NodePath.resolve("apps/server/package.json"))("playwright-core");
const site = NodePath.resolve(".artifacts/screen-share/site");
const output = NodePath.resolve(process.argv[2] ?? ".artifacts/screen-share/evidence");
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

const problems = [];
let passed = 0;
const check = (name, ok, detail = "") => {
  if (ok) passed++;
  else problems.push(`${name}${detail === "" ? "" : `: ${detail}`}`);
};
const equal = (name, got, want) =>
  check(
    name,
    JSON.stringify(got) === JSON.stringify(want),
    `got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`,
  );

/** The page's words. The old claim may appear in none of them, before or after a press. */
async function words(page, name) {
  const text = await page.evaluate(() => document.body.innerText);
  check(`${name}: no "A notice is up"`, !text.includes("A notice is up"));
  return text;
}

/**
 * Opens one scene on a fresh page, runs its checks, and reports what the page threw. `now` stops
 * the page's clock there.
 */
async function scene(name, query, run, now) {
  const context = await browser.newContext({
    viewport: { width: 1280, height: 420 },
    deviceScaleFactor: 2,
    // The card prints times the reader's way.
    locale: "en-US",
    timezoneId: "UTC",
  });
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  try {
    if (now !== undefined) await page.clock.setFixedTime(now);
    await page.goto(`${origin}/?${query}`);
    await page.locator("#root > *").first().waitFor();
    await run(page);
    await words(page, name);
  } catch (error) {
    problems.push(`${name}: ${error}`);
  }
  equal(`${name}: nothing thrown`, errors, []);
  await context.close();
}

const shoot = async (page, file) => {
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: NodePath.join(output, `${file}.png`), animations: "disabled" });
};
const told = (page) => page.evaluate(() => window.fixture.told);
const app = (page, call) => page.evaluate((name) => window.fixture.app[name](), call);
const reminder = (page) => page.locator("[data-screen-share-reminder]");
const action = (page) => page.locator("[data-screen-share-reminder-action]");
const dismiss = (page) => page.locator("[data-screen-share-reminder-dismiss]");
/** Two frames: React has drawn whatever the last event caused. */
const drawn = (page) =>
  page.evaluate(
    () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))),
  );
/** Waits until the app answered and the buttons work again. */
const answered = (page) =>
  page.waitForFunction(
    () => document.querySelector("[data-screen-share-reminder-action]")?.disabled === false,
  );

// The fixture's lane is a copy, so the copy must be the shell's own.
{
  const [shell, copy] = await Promise.all(
    ["apps/web/src/components/AppSidebarLayout.tsx", "apps/web/tests/screen-share/main.tsx"].map(
      (path) => NodeFSP.readFile(NodePath.resolve(path), "utf8"),
    ),
  );
  const lane = /const LANE =\s*"([^"]+)"/.exec(copy)?.[1];
  check("lane: same classes as AppSidebarLayout", lane !== undefined && shell.includes(lane));
}

const WANTS_VIEW = "Work laptop wants to view this Mac's screen";
const REMINDERS = {
  off: {
    title: WANTS_VIEW,
    body: "Screen sharing is off here. Turning it on asks for Touch ID or your password.",
    action: ["turn-on", "Turn on…"],
  },
  screen_recording: {
    title: WANTS_VIEW,
    body: "Persi needs Screen Recording on this Mac before its screen can be shown.",
    action: ["open-settings", "Open Screen sharing"],
  },
  control: {
    title: "Work laptop wants to control this Mac",
    body: "Persi needs Accessibility on this Mac before it can be controlled.",
    action: ["open-settings", "Open Screen sharing"],
  },
};

for (const theme of ["light", "dark"]) {
  for (const [missing, want] of Object.entries(REMINDERS)) {
    const name = `reminder ${missing} ${theme}`;
    await scene(name, `scene=reminder&missing=${missing}&theme=${theme}`, async (page) => {
      await reminder(page).waitFor();
      equal(
        `${name}: title names the device`,
        await reminder(page).locator("[data-slot=alert-title]").innerText(),
        want.title,
      );
      check(`${name}: says what is missing`, (await words(page, name)).includes(want.body));
      equal(
        `${name}: action`,
        [
          await action(page).getAttribute("data-screen-share-reminder-action"),
          await action(page).innerText(),
        ],
        want.action,
      );
      equal(`${name}: dismiss`, await dismiss(page).innerText(), "Not now");

      const box = await page.evaluate(() => {
        const rect = (selector) => {
          const { top, right, bottom, left } = document
            .querySelector(selector)
            .getBoundingClientRect();
          return { top, right, bottom, left };
        };
        return {
          topbar: rect("[data-fixture-topbar]"),
          banner: rect("[data-screen-share-reminder]"),
          below: rect("[data-low-disk-space-banner]"),
          buttons: [
            rect("[data-screen-share-reminder-action]"),
            rect("[data-screen-share-reminder-dismiss]"),
          ],
          title: rect("[data-screen-share-reminder] [data-slot=alert-title]"),
          clipped: [...document.querySelectorAll("[data-screen-share-reminder] *")].some(
            (element) => element.scrollWidth > element.clientWidth + 1 && element.clientWidth > 0,
          ),
        };
      });
      const { banner } = box;
      check(`${name}: under the top bar`, banner.top >= box.topbar.bottom, JSON.stringify(box));
      check(
        `${name}: clear of the notice below`,
        banner.bottom <= box.below.top,
        JSON.stringify(box),
      );
      check(
        `${name}: words and buttons inside it`,
        !box.clipped &&
          [box.title, ...box.buttons].every(
            (part) =>
              part.top >= banner.top &&
              part.bottom <= banner.bottom &&
              part.left >= banner.left &&
              part.right <= banner.right,
          ),
        JSON.stringify(box),
      );
      await shoot(page, `reminder-${missing.replaceAll("_", "-")}-${theme}`);

      if (want.action[0] === "open-settings") {
        await action(page).click();
        await drawn(page);
        const { settings, answers } = await told(page);
        equal(
          `${name}: opens settings, answers nothing`,
          { settings, answers },
          {
            settings: 1,
            answers: [],
          },
        );
        equal(`${name}: stays`, await reminder(page).count(), 1);
      }
    });
  }
}

await scene("reminder shown once", "scene=reminder&missing=off", async (page) => {
  const name = "reminder shown once";
  await reminder(page).waitFor();
  const reads = (await told(page)).reads;
  // The same ask read and pushed again, as on every return to the window.
  await page.evaluate(() => {
    window.dispatchEvent(new Event("focus"));
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await app(page, "repeat");
  await drawn(page);
  check(`${name}: read again`, (await told(page)).reads > reads);
  equal(`${name}: one ask`, (await told(page)).shown, ["ask-first-0001"]);
  await app(page, "another");
  await drawn(page);
  await app(page, "repeat");
  await drawn(page);
  equal(`${name}: a later ask`, (await told(page)).shown, ["ask-first-0001", "ask-second-0002"]);
  await app(page, "settle");
  await drawn(page);
  equal(`${name}: goes when nothing is missing`, await reminder(page).count(), 0);
});

await scene("reminder covered", "scene=reminder&missing=off&covered=1", async (page) => {
  await reminder(page).waitFor();
  await drawn(page);
  equal("reminder covered: not seen", (await told(page)).shown, []);
  await page.evaluate(() => window.uncover());
  await drawn(page);
  equal("reminder covered: seen once uncovered", (await told(page)).shown, ["ask-first-0001"]);
});

// Cancelled, whether the app throws or answers with the ask that still waits.
for (const turnOn of ["refuse", "same"]) {
  const name = `reminder turn on, ${turnOn}`;
  await scene(name, `scene=reminder&missing=off&turnOn=${turnOn}`, async (page) => {
    await action(page).click();
    await drawn(page);
    check(`${name}: waits for the answer`, await action(page).isDisabled());
    await answered(page);
    equal(`${name}: asked the app`, (await told(page)).answers, ["turn-on"]);
    equal(`${name}: stays`, await reminder(page).count(), 1);
    equal(`${name}: still shown once`, (await told(page)).shown, ["ask-first-0001"]);
  });
}

await scene("reminder turn on", "scene=reminder&missing=off&turnOn=accept", async (page) => {
  await action(page).click();
  await reminder(page).waitFor({ state: "detached" });
  equal("reminder turn on: asked the app", (await told(page)).answers, ["turn-on"]);
});

await scene("reminder not now", "scene=reminder&missing=off", async (page) => {
  await dismiss(page).click();
  await reminder(page).waitFor({ state: "detached" });
  equal("reminder not now: told the app", (await told(page)).answers, ["not-now"]);
});

await scene("no ask", "scene=reminder&missing=none", async (page) => {
  await page.waitForFunction(() => window.fixture.told.reads > 0);
  await drawn(page);
  equal("no ask: no banner", await reminder(page).count(), 0);
  equal("no ask: nothing shown", (await told(page)).shown, []);
});

const askButton = (page) => page.locator("[data-screen-share-ask-setup]");
const askState = (page) => page.locator("[data-screen-share-ask-state]");
const lines = async (locator) =>
  (await locator.innerText())
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
/** Nothing in the line is wider than its card. */
const fits = (page) =>
  page.evaluate(() =>
    [...document.querySelectorAll("[data-screen-share-readiness], [data-screen-share-readiness] *")]
      .filter((element) => element.clientWidth > 0)
      .every((element) => element.scrollWidth <= element.clientWidth + 1),
  );

const OFF_THERE =
  "Screen sharing is off there. It is turned on at Studio Mac, with Touch ID or the password.";
const NOT_OPEN = "Persi is not open on Studio Mac. Open it there.";
const QUEUED = [
  "queued",
  "Reminder waiting on Studio Mac",
  "Sent Dec 10, 9:01 AM. Nobody has seen it yet.",
];
const SHOWN = ["shown", "Seen on Studio Mac", "Shown in Persi at Dec 10, 9:04 AM."];
const HELD = ["held", "Persi is not open on Studio Mac", "The reminder will show when it opens."];

const CARDS = {
  "one-step": { missing: OFF_THERE, steps: [], button: true },
  "two-steps": {
    steps: [
      "On Studio Mac: turn on Screen sharing in Persi > Settings > Machines.",
      "On Studio Mac: allow Persi in System Settings > Privacy & Security > Screen & System Audio Recording, then quit and reopen Persi.",
    ],
    button: true,
  },
  "ask-queued": { missing: OFF_THERE, steps: [], button: true, ask: QUEUED },
  "ask-shown": { missing: OFF_THERE, steps: [], button: true, ask: SHOWN },
  // Persi is closed there and has no ask yet: that machine would keep one until Persi opens.
  closed: { missing: NOT_OPEN, steps: [], button: true },
  // A screen service has no window to remind in, so the card only says what to do there.
  "linux-off": {
    machine: "Office Linux",
    missing: "Screen sharing is off on Office Linux.",
    steps: [
      "On Office Linux: turn on Screen sharing in Persi > Settings > Machines. It asks for the administrator password there.",
      "On Office Linux: if there is no switch, install the latest Persi from the .deb package. The AppImage cannot share the screen.",
    ],
    button: false,
  },
  // Persi is not open there: the kept reminder says so, and there is nobody to ask again.
  "ask-held": { steps: [], button: false, ask: HELD },
};
for (const theme of ["light", "dark"]) {
  for (const [state, want] of Object.entries(CARDS)) {
    const name = `card ${state} ${theme}`;
    await scene(name, `scene=card&state=${state}&theme=${theme}`, async (page) => {
      await page.locator("[data-screen-share-readiness=missing]").waitFor();
      const text = await words(page, name);
      check(
        `${name}: summary`,
        text.includes(`You can't view ${want.machine ?? "Studio Mac"}'s screen yet`),
        text,
      );
      equal(
        `${name}: one sentence`,
        await page.locator("[data-screen-share-missing]").allInnerTexts(),
        want.missing === undefined ? [] : [want.missing],
      );
      equal(
        `${name}: steps`,
        await page.locator("ol[data-screen-share-steps] > li").allInnerTexts(),
        want.steps,
      );
      equal(
        `${name}: button`,
        await askButton(page).allInnerTexts(),
        want.button ? ["Remind me on Studio Mac"] : [],
      );
      equal(
        `${name}: where the ask stands`,
        (await askState(page).count())
          ? [
              await askState(page).getAttribute("data-screen-share-ask-state"),
              ...(await lines(askState(page))),
            ]
          : [],
        want.ask ?? [],
      );
      check(`${name}: fits its card`, await fits(page));
      await shoot(page, `card-${state}-${theme}`);
    });
  }
}

// The fixture's asks are from December 10, 2026: read that same day, the line needs no date.
for (const [state, day, want] of [
  ["ask-queued", "2026-12-10", "Sent 9:01 AM. Nobody has seen it yet."],
  ["ask-shown", "2026-12-10", "Shown in Persi at 9:04 AM."],
  ["ask-queued", "2026-12-11", "Sent Dec 10, 9:01 AM. Nobody has seen it yet."],
]) {
  const name = `time, ${state} on ${day}`;
  await scene(
    name,
    `scene=card&state=${state}`,
    async (page) => {
      await askState(page).waitFor();
      equal(name, (await lines(askState(page)))[1], want);
    },
    new Date(`${day}T09:30:00.000Z`),
  );
}

/** Each answer to a press: the toast, and the card's line after it. */
const PRESSES = {
  queued: {
    toast: ["success", "Reminder waiting on Studio Mac", "Nobody has seen it yet."],
    ask: QUEUED,
  },
  shown: {
    toast: ["success", "Seen on Studio Mac", "Persi showed it there just now."],
    ask: SHOWN,
  },
  held: {
    state: "closed",
    missing: NOT_OPEN,
    toast: ["info", "Persi is not open on Studio Mac", "The reminder will show when it opens."],
    ask: HELD,
  },
  no_answer: {
    toast: ["error", "Persi on Studio Mac did not answer", "You can remind it again now."],
  },
  too_soon: {
    toast: ["info", "Already asked. You can remind Studio Mac again in 7 minutes."],
    ask: QUEUED,
  },
  unconfirmed: {
    toast: [
      "info",
      "Update Persi on Studio Mac first",
      "It got one macOS notification, which may not show. A newer Persi keeps the reminder in its window.",
    ],
  },
  refused: {
    toast: ["error", "This device is not on Studio Mac's approved list."],
    summary:
      "Screen sharing: This device is not on Studio Mac's approved list, so it cannot see what screen sharing needs there.",
  },
  unreachable: {
    toast: ["error", "Could not reach Studio Mac."],
    summary: "Screen sharing: Cannot reach Studio Mac to see what screen sharing needs.",
  },
  not_connected: {
    toast: ["error", "Could not reach Studio Mac."],
    summary: "Screen sharing: Cannot reach Studio Mac to see what screen sharing needs.",
  },
};
for (const [answer, want] of Object.entries(PRESSES)) {
  const name = `press, ${answer}`;
  await scene(
    name,
    `scene=card&state=${want.state ?? "one-step"}&answer=${answer}`,
    async (page) => {
      equal(`${name}: button`, await askButton(page).innerText(), "Remind me on Studio Mac");
      equal(
        `${name}: line before it`,
        await page.locator("[data-screen-share-missing]").innerText(),
        want.missing ?? OFF_THERE,
      );
      const reads = await page.evaluate(() => window.fixture.calls.reads);
      await askButton(page).click();
      await drawn(page);
      check(`${name}: waits for the answer`, await askButton(page).isDisabled());
      const toast = page.locator("[data-fixture-toast]");
      await toast.first().waitFor();
      await page.waitForFunction((before) => window.fixture.calls.reads > before, reads);
      await drawn(page);
      equal(
        `${name}: toast`,
        [
          await toast.getAttribute("data-fixture-toast"),
          ...(await toast.locator("p").allInnerTexts()),
        ],
        want.toast,
      );
      equal(`${name}: asked once`, await page.evaluate(() => window.fixture.calls.asks), 1);
      equal(
        `${name}: line after it`,
        (await askState(page).count())
          ? [
              await askState(page).getAttribute("data-screen-share-ask-state"),
              ...(await lines(askState(page))),
            ]
          : [],
        want.ask ?? [],
      );
      if (want.summary !== undefined) {
        const shown = await page.locator("[data-screen-share-readiness=unknown]").innerText();
        equal(`${name}: summary after it`, shown.trim(), want.summary);
      } else if (want.ask?.[0] === "held") {
        equal(`${name}: nobody to ask again`, await askButton(page).count(), 0);
        equal(
          `${name}: says it once`,
          await page.locator("[data-screen-share-missing]").count(),
          0,
        );
      } else check(`${name}: may press again`, await askButton(page).isEnabled());
      check(`${name}: fits its card`, await fits(page));
    },
  );
}

await browser.close();
server.close();
if (problems.length) {
  console.error(problems.join("\n"));
  console.error(`${problems.length} failed, ${passed} passed`);
  process.exit(1);
}
console.log(`ok: ${passed} checks passed, screenshots in ${output}`);
