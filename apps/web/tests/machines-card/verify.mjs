// Headless checks and screenshots of another machine's card in Settings > Machines (2081). Run
// after building:
//   node node_modules/vite-plus/bin/vp build --config apps/web/tests/machines-card/vite.config.ts
//   node apps/web/tests/machines-card/verify.mjs /absolute/owned/report-dir [before|after]
// The second argument names the screenshots and picks the checks: BEFORE, or AFTER and PRESSES
// (the default). `before` passes only on the card from before 2081. Set STUDIO_TEST_CHROMIUM (or STUDIO_CHROME) to a headless Chromium. Exits non-zero when
// a check fails or a scene throws.
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

const { chromium } = process.env.STUDIO_PLAYWRIGHT_MODULE
  ? await import(NodeURL.pathToFileURL(process.env.STUDIO_PLAYWRIGHT_MODULE).href)
  : NodeModule.createRequire(NodePath.resolve("apps/server/package.json"))("playwright-core");
const site = NodePath.resolve(".artifacts/machines-card/site");
const output = NodePath.resolve(process.argv[2] ?? ".artifacts/machines-card/evidence");
const stage = process.argv[3] ?? "after";
if (stage !== "before" && stage !== "after") throw new Error(`Not a stage: ${stage}`);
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
let pictures = 0;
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

/** The moment mocks.tsx counts its dates from. */
const NOW = new Date("2026-12-27T15:00:00.000Z");
const LAPTOP = { width: 1280, height: 800 };
const DESKTOP = { width: 1728, height: 1117 };

/** The page's own cards, not the older card nested in one. */
const cardOf = (page, machine) =>
  page.locator(
    `[data-settings-page-scroll] li.machine-card[aria-label="${machine}"]:not(li.machine-card li)`,
  );
/** Shows what the closed card leaves out. */
const openCard = (card) => card.locator("[data-machine-fold]").first().click();
/** Shows the setup and repair part of an open card. */
async function openDetails(page, card) {
  // Before 2081 it was an item of the card's menu; now it is a fold in the card.
  if (stage === "before") await card.locator("[data-machine-more]").first().click();
  await page.locator("[data-connection-details]").click();
  await card.locator('[data-slot="connection-details"]').waitFor();
}

const count = (card, selector) => card.locator(selector).count();
/** Two frames: React has drawn whatever the last event caused. */
const drawn = (page) =>
  page.evaluate(
    () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))),
  );

/** Access both ways that ran out and does not renew (2089). */
const ENDED = {
  open: "card",
  readiness: "missing",
  directions: { incoming: "no", outgoing: "no" },
};

/** What each scene shows. `readiness` is the screen line's tone; null when the card is closed. */
const SCENES = {
  "a-folded": {
    query: "dated",
    themes: ["light", "dark"],
    sizes: [LAPTOP, DESKTOP],
    readiness: null,
  },
  "b-open": {
    query: "dated",
    themes: ["light", "dark"],
    sizes: [LAPTOP, DESKTOP],
    open: "card",
    readiness: "missing",
  },
  "c-details": {
    query: "dated",
    themes: ["light", "dark"],
    sizes: [LAPTOP, DESKTOP],
    open: "details",
    readiness: "missing",
  },
  "d-renewable": { query: "renewable", open: "card", readiness: "missing" },
  "e-offline": { query: "offline", open: "card", readiness: "unknown", online: false },
  "f-additional": {
    query: "additional",
    machine: "Attic Linux",
    open: "card",
    readiness: "ready",
    directions: { incoming: "no", outgoing: "no" },
  },
  "g-no-manage": { query: "no-manage", open: "details", readiness: "missing" },
  "h-other-account": { query: "other-account", open: "details", readiness: "missing" },
  ...(stage === "before"
    ? {}
    : {
        "x-renewal-failed": { query: "renewal-failed", readiness: null },
        "i-refusing": { query: "refusing", open: "card", readiness: "missing" },
        "y-extend": {
          query: "aging",
          open: "card",
          readiness: "missing",
          themes: ["light", "dark"],
        },
        "y-extend-held": { query: "aging-held", open: "card", readiness: "missing" },
        "y-extend-refused": { query: "aging-refused", open: "card", readiness: "missing" },
        "y-extend-limited": { query: "aging-limited", open: "card", readiness: "missing" },
        "j-code": { query: "code", open: "card", readiness: "missing" },
        "k-not-allowed": {
          query: "not-allowed",
          open: "card",
          readiness: "missing",
          directions: { incoming: "yes", outgoing: "no" },
        },
        "l-screen-ready": { query: "screen-ready", open: "card", readiness: "ready" },
        "m-screen-refused": { query: "screen-refused", open: "card", readiness: "unknown" },
        "n-screen-blocked": { query: "screen-blocked", open: "card", readiness: "missing" },
        "o-turned-down": { query: "turned-down", open: "card", readiness: "missing" },
        "p-offline-folded": { query: "offline", readiness: null, online: false },
        "q-ran-out": { ...ENDED, query: "ran-out", themes: ["light", "dark"] },
        "r-ask-waiting": { ...ENDED, query: "ask-waiting" },
        "s-ask-received": { ...ENDED, query: "ask-received" },
        "t-ask-declined": { ...ENDED, query: "ask-declined" },
        "v-send-only": {
          query: "send-only",
          open: "card",
          readiness: "missing",
          directions: { outgoing: "yes", incoming: "no" },
        },
        "w-expired": {
          query: "legacy-expired",
          open: "card",
          readiness: "missing",
          directions: { outgoing: "yes", incoming: "no" },
        },
        "u-cannot-ask": { ...ENDED, query: "cannot-ask" },
      }),
};

/** Checks that hold only for the card before 2081, by scene. */
const BEFORE = {
  "c-details": async ({ card, name }) => {
    equal(`${name}: access step`, await count(card, '[data-setup-step="outgoing"]'), 1);
    equal(`${name}: nested card`, await count(card, "li.machine-card"), 1);
    // The nested card has its tools only while the machine counts as saved here.
    for (const tool of ["Provision", "Check readiness", "Terminal on Garden Mac"])
      equal(`${name}: ${tool}`, await card.getByRole("button", { name: tool }).count(), 1);
    const text = await card.innerText();
    check(`${name}: accounts list`, text.includes("ana@example.test"));
    check(`${name}: saved here`, text.includes("Saved here"));
  },
  "e-offline": async ({ card, name }) =>
    equal(
      `${name}: screen line`,
      await card
        .locator("[data-screen-share-readiness]")
        .getAttribute("data-screen-share-readiness"),
      "unknown",
    ),
};

// ---- The card 2081 builds ----

const outgoing = (card) => card.locator('[data-direction="outgoing"]');
const level = (card) => outgoing(card).getByRole("combobox");
const action = (card, name) => outgoing(card).locator(`[data-direction-action="${name}"]`);
const panel = (card) => card.locator('[data-slot="connection-details"]');
const fold = (card) => card.locator("[data-connection-details]");
const viewScreen = (card) => card.locator("[data-view-screen]");
const focused = (control) => control.evaluate((element) => element === document.activeElement);
/** A change sent from the outgoing line was answered and drawn: its level can be picked again. */
async function answeredLine(page, card) {
  await drawn(page);
  await level(card).and(page.locator(":enabled")).waitFor();
  await drawn(page);
}
const NOTE = "[data-direction-note]";
/** The calls that change something, in order. */
const written = (page) =>
  page.evaluate(() =>
    window.fixture.calls.filter(({ call }) => !["readReadiness", "refresh"].includes(call)),
  );
