// Headless layout and identity checks of Settings > Models > Usage (increment 1932). Run after building:
//   node node_modules/vite-plus/bin/vp build --config apps/web/tests/usage-identity-layout/vite.config.ts
//   node apps/web/tests/usage-identity-layout/verify.mjs /absolute/owned/report-dir
// Set STUDIO_TEST_CHROMIUM (or STUDIO_CHROME) to a headless Chromium. Checks, at four widths,
// three text sizes and both themes: every account card keeps its content inside its border,
// nothing in a card header overlaps, the plan and the masked address are shown whole, and
// the DeepSeek row on the Claude Code driver draws DeepSeek's mark. The narrow scene checks
// that the Subscriptions row and the composer's compact limits keep each window's own name
// whole. Exits non-zero on a miss.
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

const { chromium } = process.env.STUDIO_PLAYWRIGHT_MODULE
  ? await import(NodeURL.pathToFileURL(process.env.STUDIO_PLAYWRIGHT_MODULE).href)
  : NodeModule.createRequire(NodePath.resolve("apps/server/package.json"))("playwright-core");
const site = NodePath.resolve(".artifacts/usage-identity-layout/site");
const output = NodePath.resolve(process.argv[2] ?? ".artifacts/usage-identity-layout/evidence");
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

/** Runs in the page: what each card does wrong, in words. */
function cardProblems() {
  const out = [];
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    const s = getComputedStyle(el);
    return r.width > 1 && r.height > 1 && s.visibility !== "hidden" && s.display !== "none";
  };
  const leaves = (root) =>
    [...root.querySelectorAll("*")].filter(
      (el) =>
        visible(el) &&
        !el.closest(".sr-only") &&
        (el.tagName === "svg" ||
          [...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim())),
    );
  const name = (el) => (el.textContent || el.tagName).trim().slice(0, 40);
  for (const card of document.querySelectorAll(
    "[data-limit-account],[data-limit-recent],[data-limit-unreported]",
  )) {
    const box = card.getBoundingClientRect();
    const label = card.getAttribute("aria-label");
    for (const el of leaves(card)) {
      if (el.closest("svg") && el.tagName !== "svg") continue;
      const r = el.getBoundingClientRect();
      if (
        r.left < box.left - 1 ||
        r.right > box.right + 1 ||
        r.top < box.top - 1 ||
        r.bottom > box.bottom + 1
      )
        out.push(`${label}: "${name(el)}" leaves its card`);
      const s = getComputedStyle(el);
      // A word broken across lines: more lines than words means the column is too narrow.
      if (el.tagName !== "svg") {
        const texts = [...el.childNodes].filter((n) => n.nodeType === 3 && n.textContent.trim());
        const tops = new Set();
        for (const node of texts) {
          const range = document.createRange();
          range.selectNodeContents(node);
          for (const rect of range.getClientRects()) tops.add(Math.round(rect.top));
        }
        const lines = tops.size;
        // A single word split over two lines ("Nickna" / "me") reads as two words.
        for (const node of texts) {
          for (const match of node.textContent.matchAll(/\S+/g)) {
            if (match[0].includes("@") || match[0].includes("-")) continue;
            const range = document.createRange();
            range.setStart(node, match.index);
            range.setEnd(node, match.index + match[0].length);
            const wordTops = new Set(
              [...range.getClientRects()].map((rect) => Math.round(rect.top)),
            );
            if (wordTops.size > 1) out.push(`${label}: "${match[0]}" is split over two lines`);
          }
        }
        const words = texts
          .map((n) => n.textContent)
          .join(" ")
          .trim()
          .split(/\s+/)
          .filter(Boolean).length;
        // An address is one long word; wrapping it is how it stays whole on a narrow card.
        const address = texts.some((n) => n.textContent.includes("@"));
        if (!address && lines > Math.max(1, words))
          out.push(`${label}: "${name(el)}" breaks words over ${lines} lines`);
      }
      if (s.textOverflow === "ellipsis" && el.scrollWidth > el.clientWidth + 1)
        out.push(`${label}: "${name(el)}" is cut off`);
    }
    const header = card.querySelector("header");
    const parts = header
      ? leaves(header).filter((el) => el.tagName !== "svg" || !el.closest("svg svg"))
      : [];
    for (let i = 0; i < parts.length; i++)
      for (let j = i + 1; j < parts.length; j++) {
        if (parts[i].contains(parts[j]) || parts[j].contains(parts[i])) continue;
        const a = parts[i].getBoundingClientRect();
        const b = parts[j].getBoundingClientRect();
        const x = Math.min(a.right, b.right) - Math.max(a.left, b.left);
        const y = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
        if (x > 1 && y > 1) out.push(`${label}: "${name(parts[i])}" overlaps "${name(parts[j])}"`);
      }
  }
  const cards = [
    ...document.querySelectorAll(
      "[data-limit-account],[data-limit-recent],[data-limit-unreported]",
    ),
  ].map((c) => c.getBoundingClientRect());
  for (let i = 0; i < cards.length; i++)
    for (let j = i + 1; j < cards.length; j++) {
      const a = cards[i],
        b = cards[j];
      if (
        Math.min(a.right, b.right) - Math.max(a.left, b.left) > 1 &&
        Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 1
      )
        out.push(`cards ${i} and ${j} overlap`);
    }
  return out;
}

