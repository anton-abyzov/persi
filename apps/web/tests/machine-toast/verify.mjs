// Build first (from apps/web): node ../../node_modules/vite-plus/bin/vp build --config tests/machine-toast/vite.config.ts
// Usage (from the repository root): node apps/web/tests/machine-toast/verify.mjs /absolute/evidence-dir
// Always headless. Playwright comes from STUDIO_PLAYWRIGHT_MODULE, else apps/server's
// playwright-core; STUDIO_CHROMIUM_EXECUTABLE picks a browser binary.
// Shoots a toast for M5 (teal) and for M4 (violet) as another machine's window shows
// them, a plain one for the window's own machine and a right-to-left one, light and
// dark (1436 AC-08 to AC-10). Both the 3px leading edge and the 1px border
// must reach 3:1 against the canvas. Text must retain the plain card's contrast.
import * as NodeAssert from "node:assert/strict";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
process.env.PWDEBUG = "0";
process.env.PLAYWRIGHT_HTML_OPEN = "never";
const { chromium } = process.env.STUDIO_PLAYWRIGHT_MODULE
  ? await import(NodeURL.pathToFileURL(process.env.STUDIO_PLAYWRIGHT_MODULE).href)
  : NodeModule.createRequire(NodePath.resolve("apps/server/package.json"))("playwright-core");
