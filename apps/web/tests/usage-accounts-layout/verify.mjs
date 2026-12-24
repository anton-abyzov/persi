// Headless checks of Usage > Accounts on invented data (increment 2007). Run after building:
//   node node_modules/vite-plus/bin/vp build --config apps/web/tests/usage-accounts-layout/vite.config.ts
//   node apps/web/tests/usage-accounts-layout/verify.mjs /absolute/owned/report-dir
// Checks the counts, the sums, the filters and that no address reaches the markup, then the
// layout at three widths, light and dark, while loading and after a failed read. Writes
// screenshots and problems.txt, and exits non-zero on a miss.
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

const { chromium } = process.env.STUDIO_PLAYWRIGHT_MODULE
  ? await import(NodeURL.pathToFileURL(process.env.STUDIO_PLAYWRIGHT_MODULE).href)
  : NodeModule.createRequire(NodePath.resolve("apps/server/package.json"))("playwright-core");
const site = NodePath.resolve(".artifacts/usage-accounts-layout/site");
const output = NodePath.resolve(process.argv[2] ?? ".artifacts/usage-accounts-layout/evidence");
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

/** Runs in the page: layout problems, in words. */
function layoutProblems() {
  const out = [];
  const root = document.querySelector("[data-fixture-ready]");
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    const s = getComputedStyle(el);
    return (
      r.width > 1 &&
      r.height > 1 &&
      s.visibility !== "hidden" &&
      s.display !== "none" &&
      s.opacity !== "0"
    );
  };
  const textLeaves = [...root.querySelectorAll("*")].filter(
    (el) =>
      visible(el) &&
      !el.closest(".sr-only,[aria-hidden='true']") &&
      [...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim()),
  );
  const name = (el) => (el.textContent || el.tagName).trim().replace(/\s+/g, " ").slice(0, 48);
  if (document.documentElement.scrollWidth > window.innerWidth + 1)
    out.push(
      `page is ${document.documentElement.scrollWidth}px wide in a ${window.innerWidth}px window`,
    );
  for (const el of textLeaves) {
    const s = getComputedStyle(el);
    if (s.textOverflow === "ellipsis" && el.scrollWidth > el.clientWidth + 1)
      out.push(`"${name(el)}" is cut off`);
    if (
      s.overflow === "hidden" &&
      s.textOverflow !== "ellipsis" &&
      el.scrollWidth > el.clientWidth + 2 &&
      s.whiteSpace === "nowrap"
    )
      out.push(`"${name(el)}" is clipped`);
    for (const node of el.childNodes) {
      if (node.nodeType !== 3) continue;
      for (const match of node.textContent.matchAll(/\S+/g)) {
        if (/[@\-/·•]/.test(match[0])) continue;
        const range = document.createRange();
        range.setStart(node, match.index);
        range.setEnd(node, match.index + match[0].length);
        const tops = new Set([...range.getClientRects()].map((rect) => Math.round(rect.top)));
        if (tops.size > 1) out.push(`"${match[0]}" is split over two lines`);
      }
    }
  }
  // Text drawn over other text.
  const boxes = textLeaves.map((el) => {
    const range = document.createRange();
    range.selectNodeContents(el);
    return { el, rects: [...range.getClientRects()].filter((r) => r.width > 1 && r.height > 1) };
  });
  for (let i = 0; i < boxes.length; i++)
    for (let j = i + 1; j < boxes.length; j++) {
      const a = boxes[i],
        b = boxes[j];
      if (a.el.contains(b.el) || b.el.contains(a.el)) continue;
      const hit = a.rects.some((p) =>
        b.rects.some(
          (q) =>
            Math.min(p.right, q.right) - Math.max(p.left, q.left) > 2 &&
            Math.min(p.bottom, q.bottom) - Math.max(p.top, q.top) > 2,
        ),
      );
      if (hit) out.push(`"${name(a.el)}" overlaps "${name(b.el)}"`);
    }
  return [...new Set(out)];
}

const problems = [];
const check = (ok, words) => {
  if (!ok) problems.push(words);
};
async function open(query, width) {
  const context = await browser.newContext({
    viewport: { width, height: 900 },
    timezoneId: "UTC",
    locale: "en-US",
  });
  const page = await context.newPage();
  page.on("pageerror", (error) => problems.push(`${query}: ${error.message}`));
  await page.goto(`${origin}/?${query}`);
  await page.waitForSelector("[data-fixture-ready]");
  await page.evaluate(() => document.fonts.ready);
  return page;
}