const viewers = (page) => page.evaluate(() => window.fixtureViewers.map(({ name }) => name));
/** Picks a level by its name in the open list, as a person does. */
async function pickLevel(page, card, name) {
  await level(card).click();
  await page.getByRole("option", { name, exact: true }).click();
  await page.getByRole("listbox").waitFor({ state: "detached" });
}
/** The setup step that holds the focus, if one does. */
const focusedStep = (page) =>
  page.evaluate(
    () => document.activeElement?.closest("[data-setup-step]")?.dataset.setupStep ?? null,
  );
/** What the header's screen button says, and whether it can be pressed. */
const screenButton = async (card) => [
  await viewScreen(card).innerText(),
  await viewScreen(card).isEnabled(),
];

/** The quiet screen button beside an action: no border or fill of its own, and why on hover. */
async function quietButton({ page, card, name }, label, why) {
  equal(`${name}: AC-13 says it`, await screenButton(card), [label, true]);
  const looks = await viewScreen(card).evaluate((button) => {
    const clear = (color) => /^rgba\(.*, 0\)$|\/ 0\)$|^transparent$/.test(color);
    const look = (element) => {
      const style = getComputedStyle(element);
      return [clear(style.borderTopColor), clear(style.backgroundColor), style.color];
    };
    const open = [...button.closest("li").querySelectorAll("button")].find((other) =>
      other.innerText.includes("Open projects"),
    );
    return { quiet: look(button), action: look(open) };
  });
  equal(`${name}: no border or fill at rest`, looks.quiet.slice(0, 2), [true, true]);
  equal(`${name}: an action beside it has a border`, looks.action[0], false);
  check(`${name}: its words are muted`, looks.quiet[2] !== looks.action[2], looks.quiet[2]);
  await viewScreen(card).hover();
  const tip = page.locator('[data-slot="tooltip-popup"]');
  await tip.waitFor();
  equal(`${name}: says why on hover`, await tip.innerText(), why);
  await page.mouse.move(0, 0);
  await tip.waitFor({ state: "detached" });
}
const SHARING_OFF =
  "Screen sharing is off there. It is turned on at Garden Mac, with Touch ID or the password.";

/** The screen line comes after the two work lines, its button in the column of theirs. */
async function screenLineLast({ card, name }) {
  const { order, ends } = await card.evaluate((element) => {
    const parts = [
      '[data-direction="incoming"]',
      '[data-direction="outgoing"]',
      "[data-machine-screen-line]",
      "[data-connection-details]",
    ].map((selector) => element.querySelector(selector));
    const end = (selector) =>
      Math.round(element.querySelector(selector).getBoundingClientRect().right);
    return {
      order: parts.map((part) => Math.round(part.getBoundingClientRect().top)),
      ends: [
        end('[data-direction-action="stop"]'),
        end('[data-direction-action="extend"]'),
        end("[data-screen-share-ask-setup]"),
      ],
    };
  });
  check(
    `${name}: work in, work out, screen, fold`,
    order.every((top, index) => index === 0 || top > order[index - 1]),
    order.join(", "),
  );
  check(`${name}: the three buttons end together`, new Set(ends).size === 1, ends.join(", "));
}

/** The folded card's one summary, whole: no words cut off. */
async function wholeSummary({ card, name }) {
  const summary = card.locator("[data-machine-summary]");
  check(
    `${name}: summary names both directions`,
    (await summary.innerText()).endsWith(
      "Garden Mac can start work on Studio Mac · Studio Mac can start work on Garden Mac",
    ),
    await summary.innerText(),
  );
  equal(
    `${name}: summary is not cut`,
    await summary.evaluate((line) => [
      line.scrollWidth <= line.clientWidth,
      line.scrollHeight <= line.clientHeight,
      getComputedStyle(line).textOverflow,
    ]),
    [true, true, "clip"],
  );
}

/** True of every other-machine card on the page, in every scene. */
async function everyCard({ page, name }) {
  const cards = await page
    .locator("[data-settings-page-scroll] li.machine-card[aria-label]")
    .evaluateAll((all) =>
      all
        // This machine's own card is in a fold of its own and keeps its accounts list.
        .filter((card) => card.closest("[data-machine-here-details]") === null)
        .map((card) => {
          const more = [...card.querySelectorAll("[data-machine-more]")];
          return {
            machine: card.getAttribute("aria-label"),
            text: card.innerText,
            addresses: card.outerHTML.includes("@example.test"),
            nested: card.querySelectorAll("li.machine-card").length,
            tiles: card.querySelectorAll("[data-machine-color-button]").length,
            // Beside the machine's name and the fold, not in the card's body.
            menusInHeader: more.filter(
              (button) => button.parentElement.querySelector("h3") !== null,
            ).length,
            menus: card.querySelectorAll('[aria-label^="More for"], [aria-label^="More actions"]')
              .length,
            buttons: [...card.querySelectorAll("button")].map((button) => button.innerText.trim()),
            header: [...(card.firstElementChild?.querySelectorAll("button") ?? [])]
              .filter((button) => /projects|screen|view yet/i.test(button.innerText))
              .map((button) => [
                button.classList.contains("sm:h-6"),
                button.getBoundingClientRect().height,
              ]),
          };
        }),
    );
  check(`${name}: has cards`, cards.length > 0);
  for (const card of cards) {
    const on = `${name}: ${card.machine}`;
    for (const gone of [
      "Connection details",
      "Most access for agents",
      "Its app sees this machine",
      "Saved here",
      "Ask Garden Mac",
    ])
      // A machine still to be allowed names its first level this way in its setup step.
      // Since 2089 "Ask" is also the button on a work line that ran out.
      if (
        !(gone === "Most access for agents" && name.startsWith("k-")) &&
        !(gone === "Ask Garden Mac" && name.startsWith("q-"))
      )
        check(`${on}: no "${gone}"`, !card.text.includes(gone));
    check(`${on}: no Change… button`, !card.buttons.includes("Change…"), card.buttons.join(", "));
    equal(`${on}: AC-11 one menu, in the header`, [card.menus, card.menusInHeader], [1, 1]);
    check(`${on}: AC-12 no address`, !card.addresses);
    equal(`${on}: AC-10 no card in the card`, [card.nested, card.tiles], [0, 1]);
    equal(`${on}: AC-13 header buttons are xs`, card.header, [
      [true, 24],
      [true, 24],
    ]);
  }
}

/** AC-07 and AC-08: a grant that ends on a date has its level and Extend on the line. */
async function datedLine({ card, name }) {
  equal(`${name}: AC-07 level on the line`, await level(card).innerText(), "Full access");
  check(`${name}: AC-07 level can be changed`, await level(card).isEnabled());
  equal(`${name}: AC-07 nothing to confirm yet`, await action(card, "change-access").count(), 0);
  equal(
    `${name}: AC-08 end date`,
    await outgoing(card).locator(NOTE).innerText(),
    "Ends January 26. It does not renew by itself.",
  );
  equal(`${name}: AC-08 Extend`, await action(card, "extend").innerText(), "Extend");
}