const output = NodePath.resolve(process.argv[2] ?? ".artifacts/machine-toast/evidence");
await NodeFSP.mkdir(output, { recursive: true });
const root = NodePath.resolve(".artifacts/machine-toast/site");
const server = NodeHttp.createServer(async (req, res) => {
  try {
    const pathname = new URL(req.url, "http://localhost").pathname;
    const file = NodePath.resolve(root, `.${pathname === "/" ? "/index.html" : pathname}`);
    NodeAssert.ok(file.startsWith(root + NodePath.sep));
    res.setHeader(
      "Content-Type",
      { ".js": "text/javascript", ".css": "text/css", ".woff2": "font/woff2" }[
        NodePath.extname(file)
      ] ?? "text/html",
    );
    res.end(await NodeFSP.readFile(file));
  } catch {
    res.writeHead(404).end();
  }
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const origin = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch({
  headless: true,
  ...(process.env.STUDIO_CHROMIUM_EXECUTABLE
    ? { executablePath: process.env.STUDIO_CHROMIUM_EXECUTABLE }
    : {}),
});

const COLORS = ["violet", "teal", "amber", "rose", "blue", "green", "orange", "slate"];
const SHOTS = [
  ["m5-teal", "machine=teal&name=M5"],
  ["m4-violet", "machine=violet&name=M4"],
  ["own-machine", ""],
  ["m5-teal-rtl", "machine=teal&name=M5&dir=rtl"],
];

/** sRGB bytes as linear-light relative luminance. */
function luminance([r, g, b]) {
  const lin = (v) => ((v /= 255) <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}
const contrast = (a, b) => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};
const rounded = (value) => Number(value.toFixed(3));

const errors = [];
const results = { shots: [], colors: [] };
const failures = [];
for (const theme of ["light", "dark"]) {
  const page = await browser.newPage({ viewport: { width: 760, height: 260 }, colorScheme: theme });
  page.on("pageerror", (error) => errors.push(`${theme}: ${error.message}`));
  const read = () =>
    page.evaluate(() => {
      const toast = document.querySelector('[data-slot="toast-viewport"] > *');
      if (!toast) return null;
      const cs = getComputedStyle(toast);
      const probe = document.createElement("span");
      probe.style.color = "var(--machine)";
      toast.append(probe);
      const machine = getComputedStyle(probe).color;
      probe.remove();
      // Whatever space Chrome computes a colour in (oklch, color-mix), painted to sRGB bytes.
      const bytes = (...layers) => {
        const context = Object.assign(document.createElement("canvas"), {
          width: 1,
          height: 1,
        }).getContext("2d");
        for (const css of layers) {
          context.fillStyle = css;
          context.fillRect(0, 0, 1, 1);
        }
        return [...context.getImageData(0, 0, 1, 1).data.slice(0, 3)];
      };
      const canvas = getComputedStyle(document.body).backgroundColor;
      const card = [canvas, cs.backgroundColor];
      const text = {};
      for (const part of ["title", "description", "action"]) {
        const element = toast.querySelector(`[data-slot="toast-${part}"]`);
        const style = getComputedStyle(element);
        const background = [...card, style.backgroundColor];
        text[part] = { fg: bytes(...background, style.color), bg: bytes(...background) };
      }
      return {
        machineRgb: bytes(machine),
        borderRgb: bytes(...card, cs.borderTopColor),
        borderWidth: cs.borderTopWidth,
        cardRgb: bytes(...card),
        text,
        canvasRgb: bytes(canvas),
        machineColor: toast.getAttribute("data-machine-color"),
        machineToast: toast.hasAttribute("data-machine-toast"),
        border: cs.borderTopColor,
        boxShadow: cs.boxShadow,
        machine,
        canvas: getComputedStyle(document.body).backgroundColor,
      };
    });
  for (const [name, query] of SHOTS) {
    await page.goto(`${origin}/?theme=${theme}&${query}`);
    await page.locator('[data-slot="toast-title"]').waitFor();
    await page.waitForTimeout(700);
    const style = await read();
    const file = NodePath.join(output, `toast-${name}-${theme}.png`);
    await page.screenshot({ path: file });
    results.shots.push({ theme, name, file, style });
    if (name === "own-machine") {
      if (style.machineToast || style.machineColor)
        failures.push(`${theme}: own-machine toast is coloured`);
    } else {
      if (!style.machineToast) failures.push(`${theme} ${name}: no machine colour on the card`);
      const inset = name.endsWith("rtl") ? "inset -3px" : "inset 3px";
      if (
        !style.boxShadow.includes(
          name.endsWith("rtl") ? "-3px 0px 0px 0px inset" : " 3px 0px 0px 0px inset",
        ) &&
        !style.boxShadow.includes(inset)
      )
        failures.push(`${theme} ${name}: leading edge missing (${style.boxShadow})`);
    }
  }
  const plain = results.shots.find(
    (shot) => shot.theme === theme && shot.name === "own-machine",
  ).style;
  for (const color of COLORS) {
    await page.goto(`${origin}/?theme=${theme}&machine=${color}&name=M5`);
    await page.locator('[data-slot="toast-title"]').waitFor();
    await page.waitForTimeout(400);
    const style = await read();
    const edge = contrast(style.machineRgb, style.canvasRgb);
    const border = contrast(style.borderRgb, style.canvasRgb);
    const text = {};
    for (const [part, { fg, bg }] of Object.entries(style.text)) {
      const ratio = contrast(fg, bg);
      const reference = plain.text[part];
      if (ratio < contrast(reference.fg, reference.bg))
        failures.push(`${theme} ${color}: ${part} lost contrast relative to the plain card`);
      text[part] = rounded(ratio);
    }
    results.colors.push({
      theme,
      color,
      edge: rounded(edge),
      border: rounded(border),
      borderOnCard: rounded(contrast(style.borderRgb, style.cardRgb)),
      text,
      machine: style.machine,
      borderColor: style.border,
      canvas: style.canvas,
    });
    if (edge < 3) failures.push(`${theme} ${color}: leading edge ${edge}:1 against the canvas`);
    if (style.borderWidth !== "1px" || border < 3)
      failures.push(
        `${theme} ${color}: ${style.borderWidth} border ${border}:1 against the canvas`,
      );
  }
  await page.close();
}
await browser.close();
server.close();
results.errors = errors;
results.failures = failures;
await NodeFSP.writeFile(
  NodePath.join(output, "machine-toast-results.json"),
  JSON.stringify(results, null, 2) + "\n",
);
for (const row of results.colors)
  console.log(
    `${row.theme.padEnd(5)} ${row.color.padEnd(7)} edge ${row.edge}:1  border ${row.border}:1`,
  );
console.log(`results: ${NodePath.join(output, "machine-toast-results.json")}`);
if (errors.length) console.error(errors.join("\n"));
if (errors.length || failures.length) {
  console.error(failures.join("\n"));
  process.exit(1);
}
