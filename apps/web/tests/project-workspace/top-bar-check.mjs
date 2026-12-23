/* The coordinator's top bar at every pane width (`?resources=quiet|full|hot`, `?fallback` for
   another machine's coordinator, a clicked thread for a split pane).
   Sweep: no two controls overlap, none is cut and none leaves the bar's content box, both CPU
   and RAM values show, nothing in the pane scrolls sideways, and the fold follows the pane,
   not the window. Insets: none (a browser, Linux), the macOS window buttons with the sidebar
   collapsed, the Windows window buttons with a wider face for Segoe UI.
   Then: wheel and programmatic scrolling to both ends, the real divider dragged both ways,
   Tab order, tooltips, and the More menu for controls that left the bar.
   `TOP_BAR_RECORD_ONLY=1` records failures without a non-zero exit, for a build before the fix.
   Always headless; screenshots and probe.json go to UI_EVIDENCE_DIR. */
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
const { chromium } = await import(
  process.env.PLAYWRIGHT_MODULE
    ? NodeURL.pathToFileURL(process.env.PLAYWRIGHT_MODULE).href
    : "playwright"
);
const out = process.env.UI_EVIDENCE_DIR ?? "/tmp/studio-top-bar";
await NodeFSP.mkdir(out, { recursive: true });
const origin = `http://127.0.0.1:${process.env.PROJECT_UI_PORT ?? 5788}`;
const recordOnly = process.env.TOP_BAR_RECORD_ONLY === "1";
const executablePath =
  process.env.PLAYWRIGHT_EXECUTABLE_PATH ?? process.env.PLAYWRIGHT_EXECUTABLE ?? undefined;
const browser = await chromium.launch({
  headless: true,
  ...(executablePath ? { executablePath } : {}),
});
const failures = [];
const check = (ok, message) => {
  if (!ok) failures.push(message);
};

const INSETS = {
  none: { from: 300, css: "" },
  // 90px of window buttons, the sidebar button and its gap; a split pane is 360px or more.
  macos: { from: 360, css: ".sws-topbar{padding-left:130px !important}" },
  // Only a coordinator alone in the window sits under the Windows buttons.
  windows: {
    from: 440,
    css: ".sws-topbar{padding-right:150px !important} .sws-topbar *{font-family:Verdana, sans-serif !important}",
  },
};
const SPLIT = "?artifacts&report&split&resources=";
const SCENES = [
  { name: "photo", query: `${SPLIT}quiet`, artifacts: "288", files: "12", inset: "none" },
  {
    name: "photo-dark",
    query: `${SPLIT}quiet`,
    artifacts: "288",
    files: "12",
    inset: "none",
    dark: true,
  },
  { name: "full", step: 10, query: `${SPLIT}full`, artifacts: "1288", files: "128", inset: "none" },
  {
    name: "small-window",
    query: `${SPLIT}full`,
    artifacts: "1288",
    files: "128",
    inset: "none",
    window: 1100,
  },
  {
    name: "remote",
    query: `?fallback&artifacts&report&resources=full`,
    artifacts: "1288",
    files: "128",
    waiting: "128",
    inset: "none",
  },
  { name: "busy-owner", query: `${SPLIT}hot`, artifacts: "1288", files: "128", inset: "none" },
  { name: "macos", query: `${SPLIT}full`, artifacts: "1288", files: "128", inset: "macos" },
  {
    name: "macos-remote",
    query: `?fallback&artifacts&report&resources=full`,
    artifacts: "1288",
    files: "128",
    waiting: "128",
    inset: "macos",
  },
  {
    name: "windows",
    query: `?artifacts&report&resources=full`,
    artifacts: "1288",
    files: "128",
    waiting: "128",
    inset: "windows",
    closed: true,
  },
  {
    name: "personal",
    query: "?personal&artifacts&report&resources=full",
    waiting: "128",
    inset: "none",
  },
  {
    name: "personal-macos",
    query: "?personal&artifacts&report&resources=full",
    waiting: "128",
    inset: "macos",
  },
  {
    name: "worst-macos",
    query: "?fallback&artifacts&report&resources=hot",
    files: "128",
    waiting: "1288",
    inset: "macos",
  },
  // The same panes either side of the 760px window width, where the layout is a phone's.
  {
    name: "closed-large",
    query: "?artifacts&report&resources=full",
    artifacts: "1288",
    files: "128",
    inset: "none",
    closed: true,
    until: 700,
  },
  {
    name: "closed-small",
    query: "?artifacts&report&resources=full",
    artifacts: "1288",
    files: "128",
    inset: "none",
    closed: true,
    until: 700,
    window: 720,
  },
];
const SHOTS = new Set([300, 360, 420, 480, 580, 680, 800, 1000]);

