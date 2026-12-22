/* `?subagents&routed&thread=warn`: no two controls in an open thread's header overlap, and
   none leaves the row's content box, at panel widths from 280px to 1200px in 20px steps
   and three platform modes: Linux (no inset), macOS (traffic-light inset on the left) and
   Windows (window buttons' inset on the right, as `.wco` sets it, with a wider face
   standing in for Segoe UI), in light and dark.
   Two contents: "photo" has the December 22, 2026 Windows photo's counts (24 subagents,
   57 skills); "worst" adds 3-digit counts, the Resolved chip, a handoff badge with its
   button and three panel toggles. The badge, chip and toggles copy the real markup into
   the header, since this fixture has no handoff or chat panel.
   Then it opens the Thread actions menu at a folded width and checks that each folded
   control is listed and that choosing Skills opens its popover under the menu.
   Always headless; screenshots and probe.json go to UI_EVIDENCE_DIR. */
import * as NodeAssert from "node:assert/strict";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
const { chromium } = await import(
  process.env.PLAYWRIGHT_MODULE
    ? NodeURL.pathToFileURL(process.env.PLAYWRIGHT_MODULE).href
    : "playwright"
);
const out = process.env.UI_EVIDENCE_DIR ?? "/tmp/studio-header-overlap";
await NodeFSP.mkdir(out, { recursive: true });
const port = Number(process.env.PROJECT_UI_PORT ?? 5788);
const platforms = {
  linux: { cls: [], css: "" },
  macos: { cls: [], css: ".sws-pane-head{padding-left:78px !important}" },
  windows: {
    cls: ["wco"],
    css: ".wco{--workspace-native-controls-inset:150px !important} *{font-family:Verdana, sans-serif !important}",
  },
};
const widths = process.env.WIDTHS
  ? process.env.WIDTHS.split(",").map(Number)
  : Array.from({ length: 47 }, (_, index) => 280 + index * 20);
const shotWidths = new Set([280, 380, 420, 480, 560, 640, 760, 960]);
const executablePath =
  process.env.PLAYWRIGHT_EXECUTABLE_PATH ?? process.env.PLAYWRIGHT_EXECUTABLE ?? undefined;
const browser = await chromium.launch({
  headless: true,
  ...(executablePath ? { executablePath } : {}),
});

async function openHeader(page, platform, scheme, content) {
  await page.goto(`http://127.0.0.1:${port}/?subagents&routed&thread=warn`);
  await page.locator(".sws-subagents-chip").waitFor({ timeout: 120_000 });
  await page.evaluate(
    ({ cls, dark, worst }) => {
      for (const name of cls) document.documentElement.classList.add(name);
      document.documentElement.classList.toggle("dark", dark);
      const head = document.querySelector(".sws-thread-head");
      const chip = head.querySelector(".sws-subagents-chip");
      for (const node of chip.childNodes)
        if (node.nodeType === 3 && /\d/.test(node.textContent))
          node.textContent = worst ? "124" : "24";
      head.querySelector(".sws-thread-head-text h2").textContent =
        "Fix Azure quote injection and finish the deploy checks";
      const skills = head.querySelector("[data-skills-used]");
      const count = document.createElement("span");
      count.className = "tabular-nums";
      count.textContent = worst ? "157" : "57";
      skills.append(count);
      if (!worst) return;
      const resolved = document.createElement("span");
      resolved.className = "sws-chip sws-thread-head-resolved";
      resolved.setAttribute("role", "status");
      resolved.textContent = "Resolved";
      head.querySelector(".sws-thread-head-text").after(resolved);
      // HandoffThreadHeaderBadge: a chip and its one-click action.
      const handoff = head.querySelector('.sws-thread-head-fold[data-fold-tier="3"]');
      handoff.innerHTML =
        '<span class="sws-chip">Handed off to Laptop</span><button type="button" class="sws-chip">Continue here</button>';
      for (const label of [
        "Toggle thread details",
        "Toggle terminal drawer",
        "Toggle right panel",
      ]) {
        const button = document.createElement("button");
        button.className = "sws-icon-button";
        button.setAttribute("aria-label", label);
        button.textContent = "▢";
        head.querySelector(".sws-thread-head-tools").append(button);
      }
    },
    { cls: platform.cls, dark: scheme === "dark", worst: content === "worst" },
  );
  if (platform.css) await page.addStyleTag({ content: platform.css });
  return page.addStyleTag({ content: "/* width */" });
}

async function setWidth(page, style, width) {
  await style.evaluate(
    (node, value) =>
      (node.textContent = `.sws-thread-head{width:${value}px !important;flex:none !important}`),
    width,
  );
  // The fold settles in a microtask after the resize; two frames cover it.
  await page.evaluate(
    () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))),
  );
}