/** AC-10 and AC-12: what the open fold of a listed machine holds. */
async function foldParts({ card, name, scene }) {
  const parts = panel(card);
  for (const tool of ["Check readiness", "Install tools", "Terminal"])
    equal(
      `${name}: AC-10 ${tool}`,
      await parts.getByRole("button", { name: tool, exact: true }).count(),
      1,
    );
  const route = parts.locator("[data-machine-route]");
  equal(`${name}: AC-10 one route line`, await route.count(), 1);
  const said = await route.innerText();
  check(`${name}: AC-10 route in words`, said.startsWith("Reached through Persi"), said);
  check(`${name}: AC-10 host`, said.includes("garden-7f3a.connect.example.test"), said);
  equal(
    `${name}: AC-10 Copy`,
    await route.getByRole("button", { name: "Copy address" }).innerText(),
    "Copy",
  );
  const accounts = parts.locator("[data-machine-accounts]");
  equal(`${name}: AC-12 one accounts line`, await accounts.count(), 1);
  check(
    `${name}: AC-12 count`,
    (await accounts.innerText()).includes("3 providers signed in"),
    await accounts.innerText(),
  );
  equal(
    `${name}: AC-12 link`,
    await accounts.getByRole("link", { name: "Open in Providers" }).count(),
    1,
  );
  const text = await parts.innerText();
  check(`${name}: AC-10 no second status`, !/\bConnected\b|Garden MacBook Pro/.test(text), text);
  equal(
    `${name}: AC-09 connection link`,
    [text.includes("Optional app connection"), text.includes("Make connection link")],
    scene.query === "other-account" ? [true, true] : [false, false],
  );
  check(`${name}: AC-09 never says No`, !/\bNo\b/.test(text), text);
  // The three lines start their controls at one edge.
  const edges = await parts.evaluate((element) =>
    ["[data-machine-tools]", "[data-machine-route]", "[data-machine-accounts]"].map((line) =>
      Math.round(element.querySelector(line).children[1].getBoundingClientRect().left),
    ),
  );
  check(`${name}: fold lines line up`, new Set(edges).size === 1, edges.join(", "));
}

const terminalCode = (card) => outgoing(card).locator("[data-terminal-code] > summary");
/** An ask that waits, was answered or cannot be made: words, and nothing to press again. */
const asked =
  (...words) =>
  async ({ card, name }) => {
    const line = await outgoing(card).innerText();
    for (const said of words) check(`${name}: 2089 says ${said}`, line.includes(said), line);
    equal(`${name}: 2089 no second ask`, await action(card, "ask").count(), 0);
  };

/** Facts of the card at rest, by scene, each with the same argument as in BEFORE. */
const AFTER = {
  "x-renewal-failed": async ({ card, name }) => {
    const summary = await card.locator("[data-machine-summary]").innerText();
    check(
      name,
      summary.includes(
        "Studio Mac can start work on Garden Mac · Automatic renewal failed. Persi will retry.",
      ),
      summary,
    );
  },
  "a-folded": async (given) => {
    await quietButton(given, "Screen is off", SHARING_OFF);
    await wholeSummary(given);
  },
  "b-open": async (given) => {
    const { card, name } = given;
    await datedLine(given);
    await screenLineLast(given);
    equal(
      `${name}: AC-10 fold is closed`,
      [
        await fold(card).innerText(),
        await fold(card).getAttribute("aria-expanded"),
        await panel(card).count(),
      ],
      ["Set up and repair", "false", 0],
    );
    const line = card.locator("[data-screen-share-readiness]");
    check(
      `${name}: AC-14 screen line`,
      (await line.innerText()).startsWith("You can't view Garden Mac's screen yet"),
      await line.innerText(),
    );
    equal(
      `${name}: AC-14 one reason, no list`,
      [
        await line.locator("[data-screen-share-missing]").count(),
        await line.locator("[data-screen-share-steps]").count(),
      ],
      [1, 0],
    );
    equal(
      `${name}: AC-14 Remind me on`,
      await line.locator("[data-screen-share-ask-setup]").innerText(),
      "Remind me on Garden Mac",
    );
  },
  "c-details": foldParts,
  "d-renewable": async ({ card, name }) => {
    equal(
      `${name}: AC-08 no date, no Extend`,
      [await outgoing(card).locator(NOTE).count(), await action(card, "extend").count()],
      [0, 0],
    );
    equal(`${name}: AC-07 level on the line`, await level(card).innerText(), "Full access");
  },
  "e-offline": async ({ card, name }) => {
    equal(`${name}: AC-13 disabled`, await screenButton(card), ["View screen", false]);
    const text = await card.innerText();
    check(`${name}: AC-10 last seen`, text.includes("last seen 2h ago"), text);
    check(`${name}: AC-10 reason and retry`, text.includes("No answer.") && text.includes("Retry"));
    equal(
      `${name}: one retry, and no screen line that says it again`,
      [
        await card.getByRole("button", { name: "Retry now" }).count(),
        await count(card, "[data-screen-share-readiness]"),
        await card.locator("[data-machine-screen-line]").isVisible(),
        text.includes("Cannot reach"),
      ],
      [1, 0, false, false],
    );
  },
  "f-additional": async ({ card, name }) => {
    equal(`${name}: AC-13 ready`, await screenButton(card), ["View screen", true]);
    equal(`${name}: no level before a grant`, await level(card).count(), 0);
  },
  "g-no-manage": async (given) => {
    const { card, name } = given;
    equal(`${name}: AC-07 level shown`, await level(card).innerText(), "Full access");
    check(`${name}: AC-07 level disabled`, await level(card).isDisabled());
    equal(
      `${name}: AC-07 nothing to press`,
      [await action(card, "extend").count(), await action(card, "change-access").count()],
      [0, 0],
    );
    check(
      `${name}: AC-07 says why`,
      (await outgoing(card).innerText()).includes("needs Manage access"),
    );
    await foldParts(given);
  },
  "h-other-account": foldParts,
  "i-refusing": datedLine,
  "j-code": async ({ card, name }) => {
    check(`${name}: 2089 needs no code to try`, await action(card, "extend").isEnabled());
    const field = outgoing(card).getByRole("textbox");
    equal(`${name}: 2089 the code field is folded`, await field.isVisible(), false);
    await terminalCode(card).click();
    check(
      `${name}: the code field shows its whole hint`,
      await field.evaluate((input) => {
        const pen = document.createElement("canvas").getContext("2d");
        const style = getComputedStyle(input);
        pen.font = `${style.fontSize} ${style.fontFamily}`;
        const room =
          input.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
        return pen.measureText(input.placeholder).width <= room;
      }),
    );
  },
  "v-send-only": async ({ card, name }) => {
    check(name, (await card.innerText()).includes("One way"));
    equal(
      name,
      await card.locator("[data-direction]").first().getAttribute("data-direction"),
      "outgoing",
    );
    check(
      name,
      (await card.locator('[data-direction="incoming"]').innerText()).includes("Optional"),
    );
  },
  "w-expired": async ({ card, name }) => {
    const text = await card.innerText();
    check(
      name,
      !text.includes("One way") &&
        text.includes("Its access ran out.") &&
        !text.includes("Optional"),
      text,
    );
    equal(name, await card.locator('[data-direction-action="allow-setup"]').count(), 1);
  },
  "q-ran-out": async ({ card, name }) => {
    equal(`${name}: 2089 one ask`, await action(card, "ask").count(), 1);
    equal(`${name}: 2089 no code field`, await outgoing(card).getByRole("textbox").count(), 0);
  },
  "r-ask-waiting": asked("has not read this yet", "open Settings > Machines"),
  "s-ask-received": asked("has the request. Choose Allow…"),
  "t-ask-declined": asked("chose Not now. You can ask again at"),
  "u-cannot-ask": asked("open Settings > Machines and choose Allow…"),
  "n-screen-blocked": async (given) => {
    await screenLineLast(given);
    await quietButton(
      given,
      "Can't view yet",
      "Persi needs Screen Recording there. At Garden Mac, allow it in System Settings > Privacy & Security > Screen & System Audio Recording, then quit and reopen Persi.",
    );
  },
  "o-turned-down": datedLine,
  "p-offline-folded": async (given) => {
    equal(`${given.name}: AC-13 disabled`, await screenButton(given.card), ["View screen", false]);
  },
  "l-screen-ready": async ({ card, name }) =>
    equal(`${name}: AC-13 ready`, await screenButton(card), ["View screen", true]),
  "m-screen-refused": async ({ card, name }) =>
    equal(`${name}: AC-13 unknown`, await screenButton(card), ["View screen", true]),
};