async function open(scene) {
  const page = await browser.newPage({
    viewport: { width: scene.window ?? 1700, height: 520 },
    deviceScaleFactor: 2,
    colorScheme: scene.dark ? "dark" : "light",
  });
  page.on("pageerror", (error) => check(false, `${scene.name}: page error ${error.message}`));
  await page.goto(`${origin}/${scene.query}`, { timeout: 120_000 });
  await page.locator(".sws-topbar .mr-pill").waitFor({ timeout: 120_000 });
  // A thread beside the coordinator: the bar then has Artifacts too.
  if (scene.query.startsWith(SPLIT)) {
    await page.locator(".sws-thread-open").first().click();
    await page.locator(".sws-artifacts-button").waitFor();
  }
  if (scene.closed) {
    const toggle = page.locator(".sws-overview-toggle");
    if ((await toggle.getAttribute("aria-pressed")) === "true") await toggle.click();
  }
  await page.evaluate((input) => {
    document.documentElement.classList.toggle("dark", input.dark === true);
    const text = (selector, value) => {
      const node = document.querySelector(selector);
      if (node && value) node.textContent = value;
    };
    text(".sws-artifacts-button .sws-count", input.artifacts);
    const files = document.querySelector(".sws-topbar [data-thread-artifacts] > span");
    if (files) files.textContent = input.files;
    if (input.waiting) {
      const toggle = document.querySelector(".sws-overview-toggle");
      let badge = toggle.querySelector(".sws-count");
      if (!badge) {
        badge = document.createElement("span");
        badge.className = "sws-count sws-count-waiting";
        toggle.append(badge);
      }
      badge.textContent = input.waiting;
    }
  }, scene);
  if (INSETS[scene.inset].css) await page.addStyleTag({ content: INSETS[scene.inset].css });
  return { page, style: await page.addStyleTag({ content: "/* width */" }) };
}
const settle = (page) =>
  page.evaluate(
    () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))),
  );
async function setWidth(page, style, width) {
  await style.evaluate(
    (node, value) =>
      (node.textContent = `.project-coordinator{width:${value}px !important;justify-self:start;flex:none !important}`),
    width,
  );
  await settle(page);
}