function measure() {
  const head = document.querySelector(".sws-thread-head");
  const box = head.getBoundingClientRect();
  const style = getComputedStyle(head);
  const left = box.left + Number.parseFloat(style.paddingLeft);
  const right = box.right - Number.parseFloat(style.paddingRight);
  // Painted rect: the element's box cut by every clipping ancestor.
  const painted = (element) => {
    const rect = element.getBoundingClientRect();
    let start = rect.left;
    let end = rect.right;
    for (let node = element.parentElement; node && node !== head; node = node.parentElement) {
      if (getComputedStyle(node).overflowX !== "visible") {
        const clip = node.getBoundingClientRect();
        start = Math.max(start, clip.left);
        end = Math.min(end, clip.right);
      }
    }
    return { left: start, right: end, top: rect.top, bottom: rect.bottom };
  };
  const shown = [
    ...head.querySelectorAll(
      ".sws-thread-crumb, .sws-thread-head-text h2, .sws-thread-head-chips > *, .sws-chip, button",
    ),
  ].filter((element) => {
    const rect = painted(element);
    return element.checkVisibility({ visibilityProperty: true }) && rect.right - rect.left >= 1;
  });
  const controls = shown.filter(
    (element) => !shown.some((other) => other !== element && element.contains(other)),
  );
  const name = (element) =>
    (element.getAttribute("aria-label") || element.textContent || element.className)
      .toString()
      .trim()
      .slice(0, 40);
  const overlaps = [];
  for (let i = 0; i < controls.length; i += 1)
    for (let j = i + 1; j < controls.length; j += 1) {
      const a = painted(controls[i]);
      const b = painted(controls[j]);
      const x = Math.min(a.right, b.right) - Math.max(a.left, b.left);
      const y = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
      if (x > 0.5 && y > 0.5) overlaps.push(`${name(controls[i])} x ${name(controls[j])}`);
    }
  const outside = controls
    .filter((element) => {
      const rect = painted(element);
      return rect.right > right + 0.5 || rect.left < left - 0.5;
    })
    .map(name);
  return {
    fold: head.dataset.fold ?? null,
    title: Math.round(head.querySelector("h2").getBoundingClientRect().width),
    overlaps,
    outside,
  };
}

const results = [];
try {
  for (const [platformName, platform] of Object.entries(platforms)) {
    for (const [content, schemes] of [
      ["photo", ["light", "dark"]],
      ["worst", ["light"]],
    ]) {
      for (const scheme of schemes) {
        const page = await browser.newPage({
          viewport: { width: 1440, height: 700 },
          deviceScaleFactor: 2,
          colorScheme: scheme,
        });
        const errors = [];
        page.on("pageerror", (error) => errors.push(error.message));
        const style = await openHeader(page, platform, scheme, content);
        for (const width of widths) {
          await setWidth(page, style, width);
          const result = await page.evaluate(measure);
          results.push({ platform: platformName, content, scheme, width, ...result });
          if (shotWidths.has(width))
            await page.locator(".sws-thread-head").screenshot({
              path: NodePath.join(out, `${platformName}-${content}-${scheme}-${width}.png`),
            });
        }
        NodeAssert.deepEqual(errors, [], `${platformName} ${content} ${scheme}: page errors`);
        await page.close();
      }
    }
  }

  // The menu at a folded width: every folded control is listed, and Skills opens under it.
  const page = await browser.newPage({
    viewport: { width: 1440, height: 700 },
    deviceScaleFactor: 2,
  });
  const style = await openHeader(page, platforms.windows, "light", "worst");
  await setWidth(page, style, 300);
  NodeAssert.equal(await page.locator(".sws-thread-head").getAttribute("data-fold"), "4");
  await page.getByRole("button", { name: "Thread actions" }).click();
  for (const label of [
    "Models, reviews and skills",
    "Agent replies",
    "Continue here",
    "3 subagents",
    "Resolve thread",
  ])
    await page.getByText(label, { exact: true }).last().waitFor();
  NodeAssert.equal(
    await page.getByText("Resolve thread", { exact: true }).count(),
    1,
    "Resolve is listed once",
  );
  await page.screenshot({ path: NodePath.join(out, "windows-worst-300-menu.png") });
  await page.getByText("Models, reviews and skills", { exact: true }).last().click();
  await page.waitForTimeout(400);
  const anchored = await page.evaluate(() => {
    const menu = document.querySelector('[aria-label="Thread actions"]').getBoundingClientRect();
    const popup = [...document.querySelectorAll('[data-slot="popover-popup"]')].find(
      (element) => element.getBoundingClientRect().width > 0,
    );
    if (!popup) return null;
    const rect = popup.getBoundingClientRect();
    return {
      below: rect.top >= menu.bottom - 2,
      nearMenu: Math.abs(rect.right - menu.right) < 120,
    };
  });
  await page.screenshot({ path: NodePath.join(out, "windows-worst-300-skills.png") });
  NodeAssert.deepEqual(anchored, { below: true, nearMenu: true }, "Skills opens under the menu");
  await page.close();
} finally {
  await browser.close();
}
await NodeFSP.writeFile(NodePath.join(out, "probe.json"), JSON.stringify(results, null, 2));
const bad = results.filter((result) => result.overlaps.length > 0 || result.outside.length > 0);
for (const result of bad.slice(0, 20))
  console.error(
    result.platform,
    result.content,
    result.scheme,
    result.width,
    `fold ${result.fold}`,
    JSON.stringify(result.overlaps),
    result.outside.length > 0 ? `outside: ${result.outside.join(", ")}` : "",
  );
if (bad.length > 0) {
  console.error(`${bad.length}/${results.length} header states overlap; evidence in ${out}`);
  process.exit(1);
}
console.log(
  `header-overlap-check passed: ${results.length} states and the folded menu; evidence in ${out}`,
);