/** AC-07: a pick is only a draft until the confirm is pressed. */
async function pickAuto({ page, card, name }) {
  await pickLevel(page, card, "Auto");
  equal(
    `${name}: AC-07 confirm shown`,
    await action(card, "change-access").innerText(),
    "Change access",
  );
  equal(`${name}: AC-07 Extend gives way`, await action(card, "extend").count(), 0);
  equal(`${name}: AC-07 nothing written yet`, await written(page), []);
}

/** Presses Change access and reads why it did not take, with the level in force back. */
async function changeFails(given, said) {
  const { page, card, name, file } = given;
  await pickAuto(given);
  await action(card, "change-access").click();
  const alert = outgoing(card).getByRole("alert");
  await alert.waitFor();
  check(
    `${name}: AC-07 error on the line`,
    (await alert.innerText()).startsWith(said),
    await alert.innerText(),
  );
  await action(card, "extend").waitFor();
  equal(
    `${name}: AC-07 stored level again`,
    [await level(card).innerText(), await action(card, "change-access").count()],
    ["Full access", 0],
  );
  await fits(page, `${name}, refused`);
  await shoot(page, `${file}-refused`);
}

/** AC-13: a machine that is ready, or has not said, opens a viewer. */
async function opensViewer({ page, card, name }) {
  await viewScreen(card).click();
  equal(`${name}: AC-13 opens a viewer`, await viewers(page), ["Garden Mac"]);
}

/** 2156: the popup Extend opens, in one of its states. */
const extendPopup = (page, phase) => page.locator(`[data-extend-phase="${phase}"]`);
const extendConfirm = (page) => page.locator('[data-extend-action="confirm"]');
const EXTENDS = { call: "allowWorkers", input: { id: "garden-mac", access: "full-access" } };
/** Opens the popup and checks it says what is extended before anything is sent. */
async function opensExtend({ page, card, name }) {
  await action(card, "extend").click();
  const popup = extendPopup(page, "explain");
  await popup.waitFor();
  const said = await popup.innerText();
  for (const part of [
    "Extend Studio Mac's access to Garden Mac",
    "Agents on Studio Mac can start work on Garden Mac with Full access. This access ends January 8, 2027",
    "Garden Mac sets its length, normally 30 days. It replaces the time left and does not add to it.",
    "Nobody has to approve it on Garden Mac, and work already running there continues.",
    "Screen sharing and remote unlock have their own dates and do not change.",
  ])
    check(`${name}: 2156 AC-01 says "${part.slice(0, 40)}"`, said.includes(part), said);
  equal(`${name}: 2156 AC-01 nothing sent yet`, await written(page), []);
  equal(`${name}: 2156 AC-01 one button`, await extendConfirm(page).innerText(), "Extend now");
}