function measure() {
  const bar = document.querySelector(".sws-topbar");
  const box = bar.getBoundingClientRect();
  const css = getComputedStyle(bar);
  const left = box.left + Number.parseFloat(css.paddingLeft);
  const right = box.right - Number.parseFloat(css.paddingRight);
  const visible = (node) =>
    node.checkVisibility({ visibilityProperty: true }) && node.getBoundingClientRect().width > 2;
  const name = (node) =>
    (node.getAttribute("aria-label") || node.textContent || node.className).trim().slice(0, 40);
  const controls = [...bar.querySelectorAll("button, h1, .sws-tag, [data-window-machine]")].filter(
    visible,
  );
  const overlaps = [];
  controls.forEach((first, index) => {
    for (const second of controls.slice(index + 1)) {
      const a = first.getBoundingClientRect();
      const b = second.getBoundingClientRect();
      if (
        Math.min(a.right, b.right) - Math.max(a.left, b.left) > 0.5 &&
        Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 0.5
      )
        overlaps.push(`${name(first)} x ${name(second)}`);
    }
  });
  // The project icon's hit area reaches 3px past the box by design.
  const outside = controls
    .filter((node) => {
      const rect = node.getBoundingClientRect();
      return rect.left < left - 3.5 || rect.right > right + 0.5;
    })
    .map(name);
  // Every painted icon, badge or word inside its own button.
  const cut = controls
    .filter((node) => node.tagName === "BUTTON")
    .filter((node) => {
      const rect = node.getBoundingClientRect();
      return [...node.querySelectorAll("svg, span")].some((part) => {
        if (!visible(part) || part.closest(".sr-only")) return false;
        const inner = part.getBoundingClientRect();
        return (
          inner.left < rect.left - 0.5 ||
          inner.right > rect.right + 0.5 ||
          inner.top < rect.top - 0.5 ||
          inner.bottom > rect.bottom + 0.5 ||
          (part.children.length === 0 && part.scrollWidth > Math.ceil(inner.width) + 1)
        );
      });
    })
    .map(name);
  const pill = bar.querySelector(".mr-pill");
  const values = [...pill.querySelectorAll("span")]
    .filter((node) => node.children.length === 0 && visible(node))
    .map((node) => node.textContent)
    .join(" ");
  const sideways =
    bar.scrollWidth > bar.clientWidth ? [`${bar.scrollWidth - bar.clientWidth}px`] : [];
  // A value starts by its own icon, never nearer the other one.
  const strays = [...bar.querySelectorAll(".mr-stat")].filter(visible).filter((stat) => {
    const text = document.createRange();
    text.selectNodeContents(stat.querySelector(".mr-stat-value"));
    const icon = stat.querySelector("svg").getBoundingClientRect();
    return text.getBoundingClientRect().left - icon.right > 6;
  }).length;
  const tagCut = [...bar.querySelectorAll(".sws-project-machine-name, .sws-project-machine")]
    .filter((node) => visible(node) && node.scrollWidth > node.clientWidth + 1)
    .some((node) => getComputedStyle(node).textOverflow !== "ellipsis" || node.children.length > 0);
  const wrapped = [...bar.querySelectorAll(".sws-tag, h1")].some(
    (node) => visible(node) && node.getBoundingClientRect().height > 26,
  );
  const artifacts = bar.querySelector(".sws-artifacts-button");
  const title = bar.querySelector("h1");
  return {
    fold: bar.dataset.fold?.split(" ").at(-1) ?? null,
    values,
    percents: (values.match(/\d+%/g) ?? []).length,
    name: Math.round(title.getBoundingClientRect().width),
    nameCut: title.scrollWidth > title.clientWidth,
    artifacts: artifacts
      ? visible(artifacts)
        ? artifacts.innerText.replace(/\s+/g, " ").trim()
        : "in More"
      : null,
    unnamed: controls.filter(
      (node) => node.tagName === "BUTTON" && !node.getAttribute("aria-label"),
    ).length,
    strays,
    tagCut,
    wrapped,
    overlaps,
    outside,
    cut,
    sideways,
  };
}

const results = [];
async function sweep(scene) {
  const { page, style } = await open(scene);
  for (let width = INSETS[scene.inset].from; width <= 1200; width += scene.step ?? 20) {
    if (width > (scene.until ?? (scene.window ? 700 : 1200))) break;
    await setWidth(page, style, width);
    const state = { scene: scene.name, width, ...(await page.evaluate(measure)) };
    results.push(state);
    if (SHOTS.has(width))
      await page.screenshot({
        path: NodePath.join(out, `${scene.name}-${width}.png`),
        clip: await page.locator(".sws-topbar").boundingBox(),
      });
  }
  await page.close();
}

/** Scrolls everything around the bar to both ends; the bar must not move. */
async function scrollBothEnds() {
  const { page, style } = await open(SCENES[2]);
  for (const width of [300, 420, 580, 720]) {
    await setWidth(page, style, width);
    const place = () =>
      page.evaluate(() =>
        [...document.querySelectorAll(".sws-topbar, .sws-topbar button")].map((node) =>
          Math.round(node.getBoundingClientRect().left),
        ),
      );
    const before = JSON.stringify(await place());
    await page.mouse.move(width / 2, 22);
    for (const delta of [3000, -3000]) {
      await page.mouse.wheel(delta, 0);
      await page.evaluate((amount) => {
        for (let node = document.querySelector(".sws-topbar"); node; node = node.parentElement)
          node.scrollLeft = amount;
      }, delta);
      await settle(page);
      check(
        JSON.stringify(await place()) === before,
        `scroll ${delta} at ${width}px moved the top bar`,
      );
      if (width === 580)
        await page.screenshot({
          path: NodePath.join(out, `scrolled-${delta > 0 ? "right" : "left"}-580.png`),
        });
    }
  }
  await page.close();
}