const problems = [];
const WIDTHS = [360, 640, 900, 1280];
const SIZES = [100, 150, 200];
for (const theme of ["light", "dark"]) {
  for (const width of WIDTHS) {
    for (const size of SIZES) {
      const page = await browser.newPage({
        viewport: { width, height: 900 },
        deviceScaleFactor: 2,
        reducedMotion: "reduce",
      });
      const errors = [];
      page.on("pageerror", (error) => errors.push(String(error)));
      await page.goto(`${origin}/?scene=accounts&theme=${theme}`);
      await page.locator("[data-limit-account]").first().waitFor({ timeout: 15_000 });
      await page.evaluate((pct) => (document.documentElement.style.fontSize = `${pct}%`), size);
      await page.waitForTimeout(300);
      const tag = `accounts ${theme} ${width}px ${size}%`;
      for (const p of await page.evaluate(cardProblems)) problems.push(`${tag}: ${p}`);
      const text = await page.evaluate(() => document.body.innerText);
      for (const expected of [
        "ChatGPT Pro 500 Subscription",
        "Claude Ultra Team Annual Enterprise",
        "Studio Mac",
        "Travel Laptop With A Long Name",
        "No machine reports it now",
        "Build Server In The Back Room With A Long Nickname",
        // Five machines on one account are one card and one account in the count.
        "3 accounts pooled, 1 sign-in with no account named · 7 machines",
        "Lab Mini",
        "does not say which account this is",
      ])
        if (!text.includes(expected)) problems.push(`${tag}: missing "${expected}"`);
      // A card never shows two rings with one name under one heading.
      const repeats = await page.evaluate(() =>
        [...document.querySelectorAll("[data-limit-account],[data-limit-recent]")].flatMap(
          (card, index) =>
            [...card.querySelectorAll("[data-limit-ring-group]")].flatMap((group) => {
              const names = [...group.querySelectorAll("[data-limit-ring]")].map(
                (ring) => ring.getAttribute("aria-label").split(":")[0],
              );
              return new Set(names).size === names.length
                ? []
                : [`card ${index} repeats a ring name: ${names.join(" | ")}`];
            }),
        ),
      );
      for (const p of repeats) problems.push(`${tag}: ${p}`);
      // An account nothing reports now keeps its groups, as its live card had them.
      const remembered = await page.evaluate(
        () =>
          [...document.querySelectorAll("[data-limit-recent]")].filter(
            (card) => card.querySelectorAll("[data-limit-ring-group]").length === 2,
          ).length,
      );
      if (remembered !== 1)
        problems.push(`${tag}: ${remembered} remembered cards show two ring groups, expected 1`);
      const pooled = await page.evaluate(
        () =>
          [...document.querySelectorAll("[data-limit-account]")].filter((card) =>
            card.textContent.includes("Lab Mini"),
          ).length,
      );
      if (pooled !== 1) problems.push(`${tag}: the five-machine account shows ${pooled} cards`);
      if (errors.length) problems.push(`${tag}: ${errors.join("; ")}`);
      await page.screenshot({
        path: NodePath.join(output, `accounts-${theme}-${width}-${size}.png`),
        fullPage: true,
      });
      await page.close();
    }
    // The Subscriptions row and the composer's compact limits: a narrow label
    // shortens the group and keeps the window's own name whole and inside its cell.
    for (const size of [100, 200]) {
      const narrow = await browser.newPage({
        viewport: { width, height: 900 },
        deviceScaleFactor: 2,
        reducedMotion: "reduce",
      });
      const narrowErrors = [];
      narrow.on("pageerror", (error) => narrowErrors.push(String(error)));
      await narrow.goto(`${origin}/?scene=narrow&theme=${theme}`);
      await narrow.locator("[data-window-label]").first().waitFor({ timeout: 15_000 });
      await narrow.evaluate((pct) => (document.documentElement.style.fontSize = `${pct}%`), size);
      await narrow.waitForTimeout(300);
      const tag = `narrow ${theme} ${width}px ${size}%`;
      const cases = await narrow.evaluate(() =>
        [...document.querySelectorAll("[data-narrow-case]")].map((box) => ({
          name: box.getAttribute("data-narrow-case"),
          // Text drawn past the panel's own edge.
          spills: [...box.querySelectorAll("span, div")]
            .filter((el) => !el.closest(".sr-only") && el.children.length === 0 && el.textContent)
            .filter((el) => {
              const r = el.getBoundingClientRect();
              const b = box.getBoundingClientRect();
              return r.width > 1 && (r.left < b.left - 1 || r.right > b.right + 1);
            })
            .map((el) => el.textContent.trim().slice(0, 30)),
          labels: [...box.querySelectorAll("[data-window-label]")].map((label) => {
            const group = label.children[0];
            const name = label.children[label.children.length - 1];
            const outer = label.getBoundingClientRect();
            const inner = name.getBoundingClientRect();
            const cell = label.parentElement.getBoundingClientRect();
            return {
              title: label.getAttribute("data-window-label"),
              name: name.textContent.trim(),
              spoken: label.textContent,
              // What a person can read of the group before the ellipsis starts.
              groupShown: group.clientWidth,
              nameCut: name.scrollWidth > name.clientWidth + 1,
              nameOutside: inner.left < outer.left - 1 || inner.right > outer.right + 1,
              labelOutside: outer.left < cell.left - 1 || outer.right > cell.right + 1,
              nameWidth: inner.width,
            };
          }),
        })),
      );
      if (cases.length !== 4) problems.push(`${tag}: ${cases.length} narrow cases, expected 4`);
      for (const box of cases) {
        for (const text of box.spills)
          problems.push(`${tag}: ${box.name} "${text}" leaves the panel`);
        if (box.labels.length !== 4)
          problems.push(`${tag}: ${box.name} shows ${box.labels.length} labels, expected 4`);
        for (const label of box.labels) {
          const what = `${tag}: ${box.name} "${label.title}"`;
          if (!["5-hour", "weekly"].includes(label.name))
            problems.push(`${what} shows the name "${label.name}"`);
          if (label.nameCut || label.nameWidth < 8) problems.push(`${what} cuts its name off`);
          if (label.nameOutside) problems.push(`${what} draws its name outside the label`);
          if (label.labelOutside) problems.push(`${what} leaves its cell`);
          if (!label.spoken.includes(": ")) problems.push(`${what} reads without a separator`);
        }
        for (const scope of ["Claude and GPT models", "Gemini Models"]) {
          const names = box.labels.filter((l) => l.title.startsWith(scope)).map((l) => l.name);
          if (names.length !== 2 || new Set(names).size !== 2)
            problems.push(`${tag}: ${box.name} "${scope}" shows ${names.join(" | ") || "nothing"}`);
        }
      }
      if (narrowErrors.length) problems.push(`${tag}: ${narrowErrors.join("; ")}`);
      await narrow.screenshot({
        path: NodePath.join(output, `narrow-${theme}-${width}-${size}.png`),
        fullPage: true,
      });
      await narrow.close();
    }
    const page = await browser.newPage({
      viewport: { width, height: 700 },
      deviceScaleFactor: 2,
      reducedMotion: "reduce",
    });
    await page.goto(`${origin}/?scene=machine&theme=${theme}`);
    await page.getByText("DeepSeek", { exact: true }).first().waitFor({ timeout: 15_000 });
    const brands = await page.evaluate(() =>
      [...document.querySelectorAll("[data-provider-brand]")].map((el) => {
        const row = el.closest("[data-host-provider],li,tr,div");
        return {
          brand: el.getAttribute("data-provider-brand"),
          row: (row?.textContent ?? "").slice(0, 30),
        };
      }),
    );
    const deepseek = brands.find((b) => b.row.startsWith("DeepSeek"));
    if (deepseek?.brand !== "deepseek")
      problems.push(
        `machine ${theme} ${width}px: DeepSeek row draws "${deepseek?.brand ?? "no mark"}"`,
      );
    const labels = await page.evaluate(() =>
      [...document.querySelectorAll(".sws-hl-window-label")].map((el) => {
        const r = el.getBoundingClientRect();
        const cell = el.parentElement.getBoundingClientRect();
        return {
          text: el.textContent.trim(),
          cut: el.scrollWidth > el.clientWidth + 1 || el.scrollHeight > el.clientHeight + 1,
          outside: r.right > cell.right + 1 || r.left < cell.left - 1,
        };
      }),
    );
    for (const l of labels) {
      if (l.cut) problems.push(`machine ${theme} ${width}px: window "${l.text}" is cut off`);
      if (l.outside)
        problems.push(`machine ${theme} ${width}px: window "${l.text}" leaves its row`);
    }
    // Antigravity's two groups each have two windows; all four must read differently.
    const texts = labels.map((l) => l.text);
    for (const scope of ["Claude and GPT models", "Gemini Models"])
      if (texts.filter((t) => t.startsWith(scope)).length !== 2)
        problems.push(`machine ${theme} ${width}px: "${scope}" does not show two windows`);
    if (new Set(texts).size !== texts.length)
      problems.push(`machine ${theme} ${width}px: window names repeat: ${texts.join(" | ")}`);
    await page.screenshot({
      path: NodePath.join(output, `machine-${theme}-${width}.png`),
      fullPage: true,
    });
    await page.close();
  }
}
await browser.close();
server.close();
await NodeFSP.writeFile(NodePath.join(output, "problems.txt"), problems.join("\n") + "\n");
if (problems.length) {
  console.error(`${problems.length} problems; first 40:\n` + problems.slice(0, 40).join("\n"));
  process.exit(1);
}
console.log(`ok: screenshots in ${output}`);