/** Presses made after the pictures of the card at rest, by scene. */
const PRESSES = {
  "y-extend": async (given) => {
    const { page, card, name, file } = given;
    await opensExtend(given);
    await shoot(page, `${file}-explain`);
    // Escape sends nothing.
    await page.keyboard.press("Escape");
    await extendPopup(page, "explain").waitFor({ state: "detached" });
    equal(`${name}: 2156 AC-01 Escape sends nothing`, await written(page), []);
    await action(card, "extend").click();
    await extendConfirm(page).click();
    const done = extendPopup(page, "done");
    await done.waitFor();
    const said = await done.innerText();
    check(
      `${name}: 2156 AC-03 new end`,
      said.includes("Extended. Studio Mac can start work on Garden Mac until January 26, 2027"),
      said,
    );
    check(
      `${name}: 2156 AC-03 old end`,
      said.includes("Before this it ended January 8, 2027"),
      said,
    );
    equal(`${name}: 2156 one change sent`, await written(page), [EXTENDS]);
    equal(
      `${name}: 2156 AC-06 the line's new end`,
      await outgoing(card).locator(NOTE).innerText(),
      "Ends January 26. It does not renew by itself.",
    );
    const toast = await page.locator('[data-slot="toast-viewport"]').innerText();
    check(
      `${name}: 2156 AC-03 toast`,
      toast.includes("Extended Studio Mac's access to Garden Mac") &&
        toast.includes("Before this it ended January 8, 2027"),
      toast,
    );
    await shoot(page, `${file}-done`);
    await done.getByRole("button", { name: "Done" }).click();
    await done.waitFor({ state: "detached" });
    // AC-04: inside the other machine's minute the popup offers no second send.
    await action(card, "extend").click();
    const recent = extendPopup(page, "recent");
    await recent.waitFor();
    check(
      `${name}: 2156 AC-04 says it just changed`,
      (await recent.innerText()).includes("This access changed less than a minute ago."),
      await recent.innerText(),
    );
    equal(`${name}: 2156 AC-04 no second send`, await extendConfirm(page).count(), 0);
    await shoot(page, `${file}-recent`);
    equal(`${name}: 2156 still one change`, await written(page), [EXTENDS]);
  },
  "y-extend-held": async (given) => {
    const { page, card, name, file } = given;
    await opensExtend(given);
    await extendConfirm(page).click();
    await extendPopup(page, "working").waitFor();
    equal(
      `${name}: 2156 AC-02 progress names the machine`,
      await extendPopup(page, "working").getByRole("status").innerText(),
      "Asking Garden Mac for a new term…",
    );
    equal(
      `${name}: 2156 AC-02 line is held`,
      [await action(card, "extend").innerText(), await level(card).isDisabled()],
      ["Saving…", true],
    );
    const waiting = extendPopup(page, "waiting");
    await waiting.waitFor();
    check(
      `${name}: 2156 AC-02 still waiting`,
      (await waiting.innerText()).includes("Still waiting for Garden Mac."),
      await waiting.innerText(),
    );
    await shoot(page, `${file}-waiting`);
    await page.evaluate(() => window.fixture.answer());
    await extendPopup(page, "done").waitFor();
    equal(`${name}: 2156 one change sent`, await written(page), [EXTENDS]);
  },
  "y-extend-refused": async (given) => {
    const { page, card, name, file } = given;
    await opensExtend(given);
    await extendConfirm(page).click();
    const failed = extendPopup(page, "failed");
    await failed.waitFor();
    check(
      `${name}: 2156 AC-05 reason in the popup`,
      (await failed.getByRole("alert").innerText()).startsWith(
        "Could not change access on Garden Mac. That machine could not be reached.",
      ),
      await failed.innerText(),
    );
    equal(`${name}: 2156 AC-05 retry`, await extendConfirm(page).innerText(), "Try again");
    await shoot(page, `${file}-failed`);
    await page.keyboard.press("Escape");
    await failed.waitFor({ state: "detached" });
    check(
      `${name}: 2156 AC-05 reason stays on the line`,
      (await outgoing(card).getByRole("alert").innerText()).startsWith(
        "Could not change access on Garden Mac.",
      ),
    );
  },
  "y-extend-limited": async (given) => {
    const { page, name, file } = given;
    await opensExtend(given);
    await extendConfirm(page).click();
    const failed = extendPopup(page, "failed");
    await failed.waitFor();
    check(
      `${name}: 2156 AC-04 limit is not a failure to extend`,
      (await failed.getByRole("alert").innerText()).startsWith(
        "This access changed less than a minute ago, so this change was not sent.",
      ),
      await failed.innerText(),
    );
    await shoot(page, `${file}-limited`);
  },
  "a-folded": async ({ page, card, name }) => {
    await viewScreen(card).click();
    await card.locator("[data-screen-share-readiness]").waitFor();
    await drawn(page);
    equal(
      `${name}: AC-13 opens the screen line`,
      [
        await card.locator("[data-machine-fold]").getAttribute("aria-expanded"),
        await page.evaluate(
          () => document.activeElement?.matches("[data-machine-screen-line]") === true,
        ),
      ],
      ["true", true],
    );
    equal(`${name}: AC-13 no viewer, no ask`, [await viewers(page), await written(page)], [[], []]);
  },
  "b-open": async (given) => {
    const { page, card, name, file } = given;
    await pickAuto(given);
    await fits(page, `${name}, level picked`);
    if (file.includes("1280")) await shoot(page, `${file}-picked`);
    await action(card, "change-access").click();
    await action(card, "extend").waitFor();
    equal(`${name}: AC-07 confirm writes`, await written(page), [
      { call: "allowWorkers", input: { id: "garden-mac", access: "auto" } },
    ]);
    equal(`${name}: AC-07 level in force`, await level(card).innerText(), "Auto");
    // 2156: the press opens a popup and sends nothing. The level changed a moment ago, so it
    // says that and offers no second send.
    await action(card, "extend").press("Enter");
    await extendPopup(page, "recent").waitFor();
    equal(`${name}: 2156 Extend sends nothing by itself`, (await written(page)).length, 1);
    await page.keyboard.press("Escape");
    await extendPopup(page, "recent").waitFor({ state: "detached" });
    check(`${name}: Extend keeps the focus`, await focused(action(card, "extend")));
  },
  "d-renewable": async (given) => {
    const { page, card, name } = given;
    await pickAuto(given);
    await action(card, "change-access").press("Enter");
    await action(card, "change-access").waitFor({ state: "detached" });
    await answeredLine(page, card);
    check(`${name}: the level takes the focus of the gone button`, await focused(level(card)));
  },
  "c-details": async ({ page, card, name, file }) => {
    const terminal = card.locator("[data-thread-terminal-drawer]");
    await panel(card).getByRole("button", { name: "Terminal", exact: true }).click();
    await terminal.waitFor();
    await fits(page, `${name}, terminal open`);
    await terminal.scrollIntoViewIfNeeded();
    if (file.includes("1280")) await shoot(page, `${file}-terminal`);
    await fold(card).click();
    await panel(card).waitFor({ state: "detached" });
    equal(`${name}: AC-10 terminal goes with the fold`, await terminal.count(), 0);
    await fold(card).click();
    await terminal.waitFor();
    equal(`${name}: AC-10 the shell was kept`, await written(page), []);

    // The card's menu is drawn over the page, not in the card.
    await card.locator("[data-machine-more]").click();
    const items = page.getByRole("menuitem");
    await items.first().waitFor();
    equal(`${name}: AC-11 menu`, await items.allInnerTexts(), [
      "Rename…",
      "Stop Studio Mac's workers on Garden Mac",
      "Remove machine",
    ]);
    await items.filter({ hasText: "Remove machine" }).click();
    const dialog = page.getByRole("alertdialog");
    await dialog.waitFor();
    check(
      `${name}: AC-11 Remove asks first`,
      (await dialog.innerText()).includes("Remove Garden Mac from this machine's list?"),
    );
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await dialog.waitFor({ state: "detached" });
    check(
      `${name}: AC-11 nothing removed`,
      !(await written(page)).some(({ call }) => call === "removeMachine"),
    );

    await panel(card).getByRole("link", { name: "Open in Providers" }).click();
    await page.waitForFunction(() => window.fixture.address().includes("/settings/providers"));
    check(
      `${name}: AC-12 link names the machine`,
      (await page.evaluate(() => window.fixture.address())).includes("machine=env-garden-mac"),
    );
  },
  "f-additional": async ({ page, card, name }) => {
    await action(card, "set-up").click();
    await panel(card).waitFor();
    await drawn(page);
    equal(`${name}: AC-10 Set up… focuses its step`, await focusedStep(page), "outgoing");
    equal(
      `${name}: setup steps`,
      await card
        .locator("[data-setup-step]")
        .evaluateAll((steps) => steps.map((step) => step.dataset.setupStep)),
      ["outgoing", "incoming"],
    );
    await fold(card).click();
    await panel(card).waitFor({ state: "detached" });
    await card.locator('[data-direction-action="allow-setup"]').click();
    const dialog = page.getByRole("alertdialog");
    await dialog.waitFor();
    check(
      `${name}: AC-10 Allow… asks at once`,
      (await dialog.innerText()).includes("Allow Attic Linux to run work on Studio Mac?"),
    );
    equal(
      `${name}: AC-10 its step is open`,
      await card.locator('[data-setup-step="incoming"]').count(),
      1,
    );
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await dialog.waitFor({ state: "detached" });
    equal(`${name}: nothing written`, await written(page), []);
  },
  "i-refusing": (given) =>
    changeFails(given, "Could not change access on Garden Mac. That machine could not be reached."),
  "o-turned-down": (given) =>
    changeFails(given, "Garden Mac did not allow workers from this machine. This machine's key"),
  "p-offline-folded": async ({ page, card, name }) => {
    await viewScreen(card).click({ force: true });
    await drawn(page);
    equal(
      `${name}: AC-13 a press does nothing`,
      [
        await card.locator("[data-machine-fold]").getAttribute("aria-expanded"),
        await viewers(page),
        await written(page),
      ],
      ["false", [], []],
    );
  },
  "j-code": async ({ page, card, name }) => {
    await pickLevel(page, card, "Auto");
    const confirm = action(card, "change-access");
    check(`${name}: 2089 confirm needs no code`, await confirm.isEnabled());
    await fits(page, `${name}, code needed`);
    await outgoing(card).getByRole("textbox").fill("GARDEN-7");
    await confirm.click();
    await action(card, "extend").waitFor();
    equal(`${name}: AC-07 sends the code`, await written(page), [
      {
        call: "allowWorkers",
        input: { id: "garden-mac", access: "auto", pairingCode: "GARDEN-7" },
      },
    ]);
    equal(
      `${name}: AC-07 the code is not kept`,
      await outgoing(card).getByRole("textbox").inputValue(),
      "",
    );
  },
  "w-expired": async ({ page, card, name, file }) => {
    const trigger = card.locator('[data-direction-action="allow-setup"]');
    await trigger.click();
    const dialog = page.getByRole("alertdialog");
    await dialog.waitFor();
    check(
      name,
      (await dialog.innerText()).includes(
        "Work access from Studio Mac to Garden Mac stays the same.",
      ),
    );
    check(name, await trigger.isDisabled());
    check(
      name,
      await card.locator('[data-setup-step="incoming"] [data-setup-action]').isDisabled(),
    );
    check(name, (await dialog.innerText()).includes("up to Auto."));
    await shoot(page, file + "-confirm");
    await dialog.getByRole("button", { name: "Confirm", exact: true }).click();
    await card.locator('[data-direction="incoming"][data-direction-allowed="yes"]').waitFor();
    equal(name, await written(page), [
      { call: "allowIncoming", input: { id: "garden-mac", access: "auto" } },
    ]);
    check(name, (await card.innerText()).includes("Both ways"));
    await shoot(page, file + "-result");
  },
  "q-ran-out": async ({ page, card, name }) => {
    await action(card, "ask").click();
    await drawn(page);
    equal(`${name}: 2089 asks, and allows nothing`, await written(page), [
      { call: "askMachine", input: { target: "env-garden-mac" } },
    ]);
  },
  "k-not-allowed": async ({ page, card, name, file }) => {
    check(
      name,
      (await card.innerText()).includes("One way") &&
        (await outgoing(card).innerText()).includes("Optional"),
    );
    await action(card, "set-up").click();
    await panel(card).waitFor();
    await drawn(page);
    equal(`${name}: AC-10 Set up… focuses its step`, await focusedStep(page), "outgoing");
    await shoot(page, `${file}-setup`);
  },
  "l-screen-ready": opensViewer,
  "m-screen-refused": opensViewer,
};