/** The real divider, both ways; the bar refolds as it did in the sweep at that width. */
async function dragDivider() {
  const { page } = await open({ ...SCENES[2], window: 1500 });
  const seen = [];
  for (const x of [1100, 800, 620, 480, 380, 520, 700, 1000]) {
    const divider = await page.locator(".sws-project-divider").boundingBox();
    await page.mouse.move(divider.x + divider.width / 2, 260);
    await page.mouse.down();
    await page.mouse.move(x, 260, { steps: 6 });
    await page.mouse.up();
    await settle(page);
    const width = await page.evaluate(
      () => document.querySelector(".project-coordinator").getBoundingClientRect().width,
    );
    const state = await page.evaluate(measure);
    seen.push({ width: Math.round(width), fold: state.fold });
    results.push({ scene: "divider", width: Math.round(width), ...state });
  }
  check(
    new Set(seen.map((state) => state.fold)).size > 2,
    `divider refolds: ${JSON.stringify(seen)}`,
  );
  await page.screenshot({ path: NodePath.join(out, "divider-1000.png") });
  await page.close();
  return seen;
}

/** Tab reaches every control in the bar; each names itself on focus; More has the rest. */
async function keyboardAndNames() {
  const { page, style } = await open(SCENES[2]);
  const tips = {};
  for (const width of [1000, 580, 420, 300]) {
    await setWidth(page, style, width);
    const expected = await page.evaluate(() =>
      [...document.querySelectorAll(".sws-topbar button:not(:disabled)")]
        .filter((node) => node.checkVisibility({ visibilityProperty: true }))
        .map((node) => node.getAttribute("aria-label")),
    );
    await page.evaluate(() => {
      document.activeElement?.blur();
      const bar = document.querySelector(".sws-topbar");
      bar.tabIndex = -1;
      bar.focus();
    });
    const reached = [];
    for (let index = 0; index < expected.length; index += 1) {
      await page.keyboard.press("Tab");
      reached.push(
        await page.evaluate(() =>
          document.activeElement.closest(".sws-topbar")
            ? document.activeElement.getAttribute("aria-label")
            : null,
        ),
      );
    }
    check(
      JSON.stringify(reached) === JSON.stringify(expected),
      `Tab at ${width}px reached ${JSON.stringify(reached)}, not ${JSON.stringify(expected)}`,
    );
    await page.keyboard.press("Escape");
  }
  // Icon-only controls say what they are on hover.
  await setWidth(page, style, 420);
  for (const [selector, words] of [
    [".sws-artifacts-button", /^Artifacts \(\d+\)/],
    [".sws-overview-toggle", /overview/i],
    ["[data-thread-artifacts]", /^Artifacts in this thread \(\d+\)/],
  ]) {
    await page.mouse.move(5, 400);
    await page.waitForTimeout(250);
    await page.locator(`.sws-topbar ${selector}`).hover();
    const tip = page.locator('[data-slot="tooltip-popup"]').last();
    tips[selector] = await tip.innerText({ timeout: 3000 }).catch(() => "none");
    check(words.test(tips[selector]), `tooltip of ${selector}: ${tips[selector]}`);
  }
  await page.locator(".sws-topbar .mr-pill").focus();
  await page.keyboard.press("Enter");
  await page.getByRole("dialog", { name: "Machine resources" }).waitFor({ timeout: 3000 });
  await page.screenshot({ path: NodePath.join(out, "pill-popover-420.png") });
  await page.keyboard.press("Escape");
  await page.close();
}

