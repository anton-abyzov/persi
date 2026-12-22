/* `?subagents&routed&thread=warn`: no two controls in an open thread's header overlap, and
   none leaves the row, at panel widths from 280px to 1200px in three platform modes:
   Linux (no inset), macOS (traffic-light inset on the left) and Windows (window buttons'
   inset on the right, as `.wco` sets it, with a wider face standing in for Segoe UI).
   It uses the December 22, 2026 Windows photo's counts: 24 subagents and 57 skills.
   Always headless; screenshots and probe.json go to UI_EVIDENCE_DIR. */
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
    css: ":root .wco, .wco{--workspace-native-controls-inset:150px !important} *{font-family:Verdana, sans-serif !important}",
  },
};
const widths = (process.env.WIDTHS ?? "280,300,340,380,420,460,500,560,640,700,800,960,1200")
  .split(",")
  .map(Number);
const executablePath =
  process.env.PLAYWRIGHT_EXECUTABLE_PATH ?? process.env.PLAYWRIGHT_EXECUTABLE ?? undefined;
const browser = await chromium.launch({
  headless: true,
  ...(executablePath ? { executablePath } : {}),
});
const results = [];
try {
  for (const [name, p] of Object.entries(platforms)) {
    for (const scheme of ["light", "dark"]) {
      const page = await browser.newPage({
        viewport: { width: 1440, height: 700 },
        deviceScaleFactor: 2,
        colorScheme: scheme,
      });
      await page.goto(`http://127.0.0.1:${port}/?subagents&routed&thread=warn`);
      await page.locator(".sws-subagents-chip").waitFor({ timeout: 120000 });
      await page.evaluate(
        ({ cls, dark }) => {
          for (const c of cls) document.documentElement.classList.add(c);
          document.documentElement.classList.toggle("dark", dark);
          // The photo's counts on the real controls: 24 subagents, 57 skills.
          const chip = document.querySelector(".sws-subagents-chip");
          for (const n of chip.childNodes)
            if (n.nodeType === 3 && /\d/.test(n.textContent)) n.textContent = "24";
          document.querySelector(".sws-thread-head-text h2").textContent =
            "Fix Azure quote injection and finish the deploy checks";
          const skills = document.querySelector("[data-skills-used]");
          if (skills && !skills.querySelector(".tabular-nums")) {
            const s = document.createElement("span");
            s.className = "tabular-nums";
            s.textContent = "57";
            skills.append(s);
          }
        },
        { cls: p.cls, dark: scheme === "dark" },
      );
      if (p.css) await page.addStyleTag({ content: p.css });
      for (const width of widths) {
        await page.addStyleTag({
          content: `.sws-thread-head{width:${width}px !important;flex:none !important}`,
        });
        await page.waitForTimeout(120);
        const m = await page.evaluate(() => {
          const head = document.querySelector(".sws-thread-head");
          const hr = head.getBoundingClientRect();
          const sel =
            ".sws-thread-crumb, .sws-thread-head-text h2, .sws-thread-head-chips > *, .sws-thread-head-text > .sws-chip, .sws-subagents-chip, .sws-thread-head > button, .sws-thread-head > * > button, .sws-thread-head > [data-slot] , .sws-thread-head > span > button, .sws-thread-head button";
          // Painted rect: the element's box cut by every clipping ancestor.
          const vis = (e) => {
            const r = e.getBoundingClientRect();
            let l = r.left,
              rt = r.right;
            for (let a = e.parentElement; a && a !== head; a = a.parentElement) {
              const as = getComputedStyle(a);
              if (as.overflowX !== "visible") {
                const ar = a.getBoundingClientRect();
                l = Math.max(l, ar.left);
                rt = Math.min(rt, ar.right);
              }
            }
            return { left: l, right: rt, top: r.top, bottom: r.bottom };
          };
          const els = [...new Set(head.querySelectorAll(sel))].filter((e) => {
            const s = getComputedStyle(e);
            const r = vis(e);
            if (s.visibility === "hidden" || s.display === "none" || r.right - r.left < 1)
              return false;
            return true;
          });
          // Only leaf-level controls: drop elements containing another listed element.
          const leaves = els.filter((e) => !els.some((o) => o !== e && e.contains(o)));
          const label = (e) =>
            (e.getAttribute("aria-label") || e.className || e.tagName).toString().slice(0, 50);
          const over = [];
          for (let i = 0; i < leaves.length; i++)
            for (let j = i + 1; j < leaves.length; j++) {
              const a = vis(leaves[i]),
                b = vis(leaves[j]);
              const x = Math.min(a.right, b.right) - Math.max(a.left, b.left);
              const y = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
              if (x > 0.5 && y > 0.5)
                over.push(`${label(leaves[i])} x ${label(leaves[j])} (${x.toFixed(1)}px)`);
            }
          const hs = getComputedStyle(head);
          const cl = hr.left + parseFloat(hs.paddingLeft),
            cr = hr.right - parseFloat(hs.paddingRight);
          const outside = leaves
            .filter((e) => {
              const r = vis(e);
              return r.right > cr + 0.5 || r.left < cl - 0.5;
            })
            .map(label);
          return {
            over,
            outside,
            h2: Math.round(head.querySelector("h2")?.getBoundingClientRect().width ?? -1),
          };
        });
        results.push({ platform: name, scheme, width, ...m });
        await page
          .locator(".sws-thread-head")
          .screenshot({ path: NodePath.join(out, `${name}-${scheme}-${width}.png`) });
      }
      await page.close();
    }
  }
} finally {
  await browser.close();
}
await NodeFSP.writeFile(NodePath.join(out, "probe.json"), JSON.stringify(results, null, 2));
const bad = results.filter((r) => r.over.length || r.outside.length);
for (const r of bad)
  console.log(
    r.platform,
    r.scheme,
    r.width,
    "h2",
    r.h2,
    JSON.stringify(r.over),
    r.outside.length ? "OUT:" + r.outside : "",
  );
if (bad.length) {
  console.error(`${bad.length}/${results.length} header states overlap; evidence in ${out}`);
  process.exit(1);
}
console.log(`header-overlap-check passed: ${results.length} states; evidence in ${out}`);