/** The checks true of the card before and after 2081. */
async function always({ page, card, name, scene }) {
  equal(`${name}: one card`, await card.count(), 1);
  const open = scene.open !== undefined;
  equal(
    `${name}: directions`,
    await card
      .locator("[data-direction]")
      .evaluateAll((rows) =>
        Object.fromEntries(
          rows.map((row) => [row.dataset.direction, row.dataset.directionAllowed]),
        ),
      ),
    open ? (scene.directions ?? { incoming: "yes", outgoing: "yes" }) : {},
  );
  if (scene.online !== false)
    equal(
      `${name}: screen line`,
      await card
        .locator("[data-screen-share-readiness]")
        .evaluateAll((lines) => lines.map((line) => line.dataset.screenShareReadiness)),
      scene.readiness === null ? [] : [scene.readiness],
    );
  if (scene.readiness === "missing")
    equal(`${name}: ask button`, await count(card, "[data-screen-share-ask-setup]"), 1);

  await fits(page, name);
}

/** The sheet is the app's own, at its real size, and nothing in it is wider than it. */
async function fits(page, name) {
  const box = await page.evaluate(() => {
    const sheet = document.querySelector("[data-app-sheet]");
    const scroll = sheet.querySelector("[data-settings-page-scroll]");
    const { width, height, right } = sheet.getBoundingClientRect();
    const past = [...scroll.querySelectorAll("button, a, input, p, h3")]
      .filter((element) => element.getClientRects().length > 0)
      .filter((element) => element.getBoundingClientRect().right > right)
      .map((element) => element.textContent);
    return {
      width,
      height,
      past,
      sideways: [sheet, scroll].some((element) => element.scrollWidth > element.clientWidth),
    };
  });
  const { width, height } = page.viewportSize();
  equal(
    `${name}: sheet size`,
    [box.width, box.height],
    [Math.min(1180, width - 80), Math.min(880, height - 80)],
  );
  equal(`${name}: nothing past the sheet`, [box.past, box.sideways], [[], false]);
}

async function shoot(page, file) {
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({
    path: NodePath.join(output, `${stage}-${file}.png`),
    animations: "disabled",
  });
  pictures++;
}

// ---- Toasts while a sheet is open (AC-15) ----

/** Where one toast sits with no sheet open, by the window's width: the same as before 2081. */
const TOAST_AT_REST = { 1280: [888, 76, 1248, 184], 1728: [1336, 76, 1696, 184] };
/** Longer than a toast without `timeout: 0` stays (DEFAULT_TOAST_TIMEOUT_MS). */
const PAST_DEFAULT_TIMEOUT = 11_000;

/** What the toasts draw, their dismiss buttons included, as [left, top, right, bottom]. */
const toastBoxes = (page) =>
  page.locator('[data-slot="toast-viewport"] > [data-position]').evaluateAll((toasts) =>
    toasts.map((toast) => {
      const boxes = [toast, toast.querySelector('[data-slot="toast-close"]')].map((element) =>
        element.getBoundingClientRect(),
      );
      return [
        Math.min(...boxes.map(({ left }) => left)),
        Math.min(...boxes.map(({ top }) => top)),
        Math.max(...boxes.map(({ right }) => right)),
        Math.max(...boxes.map(({ bottom }) => bottom)),
      ];
    }),
  );
const toastRoot = (page) =>
  page
    .locator('[data-slot="toast-viewport"] > [data-position]')
    .first()
    .evaluate((toast) => {
      const { left, top, right, bottom } = toast.getBoundingClientRect();
      return [left, top, right, bottom].map(Math.round);
    });
const raise = (page, thread) => page.evaluate((name) => window.fixture.raiseToast(name), thread);
const showSheets = (page, sheets) =>
  page.evaluate((count) => window.fixture.showSheets(count), sheets);
const openedThreads = (page) => page.evaluate(() => window.fixture.opened);
/** Waits until the toasts have stopped moving. */
const settled = (page) =>
  page.waitForFunction(
    () => {
      const now = JSON.stringify(
        [...document.querySelectorAll('[data-slot="toast-viewport"] > *')].map((element) =>
          element.getBoundingClientRect(),
        ),
      );
      const last = window.lastToastBoxes;
      window.lastToastBoxes = now;
      return now === last;
    },
    undefined,
    { polling: 150 },
  );

/**
 * The toasts touch neither the sheet's header row nor a card's header buttons. A card can be
 * scrolled to any height, so its buttons count as the whole strip of the page they move in.
 */