async function moreMenu() {
  const { page, style } = await open(SCENES.find((scene) => scene.name === "macos"));
  await setWidth(page, style, 360);
  const more = page.locator('.sws-topbar [aria-label="More project actions"]');
  const opened = {
    "Artifacts in this thread": page.locator("[data-thread-artifacts-project]").first(),
    "Agent replies": page.locator('[role="menuitemradio"]').first(),
    "Project settings": page.getByRole("dialog").filter({ hasText: "Project settings" }),
  };
  const became = (promise) =>
    promise.then(
      () => true,
      () => false,
    );
  for (const [label, target] of Object.entries(opened))
    for (const how of ["keyboard", "mouse"]) {
      const step = `More > ${label} by ${how}`;
      const press = async (control) => {
        if (how === "mouse") return control.click();
        await control.focus();
        await page.keyboard.press("Enter");
      };
      await press(more);
      const item = page.getByRole("menuitem", { name: label, exact: true });
      await item.waitFor({ timeout: 5000 });
      if (label === "Agent replies" && how === "mouse")
        await page.screenshot({ path: NodePath.join(out, "macos-360-more.png") });
      await press(item);
      const shown = await became(target.waitFor({ timeout: 15_000 }));
      check(shown, `${step} opens it`);
      await page.waitForTimeout(300);
      check(shown && (await target.isVisible()), `${step} stays open`);
      await page.keyboard.press("Escape");
      const back = await became(
        page.waitForFunction(
          () => document.activeElement?.getAttribute("aria-label") === "More project actions",
          null,
          { timeout: 3000 },
        ),
      );
      check(back, `${step}: Escape puts focus back on More`);
    }
  // A tooltip still showing does not keep focus from coming back; a press elsewhere does.
  const files = async () => {
    await more.focus();
    await page.keyboard.press("Enter");
    await page.getByRole("menuitem", { name: "Artifacts in this thread", exact: true }).click();
    await opened["Artifacts in this thread"].waitFor({ timeout: 5000 });
    await page.waitForTimeout(200);
  };
  const focused = () => page.evaluate(() => document.activeElement?.getAttribute("aria-label"));
  await files();
  await page.locator(".sws-topbar .sws-overview-toggle").hover();
  await page.waitForTimeout(700);
  await page.keyboard.press("Escape");
  await page.waitForTimeout(500);
  check((await focused()) === "More project actions", "Escape under a tooltip returns to More");
  await files();
  await page.mouse.click(180, 300);
  await page.waitForTimeout(500);
  check((await focused()) !== "More project actions", "a press elsewhere pulls focus to More");
  // Last, as it swaps the open thread for the panel's Artifacts tab.
  await more.focus();
  await page.keyboard.press("Enter");
  await page.getByRole("menuitem", { name: "Artifacts", exact: true }).click();
  const tab = page.locator('#sws-pane-tab-artifacts[aria-selected="true"]');
  check(
    await became(tab.waitFor({ timeout: 5000 })),
    "More > Artifacts opens the project's Artifacts tab",
  );
  await page.close();
}

/** Readings ticking between one digit and "100%" never switch the bar's form. */
async function readingsHoldStill() {
  const { page, style } = await open(SCENES[0]);
  // A long name puts the switch at the least name width, where rounding would show.
  await page.evaluate(() => {
    document.querySelector(".sws-topbar h1").textContent = "A project with a long name";
  });
  for (let width = 690; width <= 740; width += 1) {
    await setWidth(page, style, width);
    const folds = [];
    for (const reading of [
      ["8%", "31%"],
      ["100%", "100%"],
      ["8%", "31%"],
    ]) {
      await page.evaluate(([cpu, ram]) => {
        document.querySelector(".mr-pill-label").firstChild.data = `${cpu} CPU · ${ram} RAM`;
        document.querySelectorAll(".mr-stat-value").forEach((node, index) => {
          node.textContent = index === 0 ? cpu : ram;
        });
      }, reading);
      await settle(page);
      folds.push(await page.evaluate(() => document.querySelector(".sws-topbar").dataset.fold));
    }
    check(new Set(folds).size === 1, `readings at ${width}px switch folds ${folds.join(" / ")}`);
  }
  await page.close();
}