async function layout(scene, theme, width) {
  const page = await open(`scene=${scene}&theme=${theme}`, width);
  const at = `${scene} ${theme} ${width}`;
  for (const problem of await page.evaluate(layoutProblems)) problems.push(`${at}: ${problem}`);
  const leaked = await page.evaluate(() =>
    window.secrets.filter((secret) => document.documentElement.outerHTML.includes(secret)),
  );
  check(leaked.length === 0, `${at}: ${leaked.length} addresses in the markup`);
  if (scene === "reading") {
    const text = await page.locator("[data-usage-accounts]").innerText();
    check(!text.includes("No use"), `${at}: a pending read shows as no use`);
  }
  await page.screenshot({
    path: NodePath.join(output, `${at.replaceAll(" ", "-")}.png`),
    fullPage: true,
  });
  await page.context().close();
}

async function behaviour() {
  const page = await open("scene=loaded", 1280);
  const text = (selector) => page.locator(selector).first().innerText();
  const rows = () => page.locator("[data-account]").count();
  const claude = await text('[data-account-tile="claudeAgent"]');
  check(/3 accounts/.test(claude), `Claude tile says "${claude}"`);
  check(/4 subscriptions/.test(claude) && /2 shared/.test(claude), `Claude tile says "${claude}"`);
  check(/1 API key/.test(claude), `the Console key is not counted apart: "${claude}"`);
  check(/1 account\b/.test(await text('[data-account-tile="codex"]')), "Codex is not one account");
  check(/Attic NAS/.test(await text("[data-accounts-unseen]")), "the unseen machine is not named");
  // Every reported token lands in exactly one row.
  const sums = await page.evaluate(() => ({
    shown: [...document.querySelectorAll("[data-account-use][data-use-tokens]")].reduce(
      (sum, el) => sum + Number(el.dataset.useTokens),
      0,
    ),
    machines: [...document.querySelectorAll("[data-account-machine] [data-use-tokens]")].reduce(
      (sum, el) => sum + Number(el.dataset.useTokens),
      0,
    ),
    reported: window.reportedTokens,
  }));
  check(sums.shown === sums.reported, `rows add up to ${sums.shown}, reports to ${sums.reported}`);
  check(sums.machines === sums.reported, `machines add up to ${sums.machines}`);

  const all = await rows();
  await page.getByRole("button", { name: "Shared", exact: true }).click();
  const shared = await rows();
  check(shared > 0 && shared < all, `Shared shows ${shared} of ${all}`);
  check(
    (await page.locator("[data-account-shared]").count()) === shared,
    "Shared lists an account that is not shared",
  );
  await page.getByLabel("Search accounts").fill("no such account");
  check((await page.locator("[data-accounts-empty]").count()) === 1, "no empty state");
  await page.getByRole("button", { name: "Clear search and view" }).click();
  check((await rows()) === all, "Clear does not bring every row back");
  await page.getByLabel("Search accounts").fill("sam.ortiz");
  check((await rows()) === 1, "the address search does not find one account");
  await page.getByLabel("Search accounts").press("Escape");
  check((await rows()) === all, "Escape does not clear the search");
  await page.locator('[data-account-tile="codex"]').click();
  check((await page.locator("[data-account-group]").count()) === 1, "a tile does not filter");
  check((await page.locator("[data-account-tile]").count()) > 1, "a filter hides the other tiles");
  await page.context().close();

  // One selected machine: its accounts, each still with every machine that shares it.
  const one = await open("scene=loaded&machine=env-imac", 1280);
  const lines = await one.locator('[data-account-group="codex"] [data-account-machine]').count();
  check(lines > 1, "a machine filter hides who else shares the account");
  await one.context().close();
}

await Promise.all([
  behaviour(),
  ...[390, 820, 1280].flatMap((width) => [
    layout("loaded", "light", width),
    layout("loaded", "dark", width),
    layout("reading", "light", width),
    layout("failed", "light", width),
  ]),
]);
await browser.close();
server.close();
await NodeFSP.writeFile(NodePath.join(output, "problems.txt"), problems.join("\n"));
console.log(problems.length === 0 ? "Usage > Accounts: no problems" : problems.join("\n"));
process.exit(problems.length === 0 ? 0 : 1);