async function clearOfSheet(page, name) {
  await settled(page);
  const areas = await page.evaluate(() => {
    const box = ({ left, top, right, bottom }) => [left, top, right, bottom];
    const close = [...document.querySelectorAll('[aria-label="Close settings"]')].find(
      (button) => button.getClientRects().length > 0,
    );
    const buttons = [...document.querySelectorAll("[data-settings-page-scroll] li.machine-card")]
      .flatMap((card) => [
        // The color tile is a button once every machine is up to date, which these are not.
        ...card.firstElementChild.querySelectorAll("button, [data-machine-color-button]"),
      ])
      .map((button) => button.getBoundingClientRect())
      .filter(({ width }) => width > 0);
    const page = document.querySelector("[data-settings-page-scroll]").getBoundingClientRect();
    return {
      buttons: buttons.length,
      header: box(close.parentElement.getBoundingClientRect()),
      strip: [
        Math.min(...buttons.map(({ left }) => left)),
        page.top,
        Math.max(...buttons.map(({ right }) => right)),
        page.bottom,
      ],
    };
  });
  check(`${name}: found the card's header buttons`, areas.buttons >= 5, String(areas.buttons));
  const toasts = await toastBoxes(page);
  const touches = (a, b) => a[0] < b[2] && b[0] < a[2] && a[1] < b[3] && b[1] < a[3];
  for (const part of ["header", "strip"])
    check(
      `${name}: AC-15 toasts clear of the ${part}`,
      toasts.length > 0 && !toasts.some((toast) => touches(toast, areas[part])),
      JSON.stringify({ toasts, [part]: areas[part] }),
    );
  const { width, height } = page.viewportSize();
  check(
    `${name}: toasts inside the window`,
    toasts.every(
      ([left, top, right, bottom]) => left >= 0 && top >= 0 && right <= width && bottom <= height,
    ),
    JSON.stringify(toasts),
  );
}

async function toastClearOfSheet({ page, name, viewport, theme }) {
  const file = (part) => `toast-${part}-${theme}-${viewport.width}`;
  const action = page.locator('[data-slot="toast-action"]').first();
  const atRest = async (when) => {
    await settled(page);
    equal(`${name}: AC-15 unmoved ${when}`, await toastRoot(page), TOAST_AT_REST[viewport.width]);
  };
  await page.waitForFunction(() => window.fixture?.showSheets !== undefined);
  await raise(page, "Fix the login test");
  await action.waitFor();
  await atRest("with no sheet open");
  await shoot(page, file("no-sheet"));

  // The sheet opens under a toast that is up.
  await showSheets(page, 1);
  const card = cardOf(page, "Garden Mac");
  await card.waitFor();
  await clearOfSheet(page, `${name}, one toast`);
  await shoot(page, file("sheet"));

  // Nothing is under the toast that a person would press here.
  await card.locator("[data-machine-fold]").click();
  await card.locator("[data-screen-share-readiness]").waitFor();
  await page.getByRole("button", { name: "Close settings" }).click();
  equal(
    `${name}: AC-15 close button takes a click`,
    await page.evaluate(() => window.fixture.closed),
    1,
  );

  // Stays past the time an ordinary toast is given. Neither hovered nor focused: both stop the clock.
  await page.evaluate(() => {
    document.activeElement?.blur();
    window.fixture.raisePassingToast();
  });
  await page.mouse.move(viewport.width / 2, 1);
  equal(`${name}: both toasts are up`, (await toastBoxes(page)).length, 2);
  await page.waitForTimeout(PAST_DEFAULT_TIMEOUT);
  equal(
    `${name}: AC-15 only the action toast is still there`,
    await page.locator('[data-slot="toast-title"]').allInnerTexts(),
    ["Input needed"],
  );

  // A second sheet over the first, and the way back.
  await showSheets(page, 2);
  await page.getByRole("dialog", { name: "Usage" }).waitFor();
  await clearOfSheet(page, `${name}, two sheets`);
  await showSheets(page, 1);
  await page.getByRole("dialog", { name: "Usage" }).waitFor({ state: "detached" });
  await clearOfSheet(page, `${name}, back to one sheet`);

  await action.click();
  equal(`${name}: AC-15 click`, await openedThreads(page), ["Fix the login test"]);
  await action.waitFor({ state: "detached" });

  // Three at once, piled and then spread out by the pointer.
  await page.mouse.move(viewport.width / 2, 1);
  for (const thread of ["Plan the launch", "Tidy the docs", "Name the release"])
    await raise(page, thread);
  await clearOfSheet(page, `${name}, three toasts`);
  equal(
    `${name}: three toasts, piled`,
    [
      (await toastBoxes(page)).length,
      await page.locator('[data-slot="toast-viewport"] > [data-expanded]').count(),
    ],
    [3, 0],
  );
  await shoot(page, file("three"));
  await action.hover();
  await page.locator('[data-slot="toast-viewport"] > [data-expanded]').first().waitFor();
  await clearOfSheet(page, `${name}, three toasts spread out`);
  await shoot(page, file("three-spread"));
  await page.mouse.move(viewport.width / 2, 1);

  // F6 goes to the toasts, Tab to the newest one, its dismiss button and its action.
  await card.locator("[data-machine-fold]").focus();
  await page.keyboard.press("F6");
  for (let press = 0; press < 3; press++) await page.keyboard.press("Tab");
  check(`${name}: AC-15 F6 and Tab reach the action`, await focused(action));
  await page.keyboard.press("Enter");
  equal(`${name}: AC-15 Enter`, await openedThreads(page), [
    "Fix the login test",
    "Name the release",
  ]);
  // Each toast leaves with a short fade; the next press waits for it.
  const actions = (count) =>
    page.waitForFunction(
      (left) => document.querySelectorAll('[data-slot="toast-action"]').length === left,
      count,
    );
  await actions(2);
  await page.locator('[data-slot="toast-close"]').first().click();
  await actions(1);

  // The sheet closes under a toast that is up.
  await showSheets(page, 0);
  await page.locator("[data-app-sheet]").waitFor({ state: "detached" });
  await page.mouse.move(0, 0);
  await atRest("after the sheet closed");
}

/**
 * Every entry of the sheet's nav can be brought clear of the toasts (piled, not spread out), at
 * the nav's longest: the App area open, whose pages come last.
 */
async function toastClearOfNav({ page, name, viewport, theme }) {
  await cardOf(page, "Garden Mac").waitFor();
  const entries = page.locator('[data-slot="settings-nav"] nav button');
  const navEnd = () =>
    page
      .locator('[data-slot="settings-nav"] [data-slot="scroll-area-viewport"]')
      .evaluate((element) => Math.round(element.getBoundingClientRect().bottom));
  const endAtRest = await navEnd();
  const covered = async () => {
    await settled(page);
    const toasts = await toastBoxes(page);
    const under = [];
    for (const entry of await entries.all()) {
      await entry.evaluate((element) => element.scrollIntoView({ block: "nearest" }));
      const [left, top, right, bottom] = await entry.evaluate((element) => {
        const box = element.getBoundingClientRect();
        return [box.left, box.top, box.right, box.bottom];
      });
      if (toasts.some((box) => box[0] < right && left < box[2] && box[1] < bottom && top < box[3]))
        under.push(await entry.innerText());
    }
    // The last entry takes a press down to its edge: a toast also answers a little above itself.
    const pressable = await entries.last().evaluate((element) => {
      const { left, right, bottom } = element.getBoundingClientRect();
      return element.contains(document.elementFromPoint((left + right) / 2, bottom - 1));
    });
    if (!pressable) under.push("the last entry's edge");
    return under;
  };
  check(
    `${name}: found the App pages`,
    (await entries.count()) > 12,
    String(await entries.count()),
  );
  await raise(page, "Fix the login test");
  await page.locator('[data-slot="toast-action"]').first().waitFor();
  equal(`${name}: nav entries stuck under one toast`, await covered(), []);
  await clearOfSheet(page, name);
  await shoot(page, `toast-nav-${theme}-${viewport.width}`);
  for (const thread of ["Plan the launch", "Tidy the docs"]) await raise(page, thread);
  equal(`${name}: nav entries stuck under three toasts`, await covered(), []);

  // The nav takes its room back once the toasts are gone.
  for (let left = 3; left > 0; left--) {
    await page.locator('[data-slot="toast-close"]').first().click();
    await page.waitForFunction(
      (count) => document.querySelectorAll('[data-slot="toast-action"]').length === count,
      left - 1,
    );
  }
  equal(`${name}: nav is full height again`, await navEnd(), endAtRest);
}