let divider = null;
try {
  const run = (label, job) =>
    job().then(
      (value) => value,
      (error) => check(false, `${label}: ${error.message.split("\n")[0]}`),
    );
  // The first load compiles the fixture; after it, four pages at a time.
  // Settings loads its own code, and the server reloads every page when that first compiles.
  const { page: warm } = await open(SCENES[0]);
  for (let round = 0; round < 2; round += 1) {
    await warm.locator('.sws-topbar [aria-label="Project settings"]').click();
    await warm
      .getByRole("dialog")
      .filter({ hasText: "Project settings" })
      .waitFor({ timeout: 60_000 })
      .catch(() => undefined);
    await warm.waitForTimeout(1500);
    await warm.reload();
    await warm.locator(".sws-topbar .mr-pill").waitFor({ timeout: 120_000 });
  }
  await warm.close();
  const jobs = [
    ...SCENES.map((scene) => () => run(scene.name, () => sweep(scene))),
    () => run("scroll", scrollBothEnds),
    () => run("divider", dragDivider).then((seen) => (divider = seen)),
    ...(recordOnly
      ? []
      : [
          () => run("keyboard", keyboardAndNames),
          () => run("more", moreMenu),
          () => run("readings", readingsHoldStill),
        ]),
  ];
  const worker = async () => {
    for (let job = jobs.shift(); job; job = jobs.shift()) await job();
  };
  await Promise.all(Array.from({ length: Number(process.env.TOP_BAR_PAGES ?? 4) }, worker));
} finally {
  await browser.close();
}

for (const state of results) {
  const at = `${state.scene} ${state.width}px (fold ${state.fold})`;
  for (const key of ["overlaps", "outside", "cut", "sideways"])
    check(state[key].length === 0, `${at} ${key}: ${state[key].join("; ")}`);
  check(state.unnamed === 0, `${at}: ${state.unnamed} controls without a name`);
  check(state.strays === 0, `${at}: a value sits away from its icon`);
  check(!state.tagCut, `${at}: the machine tag is cut without an ellipsis`);
  check(!state.wrapped, `${at}: a tag wraps onto a second line`);
  check(state.name >= 28, `${at}: the project name has ${state.name}px`);
  // A busy owner's name stands in for the percents only in the wide form.
  if (!(["busy-owner", "worst-macos"].includes(state.scene) && state.fold === "0"))
    check(state.percents === 2, `${at}: CPU and RAM show "${state.values}"`);
}
const at = (scene, width) =>
  results.find((state) => state.scene === scene && state.width === width);
const wide = at("photo", 1000);
check(
  wide?.values === "8% CPU · 31% RAM" && wide.artifacts === "Artifacts 288" && !wide.nameCut,
  `the wide layout changed: ${JSON.stringify(wide)}`,
);
for (const [small, large] of [
  ["small-window", "full"],
  ["closed-small", "closed-large"],
])
  for (const state of results.filter((entry) => entry.scene === small))
    check(
      at(large, state.width)?.fold === state.fold,
      `${state.width}px folds ${state.fold} in a small window, ${at(large, state.width)?.fold} in a large one`,
    );
// The dragged divider lands between two swept widths; its fold is one of theirs, both ways.
for (const state of divider ?? []) {
  const near = [Math.floor(state.width / 10) * 10, Math.ceil(state.width / 10) * 10].map(
    (width) => at("full", width)?.fold,
  );
  check(
    state.width > 1200 || near.includes(state.fold),
    `the divider at ${state.width}px folds ${state.fold}, the sweep ${near.join(" or ")}`,
  );
}
await NodeFSP.writeFile(
  NodePath.join(out, "probe.json"),
  JSON.stringify({ failures, divider, results }, null, 2),
);
const broken = results.filter((state) => state.overlaps.length + state.outside.length > 0).length;
if (failures.length > 0) {
  for (const failure of failures.slice(0, 25)) console.error(failure);
  console.error(
    `${failures.length} failures; ${broken}/${results.length} states overlap; evidence in ${out}`,
  );
  if (!recordOnly) process.exit(1);
} else console.log(`top-bar-check passed: ${results.length} states; evidence in ${out}`);