/** Below `md` the nav is on top of the page, with no column beside it: toasts stay where they were. */
async function toastInNarrowWindow({ page, name, viewport }) {
  await cardOf(page, "Garden Mac").waitFor();
  await raise(page, "Fix the login test");
  await page.locator('[data-slot="toast-action"]').first().waitFor();
  await settled(page);
  const [box] = await toastBoxes(page);
  const { closeEnd, scroll } = await page.evaluate(() => {
    const close = [...document.querySelectorAll('[aria-label="Close settings"]')].find(
      (button) => button.getClientRects().length > 0,
    );
    return {
      closeEnd: close.getBoundingClientRect().bottom,
      scroll: document.querySelector("[data-settings-page-scroll]").getBoundingClientRect().top,
    };
  });
  check(
    `${name}: toast between the close button and the page at ${viewport.height}`,
    box[1] >= closeEnd && box[3] <= scroll,
    JSON.stringify({ box, closeEnd, scroll }),
  );
}

/** Opens one scene, runs its checks, takes its pictures. */
const run = (id, scene, theme, viewport) =>
  onPage(
    `${id} ${theme} ${viewport.width}`,
    `scene=${scene.query}&theme=${theme}`,
    viewport,
    (given) => atCard({ ...given, id, scene }),
  );

/** Runs `body` on a fresh page of the fixture and reports its errors. */
async function onPage(name, query, viewport, body) {
  const context = await browser.newContext({
    viewport,
    deviceScaleFactor: 2,
    // The card prints dates the reader's way.
    locale: "en-US",
    timezoneId: "UTC",
    reducedMotion: "reduce",
  });
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });
  // Nothing here talks to a server: a request elsewhere is a read the fixture forgot.
  await context.route(
    (url) => url.origin !== origin,
    (route) => {
      errors.push(`request to ${route.request().url()}`);
      return route.abort();
    },
  );
  try {
    await page.clock.setFixedTime(NOW);
    await page.goto(`${origin}/?${query}`);
    await body({ page, name, viewport, theme: new URLSearchParams(query).get("theme") });
  } catch (error) {
    problems.push(`${name}: ${error}`);
  }
  equal(`${name}: no errors`, errors, []);
  await context.close();
}

async function atCard({ page, name, viewport, theme, id, scene }) {
  const card = cardOf(page, scene.machine ?? "Garden Mac");
  await card.waitFor();
  if (scene.open !== undefined) {
    await openCard(card);
    if (scene.online !== false) await card.locator("[data-screen-share-readiness]").waitFor();
    if (scene.open === "details") await openDetails(page, card);
  }
  // Menus put the focus back on their button; a picture shows the card at rest.
  await page.evaluate(() => document.activeElement?.blur());
  await page.mouse.move(0, 0);
  await drawn(page);
  const given = { page, card, name, scene };
  await always(given);
  if (stage === "after") await everyCard(given);
  await (stage === "before" ? BEFORE : AFTER)[id]?.(given);

  const file = `${id}-${theme}-${viewport.width}`;
  const scroll = page.locator("[data-settings-page-scroll]");
  await scroll.evaluate((element) => element.scrollTo(0, 0));
  await shoot(page, file);
  // A card longer than the sheet has a second picture of its end.
  if (await scroll.evaluate((element) => element.scrollHeight > element.clientHeight)) {
    await scroll.evaluate((element) => element.scrollTo(0, element.scrollHeight));
    await shoot(page, `${file}-end`);
  }

  if (stage === "after") {
    await scroll.evaluate((element) => element.scrollTo(0, 0));
    await PRESSES[id]?.({ ...given, file });
  }
}

for (const [id, scene] of Object.entries(SCENES))
  for (const viewport of scene.sizes ?? [LAPTOP])
    for (const theme of scene.themes ?? ["dark"]) await run(id, scene, theme, viewport);
if (stage === "after")
  for (const viewport of [LAPTOP, DESKTOP])
    for (const theme of ["light", "dark"])
      await onPage(
        `toast ${theme} ${viewport.width}`,
        `scene=dated&theme=${theme}&sheets=0`,
        viewport,
        toastClearOfSheet,
      );
/** The app's notice about access, on the machine that was asked and on the one that ran out. */
async function accessNotice(page, name, words, press, sent) {
  const notice = page.locator("[data-machine-access-notice]");
  await notice.waitFor();
  const kind = await notice.getAttribute("data-machine-access-notice");
  const said = await notice.innerText();
  check(`${name}: 2089 says ${words}`, said.includes(words), said);
  await shoot(page, name.replaceAll(" ", "-"));
  await notice.locator(press).click();
  // Answered: the next news, if any, takes its place.
  await page.locator(`[data-machine-access-notice="${kind}"]`).waitFor({ state: "detached" });
  equal(
    `${name}: 2089 sends`,
    (await written(page)).map(({ call }) => call),
    sent,
  );
}
if (stage === "after")
  for (const [scene, words, press, sent] of [
    [
      "asked-here",
      "Garden Mac asks to start work on Studio Mac",
      "[data-access-later]",
      ["declineAsk"],
    ],
    ["ran-out", "any more", "[data-access-ask]", ["askMachine"]],
    ["ending", "only until", "[data-access-later]", []],
  ])
    for (const theme of ["light", "dark"])
      await onPage(
        `notice ${scene} ${theme}`,
        `scene=${scene}&theme=${theme}&sheets=0&notice=1`,
        LAPTOP,
        ({ page, name }) => accessNotice(page, name, words, press, sent),
      );
if (stage === "after") {
  const nav = "scene=dated&theme=dark&nav=/settings/general";
  for (const viewport of [
    LAPTOP,
    DESKTOP,
    { width: 1024, height: 768 },
    { width: 768, height: 700 },
  ])
    await onPage(`toast over the nav ${viewport.width}`, nav, viewport, toastClearOfNav);
  for (const viewport of [
    { width: 700, height: 800 },
    { width: 390, height: 844 },
  ])
    await onPage(
      `toast ${viewport.width}`,
      "scene=dated&theme=dark",
      viewport,
      toastInNarrowWindow,
    );
}

await browser.close();
server.close();
if (problems.length > 0) {
  console.error(problems.join("\n"));
  console.error(`${problems.length} failed, ${passed} passed`);
  process.exit(1);
}
console.log(`${passed} checks passed, ${pictures} pictures in ${output}`);
