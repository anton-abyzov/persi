// Headless check of New Year mode in the real app: suggestion, approval, the
// snowflakes setting, the scene at three sizes in light and dark, its cost, and the end of the season.
// Run after building web then server: node scripts/studio-mods/verify-new-year.mjs [report-dir]
import * as NodeAssert from "node:assert/strict";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { reportDir, startPrivateApp } from "./harness.mjs";

const out = reportDir(process.argv[2], "persi-new-year");
const SNOW = "[data-winter-snow]";
const HAT = "a [data-sidebar-brand-lockup] [data-winter-hat]";
const TRIM = "[data-winter-trim]";
const receipt = { headless: true, checks: [] };
const check = (name, ok, detail) => {
  receipt.checks.push({ name, ok, ...(detail === undefined ? {} : { detail }) });
  console.log(ok ? "ok  " : "FAIL", name, detail === undefined ? "" : JSON.stringify(detail));
  NodeAssert.ok(ok, name);
};

// Moves the page's calendar without stopping it, so the check also runs out of season.
const shiftClock = () => {
  if (window !== window.top) return;
  const RealDate = Date;
  const start = localStorage.getItem("verify:now") ?? "2026-12-24T12:00:00";
  const offset = new RealDate(start).getTime() - RealDate.now();
  window.Date = class extends RealDate {
    constructor(...args) {
      if (args.length === 0) super(RealDate.now() + offset);
      else super(...args);
    }
    static now() {
      return RealDate.now() + offset;
    }
  };
};

let projectDir;
const app = await startPrivateApp({
  initScript: shiftClock,
  prepare: ({ home }) => {
    projectDir = NodePath.join(home, "winter-cabin");
    NodeFS.mkdirSync(projectDir);
  },
});
const { origin, page, errors } = app;
page.setDefaultTimeout(20_000);
const shot = (name) => page.screenshot({ path: NodePath.join(out, `${name}.png`) });
const count = (selector) => page.locator(selector).count();
const box = (selector) => page.locator(selector).first().boundingBox();
const setTheme = async (theme) => {
  // The harness writes the light theme before each load, so the change is made on the open page.
  await page.evaluate((value) => {
    localStorage.setItem("studio:theme", value);
    window.dispatchEvent(new StorageEvent("storage", { key: "studio:theme", newValue: value }));
  }, theme);
  await page.emulateMedia({ colorScheme: theme });
  await page.waitForFunction(
    (dark) => document.documentElement.classList.contains("dark") === dark,
    theme === "dark",
  );
};

/** One request over the app's own socket, as the paired window. */
const rpc = async (tag, payload) => {
  const response = await page
    .context()
    .request.post(origin + "/api/auth/websocket-ticket", { headers: { Origin: origin } });
  NodeAssert.equal(response.status(), 200);
  const url = new URL(origin.replace("http", "ws") + "/ws");
  url.searchParams.set("wsTicket", (await response.json()).ticket);
  url.searchParams.set("orchestrationProtocol", "2");
  return new Promise((done, reject) => {
    const socket = new WebSocket(url);
    const timer = setTimeout(() => reject(new Error(`${tag}: timed out`)), 20_000);
    socket.addEventListener("error", () => reject(new Error(`${tag}: transport failed`)));
    socket.addEventListener("open", () =>
      socket.send(JSON.stringify({ _tag: "Request", id: "1", tag, payload, headers: [] })),
    );
    socket.addEventListener("message", (event) => {
      for (const item of [JSON.parse(event.data)].flat()) {
        if (item._tag !== "Exit" || String(item.requestId) !== "1") continue;
        clearTimeout(timer);
        socket.close();
        done(item.exit);
      }
    });
  });
};

const twinkling = () =>
  page.evaluate(
    () =>
      [...document.querySelectorAll("[data-winter-lights]")].flatMap((part) => part.getAnimations())
        .length,
  );

/**
 * Fills the snow layer with one loud color, above everything, and looks for it over the message
 * box: a flake that is never drawn there leaves no trace, wherever it falls. The layer has to
 * show right beside the box, or the check would pass on a layer that is not there at all.
 */
const flakesOver = async (selector) => {
  const style = await page.addStyleTag({
    content: `${SNOW} { background: rgb(255 0 255) !important; z-index: 2147483647 !important; }`,
  });
  await page.waitForTimeout(700);
  const area = await page.locator(selector).filter({ visible: true }).first().boundingBox();
  const shotData = (await page.screenshot({ scale: "css" })).toString("base64");
  await style.evaluate((node) => node.remove());
  return page.evaluate(
    async ([data, box]) => {
      const picture = await createImageBitmap(await (await fetch(data)).blob());
      const canvas = new OffscreenCanvas(picture.width, picture.height);
      const context = canvas.getContext("2d");
      context.drawImage(picture, 0, 0);
      const { data: pixels } = context.getImageData(0, 0, picture.width, picture.height);
      const loud = (x, y) => {
        const at = (y * picture.width + x) * 4;
        return pixels[at] > 200 && pixels[at + 1] < 60 && pixels[at + 2] > 200;
      };
      let over = 0;
      let total = 0;
      for (let y = 0; y < picture.height; y++)
        for (let x = 0; x < picture.width; x++) {
          if (!loud(x, y)) continue;
          total++;
          if (x > box.x && x < box.x + box.width && y > box.y && y < box.y + box.height) over++;
        }
      return { over, share: Number((total / (picture.width * picture.height)).toFixed(3)) };
    },
    [`data:image/png;base64,${shotData}`, area],
  );
};
const checkSheltered = async (name, selector) => {
  const seen = await flakesOver(selector);
  check(`${name}: no snowflake over the message box`, seen.over === 0 && seen.share > 0.2, seen);
};

/**
 * Watches the cut in the snow layer in every painted frame while `move` runs: the longest run of
 * frames in which some part of the message box stood outside it, and how many flakes were over it.
 *
 * It reads at the end of the frame's layout, right before paint. A read between two frames can
 * already hold the next window size, which nobody has seen yet. The probes stand outside the body,
 * where the app does not look for changes.
 */
const followed = async (selector, move) => {
  await page.evaluate(
    ([snow, box]) => {
      const watch = {
        frames: 0,
        uncovered: 0,
        run: 0,
        worst: 0,
        flakesOver: 0,
        away: 0,
        missingLayer: 0,
        missingBox: 0,
        moved: 0,
        last: "",
        on: true,
      };
      const read = () => {
        const layer = document.querySelector(snow);
        const parts = [...document.querySelectorAll(box)].flatMap((e) => [
          e,
          ...e.querySelectorAll("[data-winter-trim]"),
        ]);
        const boxes = parts.map((e) => e.getBoundingClientRect()).filter((at) => at.width > 0);
        if (!layer || boxes.length === 0) {
          return { missing: true, missingLayer: !layer, missingBox: boxes.length === 0 };
        }
        // Five numbers draw the whole page, then five draw each hole.
        const numbers = (layer.style.clipPath.match(/-?\d+(\.\d+)?/g) ?? []).map(Number);
        const holes = [];
        for (let i = 5; i + 4 < numbers.length; i += 5) holes.push(numbers.slice(i, i + 4));
        const open = boxes.filter(
          (at) =>
            !holes.some(
              ([left, top, right, bottom]) =>
                left <= at.left + 0.5 &&
                top <= at.top + 0.5 &&
                right >= at.right - 0.5 &&
                bottom >= at.bottom - 0.5,
            ),
        );
        let over = 0;
        if (open.length > 0) {
          // Only what the cut leaves visible counts, not a flake it already hides.
          over = [...layer.children].filter((flake) => {
            const f = flake.getBoundingClientRect();
            const x = (f.left + f.right) / 2;
            const y = (f.top + f.bottom) / 2;
            return (
              open.some((at) => x > at.left && x < at.right && y > at.top && y < at.bottom) &&
              !holes.some(([l, t, right, bottom]) => x > l && x < right && y > t && y < bottom)
            );
          }).length;
        }
        const place = boxes
          .map((at) => [at.left, at.top, at.right, at.bottom].map(Math.round))
          .join();
        const { clientWidth, clientHeight } = document.documentElement;
        const away = boxes.some(
          (at) =>
            at.left < -1 ||
            at.right > clientWidth + 1 ||
            at.top < -1 ||
            at.bottom > clientHeight + 1,
        );
        return { missing: false, covered: open.length === 0, over, place, away };
      };
      // Each probe is resized by the one around it, so the browser comes back after the app's own
      // observers have run. The last read of a frame is the one that is painted.
      let seen = null;
      const probes = [];
      for (let depth = 0; depth < 4; depth++) {
        const probe = document.createElement("div");
        probe.style.cssText = "position:fixed;left:0;top:0;width:1px;height:1px;visibility:hidden";
        (probes.at(-1) ?? document.documentElement).append(probe);
        probes.push(probe);
      }
      const flip = (probe) => {
        probe.style.width = probe.style.width === "1px" ? "2px" : "1px";
      };
      const late = new ResizeObserver((entries) => {
        seen = read();
        const deepest = Math.max(...entries.map((entry) => probes.indexOf(entry.target)));
        if (watch.on && probes[deepest + 1]) flip(probes[deepest + 1]);
      });
      const count = () => {
        if (seen === null) return;
        if (seen.missing) {
          if (seen.missingLayer) watch.missingLayer++;
          if (seen.missingBox) watch.missingBox++;
          seen = null;
          return;
        }
        watch.covered = seen.covered;
        watch.frames++;
        if (seen.place !== watch.last) watch.moved++;
        watch.last = seen.place;
        watch.run = seen.covered ? 0 : watch.run + 1;
        watch.uncovered += seen.covered ? 0 : 1;
        watch.away += seen.away ? 1 : 0;
        watch.worst = Math.max(watch.worst, watch.run);
        watch.flakesOver = Math.max(watch.flakesOver, seen.over);
        seen = null;
      };
      const next = () => {
        // What the frame before this one painted.
        count();
        if (!watch.on) return;
        flip(probes[0]);
        requestAnimationFrame(next);
      };
      watch.stop = () => {
        watch.on = false;
        late.disconnect();
        probes[0].remove();
      };
      window.verifyWatch = watch;
      for (const probe of probes) late.observe(probe);
      requestAnimationFrame(next);
    },
    [SNOW, selector],
  );
  await move();
  await page.waitForTimeout(700);
  return page.evaluate(() => {
    const { frames, uncovered, worst, flakesOver, moved, covered, away, missingLayer, missingBox } =
      window.verifyWatch;
    window.verifyWatch.stop();
    return {
      frames,
      moves: moved - 1,
      uncoveredFrames: uncovered,
      worstUncoveredFrames: worst,
      flakesOver,
      covered,
      offScreenFrames: away,
      missingLayerFrames: missingLayer,
      missingBoxFrames: missingBox,
    };
  });
};
/** The setting as another open window would change it. */
const setSnowflakes = (on) =>
  page.evaluate((value) => {
    const key = "studio:new-year-snowflakes";
    localStorage.setItem(key, value);
    window.dispatchEvent(new StorageEvent("storage", { key, newValue: value }));
  }, String(on));

/** One message box through everything that can move it, with snow falling. */
const checkSurface = async (name, url, selector, editor) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await setTheme("light");
  await page.goto(url);
  await page.locator(selector).filter({ visible: true }).first().waitFor();
  await page.locator(SNOW).waitFor({ state: "attached" });
  await page.waitForTimeout(1_000);
  const follows = (
    what,
    seen,
    { mustMove = true, frames = 0, allowMissingLayer = false, maxMissingBox = 0 } = {},
  ) =>
    check(
      `${name}, ${what}: the cut follows the message box`,
      seen.covered === true &&
        seen.frames > 0 &&
        seen.worstUncoveredFrames <= frames &&
        // A box out of sight or missing would prove nothing.
        seen.offScreenFrames === 0 &&
        (allowMissingLayer ? seen.missingLayerFrames > 0 : seen.missingLayerFrames === 0) &&
        seen.missingBoxFrames <= maxMissingBox &&
        (!mustMove || seen.moves > 0),
      seen,
    );

  // The watch itself must see a box that is not cut out.
  const uncut = await followed(selector, () =>
    page.evaluate(async (snow) => {
      const layer = document.querySelector(snow);
      const cut = layer.style.clipPath;
      layer.style.clipPath = "none";
      for (let frame = 0; frame < 6; frame++) await new Promise(requestAnimationFrame);
      layer.style.clipPath = cut;
    }, SNOW),
  );
  check(
    `${name}: the watch sees a box that is not cut out`,
    uncut.worstUncoveredFrames >= 4,
    uncut,
  );

  // Resize: the window dragged narrower and back, then held at each size.
  follows(
    "resizing",
    await followed(selector, async () => {
      for (const width of [1180, 1040, 900, 760, 620, 480, 390, 700, 1000, 1280])
        await page.setViewportSize({ width, height: 900 - Math.round((1280 - width) / 8) });
    }),
    { frames: 1 },
  );
  for (const [size, width, height] of [
    ["desktop", 1440, 900],
    ["tablet", 820, 1180],
    ["phone", 390, 844],
    ["phone on its side", 844, 390],
  ]) {
    await page.setViewportSize({ width, height });
    await page.waitForTimeout(400);
    await checkSheltered(`${name}, ${size}`, selector);
    if (size !== "phone on its side") await shot(`surface-${name.replaceAll(" ", "-")}-${size}`);
  }
  await page.setViewportSize({ width: 1280, height: 700 });
  await page.waitForTimeout(400);

  // Scroll: the largest scroller around the message box gets something long to scroll past.
  const scroller = await page.evaluate((box) => {
    const part = [...document.querySelectorAll(box)].find((e) => e.getClientRects().length > 0);
    const area = (e) => e.clientWidth * e.clientHeight;
    const panes = [...document.querySelectorAll("body *")]
      .filter(
        (e) =>
          /auto|scroll/.test(getComputedStyle(e).overflowY) &&
          !part.contains(e) &&
          // One that holds the box would push it out of sight; that move is checked further down.
          !e.contains(part) &&
          e.closest("[data-slot=sidebar-container], nav, aside") === null &&
          // In the message box's own column, not a panel beside it.
          e.getBoundingClientRect().left < part.getBoundingClientRect().right &&
          e.getBoundingClientRect().right > part.getBoundingClientRect().left,
      )
      .sort((a, b) => area(b) - area(a));
    const long = document.createElement("div");
    long.dataset.verifyLong = "";
    long.style.cssText = "height:2400px;flex:none";
    const scrolls = (pane) => {
      pane.append(long);
      const before = pane.scrollTop;
      pane.scrollTop = before === 0 ? 40 : 0;
      const did = pane.clientHeight > 100 && pane.scrollTop !== before;
      pane.scrollTop = before;
      return did;
    };
    let pane = panes.find(scrolls);
    const own = pane !== undefined;
    if (!own) {
      // An empty chat has nothing that scrolls: a pane of its own stands in for the messages.
      long.remove();
      const at = part.getBoundingClientRect();
      pane = document.createElement("div");
      pane.style.cssText = `position:fixed;left:${at.left}px;top:60px;width:${at.width}px;height:${at.top - 80}px;overflow-y:auto;z-index:1000`;
      document.body.append(pane);
    }
    const did = scrolls(pane);
    pane.dataset.verifyPane = own ? "page" : "stand-in";
    return { scrolls: did, pane: pane.dataset.verifyPane };
  }, selector);
  check(`${name}: the page scrolls`, scroller?.scrolls === true, scroller);
  const wheel = async () => {
    const pane = await page.locator("[data-verify-pane]").boundingBox();
    await page.mouse.move(pane.x + pane.width / 2, pane.y + 40);
    for (const step of [240, 240, 240, -120, -240, 360]) {
      await page.mouse.wheel(0, step);
      await page.waitForTimeout(90);
    }
  };
  follows("scrolling beside it", await followed(selector, wheel), { mustMove: false });
  const scrolled = await page.locator("[data-verify-pane]").evaluate((pane) => pane.scrollTop);
  check(`${name}: it was scrolled`, scrolled > 0, { scrolled });
  await page.locator("[data-verify-pane]").evaluate((pane) => {
    pane.scrollTop = Math.min(80, pane.scrollTop);
  });
  await checkSheltered(`${name}, scrolled`, selector);
  await page.evaluate(() => {
    document.querySelector("[data-verify-long]").remove();
    document.querySelector('[data-verify-pane="stand-in"]')?.remove();
  });

  // Toggle: the setting off and on, then a message that makes the box grow and shrink.
  await setSnowflakes(false);
  await page.locator(SNOW).waitFor({ state: "detached" });
  await page.setViewportSize({ width: 1100, height: 820 });
  follows(
    "turned off and on",
    await followed(selector, async () => {
      for (const on of [true, false, true]) {
        await setSnowflakes(on);
        await page.locator(SNOW).waitFor({ state: on ? "attached" : "detached" });
        await page.waitForTimeout(250);
      }
    }),
    { mustMove: false, allowMissingLayer: true },
  );
  await checkSheltered(`${name}, turned off and on`, selector);
  const input = page.locator(editor).filter({ visible: true }).first();
  await input.click();
  follows(
    "a message that grows",
    await followed(selector, async () => {
      for (let line = 0; line < 6; line++) {
        await page.keyboard.type(`line ${line}`);
        await page.keyboard.press("Shift+Enter");
      }
    }),
  );
  await checkSheltered(`${name}, a long message`, selector);
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.press("Backspace");
  // Moves that send no resize, scroll or transition event. A flake may show over the box for one
  // frame when only a style sheet changed, and never when the page's content did.
  const shift = (how) =>
    followed(selector, async () => {
      for (const y of [-90, 0, -60, 0, -90]) {
        await page.evaluate(
          ([box, way, by]) => {
            const part = [...document.querySelectorAll(box)].find(
              (e) => e.getClientRects().length > 0,
            );
            if (way === "content") part.style.translate = `0 ${by}px`;
            else {
              window.verifySheet ??= new CSSStyleSheet();
              document.adoptedStyleSheets = [window.verifySheet];
              window.verifySheet.replaceSync(`${box} { translate: 0 ${by}px !important; }`);
            }
          },
          [selector, how, y],
        );
        await page.waitForTimeout(350);
      }
    });
  follows("moved by a change to the page, without an event", await shift("content"));
  await page.evaluate((box) => {
    const part = [...document.querySelectorAll(box)].find((e) => e.getClientRects().length > 0);
    part.style.translate = "";
  }, selector);
  await page.waitForTimeout(600);
  follows("moved by a style sheet alone", await shift("sheet"), { frames: 1 });
  // A real sibling, in and out under the box, in a pane whose size stays: the case a poll misses.
  await page.evaluate((box) => {
    document.adoptedStyleSheets = [];
    const part = [...document.querySelectorAll(box)].find((e) => e.getClientRects().length > 0);
    let pane = part.parentElement;
    while (getComputedStyle(pane).display === "contents") pane = pane.parentElement;
    pane.dataset.verifyHolder = "";
    const { width, height } = pane.getBoundingClientRect();
    pane.style.cssText += `;width:${width}px;height:${height}px;flex:none;display:flex;flex-direction:column;justify-content:flex-end`;
  }, selector);
  await page.waitForTimeout(600);
  follows(
    "pushed by a sibling, without an event",
    await followed(selector, async () => {
      for (let time = 0; time < 6; time++) {
        await page.evaluate((box) => {
          const old = document.querySelector("[data-verify-sibling]");
          if (old) return old.remove();
          const part = [...document.querySelectorAll(box)].find(
            (e) => e.getClientRects().length > 0,
          );
          const sibling = document.createElement("div");
          sibling.dataset.verifySibling = "";
          sibling.style.cssText = "height:70px;flex:none";
          part.after(sibling);
        }, selector);
        await page.waitForTimeout(330);
      }
    }),
  );
  await checkSheltered(`${name}, moved without an event`, selector);
  // Same sibling move triggered inside a requestAnimationFrame callback after idle.
  await page.waitForTimeout(600);
  follows(
    "pushed by a sibling inside an animation frame",
    await followed(selector, async () => {
      for (let time = 0; time < 6; time++) {
        await page.evaluate(
          (box) =>
            new Promise((done) => {
              requestAnimationFrame(() => {
                const old = document.querySelector("[data-verify-sibling]");
                if (old) {
                  old.remove();
                  return done();
                }
                const part = [...document.querySelectorAll(box)].find(
                  (e) => e.getClientRects().length > 0,
                );
                const sibling = document.createElement("div");
                sibling.dataset.verifySibling = "";
                sibling.style.cssText = "height:70px;flex:none";
                part.after(sibling);
                done();
              });
            }),
          selector,
        );
        await page.waitForTimeout(330);
      }
    }),
  );
  // The same pane scrolls with the box in it, and the box stays in sight.
  await page.evaluate((box) => {
    document.querySelector("[data-verify-sibling]")?.remove();
    const part = [...document.querySelectorAll(box)].find((e) => e.getClientRects().length > 0);
    const pane = document.querySelector("[data-verify-holder]");
    const { left, width } = pane.getBoundingClientRect();
    // An agent chat's pane is only as tall as its box, so it gets room to scroll in.
    pane.style.cssText += `;position:fixed;inset:20px auto auto ${left}px;width:${width}px;height:660px;box-sizing:border-box;justify-content:flex-start;padding-top:300px;overflow-y:auto`;
    const long = document.createElement("div");
    long.style.cssText = `height:${pane.clientHeight}px;flex:none`;
    part.after(long);
    // First in the pane, so the messages above it cannot push it out of sight.
    part.style.order = "-1";
  }, selector);
  await page.waitForTimeout(600);
  follows(
    "scrolled with the page",
    await followed(selector, async () => {
      for (const top of [40, 90, 150, 60, 0, 120]) {
        await page
          .locator("[data-verify-holder]")
          .evaluate((pane, to) => void (pane.scrollTop = to), top);
        await page.waitForTimeout(330);
      }
    }),
    { frames: 1 },
  );
  // Unrelated mutation + scroll in one task, settled, then a stylesheet move past the old pin.
  await page.evaluate(() => {
    const pane = document.querySelector("[data-verify-holder]");
    pane.scrollTop = 0;
    const note = document.createElement("div");
    note.dataset.verifyNote = "";
    note.style.cssText =
      "position:fixed;left:0;top:0;width:80px;height:20px;overflow:hidden;pointer-events:none;opacity:0";
    note.textContent = "idle";
    document.body.append(note);
  });
  await page.waitForTimeout(600);
  follows(
    "scrolled with a page change, then moved by a style sheet alone",
    await followed(selector, async () => {
      for (const step of [1, 2]) {
        await page.evaluate(
          ([box, n]) => {
            const pane = document.querySelector("[data-verify-holder]");
            const note = document.querySelector("[data-verify-note]");
            const part = [...document.querySelectorAll(box)].find(
              (e) => e.getClientRects().length > 0,
            );
            note.textContent = `tick ${n}`;
            pane.scrollTop = Math.min(200, Math.ceil(part.getBoundingClientRect().height) + 30);
          },
          [selector, step],
        );
        await page.waitForTimeout(600);
        await page.evaluate((box) => {
          window.verifySheet ??= new CSSStyleSheet();
          document.adoptedStyleSheets = [window.verifySheet];
          window.verifySheet.replaceSync(`${box} { translate: 0 -70px !important; }`);
        }, selector);
        await page.waitForTimeout(500);
        await page.evaluate((n) => {
          document.adoptedStyleSheets = [];
          const pane = document.querySelector("[data-verify-holder]");
          const note = document.querySelector("[data-verify-note]");
          note.textContent = `reset ${n}`;
          pane.scrollTop = 0;
        }, step);
        await page.waitForTimeout(600);
      }
    }),
    { frames: 1 },
  );
  await page.evaluate(() => {
    document.adoptedStyleSheets = [];
    document.querySelector("[data-verify-note]")?.remove();
  });
  // A composer that shows only a question or an approval has no settled snow at all.
  await page.goto(url);
  await page.locator(selector).filter({ visible: true }).first().waitFor();
  await page.locator(SNOW).waitFor({ state: "attached" });
  await page.addStyleTag({ content: `${TRIM} { display: none !important; }` });
  await page.waitForTimeout(800);
  await checkSheltered(`${name}, without settled snow`, selector);
};

const suggestion = page.locator("[data-new-year-suggestion]");
const composer = ".sws-composer-card";
const chatComposer = '[data-chat-composer-main-surface="true"]';

try {
  // 1. The suggestion: dismissed for good, then offered again to a new browser.
  await page.goto(origin + "/");
  await suggestion.waitFor();
  check("no decoration before a person turns it on", (await count(`${SNOW},${HAT},${TRIM}`)) === 0);
  await shot("suggestion");
  await suggestion.getByRole("button", { name: "Dismiss New Year mode" }).click();
  await page.reload();
  await page.locator("a [data-sidebar-brand-lockup]").first().waitFor();
  await page.waitForTimeout(2_000);
  check("a dismissed suggestion stays away after a reload", (await suggestion.count()) === 0);
  await page.evaluate(() => localStorage.removeItem("studio:new-year-suggestion-dismissed"));

  // 2. A project and its coordinator chat. No provider runs here.
  app.run(["project", "add", projectDir, "--title", "Winter cabin", "--base-dir", app.home]);
  const listed = JSON.parse(app.run(["project", "list", "--json", "--base-dir", app.home]));
  const project = [listed.projects ?? listed].flat().find((item) => item.title === "Winter cabin");
  const projectId = project.id ?? project.projectId;
  const threadId = `project-coordinator:${projectId}`;
  const workspace = await rpc("projects.workspaceRead", { projectId });
  const settled = await page.context().request.post(origin + "/api/projects/mutate", {
    headers: { Origin: origin },
    data: {
      type: "project.update",
      commandId: NodeCrypto.randomUUID(),
      projectId,
      workspaceSettings: {
        expectedRevision: workspace.value.settings.revision,
        archived: false,
      },
    },
  });
  NodeAssert.equal(settled.status(), 200, await settled.text());
  // Chats only: starting the coordinator would ask for a signed-in provider.
  const ordinaryId = NodeCrypto.randomUUID();
  for (const [id, title] of [
    [threadId, "Winter cabin coordinator"],
    [ordinaryId, "Stack the firewood"],
  ]) {
    const created = await rpc("orchestration.dispatchCommand", {
      type: "thread.create",
      commandId: NodeCrypto.randomUUID(),
      threadId: id,
      projectId,
      title,
      modelSelection: { instanceId: "codex", model: "synthetic-unavailable" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    NodeAssert.equal(created._tag, "Success", JSON.stringify(created).slice(0, 400));
  }
  const environment = await page.evaluate(async () => {
    const response = await fetch("/.well-known/studio/environment");
    return response.ok ? response.json() : null;
  });
  const chat = `/${environment.environmentId}/${threadId}`;
  await page.goto(origin + chat);
  await page.locator(composer).waitFor();
  await suggestion.waitFor();
  const before = [await box(composer), await box("a [data-sidebar-brand-lockup]")];

  // 3. One press turns it on. This context asks for reduced motion.
  await suggestion.getByRole("button", { name: "Turn on" }).click();
  await page.locator(HAT).waitFor({ state: "attached" });
  check("one press turns it on and the suggestion leaves", (await suggestion.count()) === 0);
  check("reduced motion: hat and settled snow, nothing falling", (await count(SNOW)) === 0);
  await page.locator(TRIM).waitFor();
  const after = [await box(composer), await box("a [data-sidebar-brand-lockup]")];
  check(
    "input and brand keep their exact boxes",
    JSON.stringify(before) === JSON.stringify(after),
    after,
  );

  // The default look: nothing falls, whatever the motion setting says.
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.waitForTimeout(1_500);
  check("no snowflakes until a person asks for them", (await count(SNOW)) === 0);
  check(
    "the default look keeps the hat, the settled snow and still lights",
    (await count(HAT)) > 0 && (await page.locator(TRIM).isVisible()) && (await twinkling()) === 0,
  );
  await page.getByText("New Year mode is on").waitFor({ state: "detached", timeout: 15_000 });
  await shot("default-look");

  const bank = await page.locator(`${TRIM} > [data-winter-bank]`).evaluate(async (part) => {
    const picture = new Image();
    picture.src = getComputedStyle(part).backgroundImage.slice(5, -2);
    await picture.decode();
    return [picture.naturalWidth, picture.naturalHeight];
  });
  check("the settled snow's picture loads", bank.join() === "1440,64", bank);

  // The setting, both ways, with a second window open.
  const other = await page.context().newPage();
  await other.emulateMedia({ reducedMotion: "no-preference" });
  await other.goto(origin + chat);
  await other.locator(HAT).waitFor({ state: "attached" });
  await page.goto(origin + "/settings/mods");
  const setting = page.locator("[data-snowflakes-setting]");
  const flakesSwitch = setting.getByRole("switch", { name: "Falling snowflakes" });
  await flakesSwitch.waitFor();
  await flakesSwitch.scrollIntoViewIfNeeded();
  check("the switch starts off", (await flakesSwitch.getAttribute("aria-checked")) === "false");
  await shot("setting-off");
  await flakesSwitch.click();
  await page.locator(SNOW).waitFor({ state: "attached" });
  await other.locator(SNOW).waitFor({ state: "attached" });
  check("turning it on starts the snowflakes, also in the other window", true);
  await page.reload();
  await page.locator(SNOW).waitFor({ state: "attached" });
  check(
    "the choice survives a reload",
    (await flakesSwitch.getAttribute("aria-checked")) === "true",
  );
  // Hidden while it is empty, which a role query would skip.
  const status = setting.locator("[role=status]");
  check("no notice while the snowflakes show", (await status.textContent()) === "");
  await shot("setting-on");
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.locator(SNOW).waitFor({ state: "detached" });
  check(
    "reduced motion hides the snowflakes and the card says so",
    (await status.textContent()) ===
      "Reduce Motion is on for this device, so the snowflakes stay hidden.",
  );
  await shot("setting-reduced-motion");
  await flakesSwitch.click();
  check("no notice while the switch is off", (await status.textContent()) === "");
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await other.locator(SNOW).waitFor({ state: "detached" });
  await page.reload();
  await flakesSwitch.waitFor();
  await page.locator(HAT).waitFor({ state: "attached" });
  await page.waitForTimeout(1_000);
  check(
    "turning it off removes them everywhere, also after a reload",
    (await count(SNOW)) === 0 && (await flakesSwitch.getAttribute("aria-checked")) === "false",
  );
  await flakesSwitch.click();
  await other.close();
  await page.goto(origin + chat);
  await page.locator(composer).waitFor();
  await page.locator(SNOW).waitFor({ state: "attached" });
  check("snow falls once it is turned on", (await count(`${SNOW} > i`)) > 0, {
    level: await page.locator(SNOW).getAttribute("data-winter-snow"),
    flakes: await count(`${SNOW} > i`),
  });

  // 4. It is only decoration.
  const hits = await page.evaluate(
    ([snow, trim, hat]) => {
      let decorated = 0;
      for (let x = 5; x < innerWidth; x += 15)
        for (let y = 5; y < innerHeight; y += 15)
          if (document.elementFromPoint(x, y)?.closest(`${snow},${trim},${hat}`)) decorated++;
      return decorated;
    },
    [SNOW, TRIM, HAT],
  );
  check("no point of the window lands on the decoration", hits === 0);
  check(
    "every part is hidden from screen readers and holds no focus stop",
    await page.evaluate(
      ([selector]) =>
        [...document.querySelectorAll(selector)].every(
          (part) =>
            part.getAttribute("aria-hidden") === "true" &&
            part.querySelector("a,button,input,[tabindex]") === null,
        ),
      [`${SNOW},${TRIM},${HAT}`],
    ),
  );
  check(
    "no sideways scroll",
    await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
  );

  // 5. What it costs: main-thread time over three seconds, with and without snow.
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Performance.enable");
  const metrics = async () =>
    Object.fromEntries(
      (await cdp.send("Performance.getMetrics")).metrics.map((entry) => [entry.name, entry.value]),
    );
  const cost = async () => {
    const from = await metrics();
    await page.waitForTimeout(3_000);
    const to = await metrics();
    const ms = (name) => Number(((to[name] - from[name]) * 1000).toFixed(1));
    return { script: ms("ScriptDuration"), layout: ms("LayoutDuration"), task: ms("TaskDuration") };
  };
  await page.waitForTimeout(1_500);
  const withSnow = await cost();
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.locator(SNOW).waitFor({ state: "detached" });
  await page.waitForTimeout(500);
  const without = await cost();
  await page.emulateMedia({ reducedMotion: "no-preference" });
  receipt.cost = { overMs: 3_000, withSnow, without };
  check(
    "snow adds no script or layout work",
    withSnow.script - without.script < 30 && withSnow.layout - without.layout < 30,
    receipt.cost,
  );

  // 6. Pictures.
  for (const [device, width, height] of [
    ["desktop", 1440, 900],
    ["tablet", 820, 1180],
    ["phone", 390, 844],
  ]) {
    await page.setViewportSize({ width, height });
    for (const theme of ["light", "dark"]) {
      await setTheme(theme);
      await page.waitForTimeout(500);
      check(
        `${device} ${theme}: input decorated, page fits`,
        (await page.locator(TRIM).first().isVisible()) &&
          (await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)),
      );
      await shot(`${device}-${theme}`);
      await checkSheltered(`${device} ${theme}, input`, composer);
      await checkSheltered(`${device} ${theme}, its settled snow`, TRIM);
      await checkSheltered(`${device} ${theme}, its controls`, ".sws-composer-foot");
    }
  }
  await page.setViewportSize({ width: 1280, height: 900 });
  await setTheme("light");

  // Close-ups, drawn at four times the size.
  for (const theme of ["light", "dark"]) {
    await setTheme(theme);
    for (const [name, selector, pad] of [
      ["logo", "a [data-sidebar-brand-lockup]", 14],
      ["input", composer, 26],
    ]) {
      const area = await box(selector);
      const { data } = await cdp.send("Page.captureScreenshot", {
        format: "png",
        clip: {
          x: Math.max(0, area.x - pad),
          y: Math.max(0, area.y - pad),
          width: area.width + pad * 2,
          height: area.height + pad * 2,
          scale: 4,
        },
      });
      NodeFS.writeFileSync(
        NodePath.join(out, `close-${name}-${theme}.png`),
        Buffer.from(data, "base64"),
      );
    }
  }
  await setTheme("light");

  // What sits at the top of the input stays above the settled snow.
  await page
    .locator(`${composer} input[type=file], .sws-composer input[type=file]`)
    .first()
    .setInputFiles({
      name: "cabin.png",
      mimeType: "image/png",
      buffer: Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
        "base64",
      ),
    });
  await page.locator(".sws-attachment-remove").waitFor();
  const zOf = (selector) =>
    page
      .locator(selector)
      .first()
      .evaluate((part) => Number(getComputedStyle(part).zIndex));
  const trimZ = await zOf(TRIM);
  check("attached files stay above the snow", (await zOf(".sws-attachments")) > trimZ);
  await shot("input-attachment");
  await page.locator(".sws-attachment-remove").click();
  await page.locator(`${composer} textarea`).fill("/");
  await page.locator(".coordinator-slash-menu").waitFor();
  check("the slash menu stays above the snow", (await zOf(".coordinator-slash-menu")) > trimZ);
  await shot("input-menu");
  await page.locator(`${composer} textarea`).fill("");

  // 7. It gives way: a window behind others pauses, a slow one loses its snow.
  await page.evaluate(() => {
    document.hasFocus = () => false;
    window.dispatchEvent(new Event("blur"));
  });
  await page.locator(`${SNOW}[data-paused]`).waitFor({ state: "attached" });
  check(
    "snow pauses in a window that is not in front",
    await page.evaluate(
      (selector) =>
        document
          .querySelector(selector)
          .getAnimations({ subtree: true })
          .every((animation) => animation.playState === "paused"),
      SNOW,
    ),
  );
  check("the lights hold still there too", (await twinkling()) === 0);
  // Slow frames behind other windows are the browser saving power, not a slow machine.
  await page.evaluate(() => {
    window.requestAnimationFrame = (run) => setTimeout(() => run(performance.now()), 60);
    window.cancelAnimationFrame = (id) => clearTimeout(id);
  });
  await page.waitForTimeout(18_000);
  check(
    "a window behind others keeps its snow for later",
    (await page.locator(SNOW).getAttribute("data-winter-snow")) === "full",
  );
  await page.evaluate(() => {
    delete document.hasFocus;
    window.dispatchEvent(new Event("focus"));
    window.requestAnimationFrame = (run) => setTimeout(() => run(performance.now()), 60);
    window.cancelAnimationFrame = (id) => clearTimeout(id);
  });
  // Off and on again, so the slow frames are met from the start.
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.locator(SNOW).waitFor({ state: "detached" });
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.locator('[data-winter-snow="light"]').waitFor({ state: "attached", timeout: 40_000 });
  check("confirmed slow frames first thin the snow", true);
  await page.locator(SNOW).waitFor({ state: "detached", timeout: 75_000 });
  check("slow frames stop the snow and keep the hat", (await count(HAT)) > 0);
  check("the lights stop with the snow", (await twinkling()) === 0);
  // Inside the app, so the window that ran slowly is still the same one.
  await page.evaluate(() => {
    history.pushState(history.state, "", "/settings/mods");
    window.dispatchEvent(new PopStateEvent("popstate", { state: history.state }));
  });
  await page
    .locator("[data-snowflakes-setting]")
    .getByText("The snowflakes stopped, because this window was running slowly.")
    .waitFor();
  check("the card says that slow frames stopped the snow", true);
  const slowCard = page.locator("[data-snowflakes-setting]");
  await slowCard.getByRole("switch").click();
  await page.waitForFunction(
    () => document.querySelector("[data-snowflakes-setting] [role=status]")?.textContent === "",
  );
  await slowCard.getByRole("switch").click();
  await page.locator('[data-winter-snow="full"]').waitFor({ state: "attached" });
  check(
    "off and on again clears the notice and brings full snow back",
    (await slowCard.locator("[role=status]").textContent()) === "",
  );
  await page.locator('[data-winter-snow="light"]').waitFor({ state: "attached", timeout: 40_000 });
  check("a window that is still slow is measured again", true);

  // 8. An ordinary chat keeps its plain input.
  await page.goto(`${origin}/${environment.environmentId}/${ordinaryId}`);
  await page.locator(HAT).waitFor({ state: "attached" });
  await page.locator(chatComposer).first().waitFor();
  check("an ordinary chat keeps its plain input", !(await page.locator(TRIM).first().isVisible()));
  await checkSheltered("ordinary chat", '[data-chat-composer-stack="true"]');
  await shot("ordinary-chat");

  // Both kinds of message box through resizing, scrolling and toggling.
  await checkSurface("coordinator input", origin + chat, ".sws-composer", `${composer} textarea`);
  await checkSurface(
    "agent chat input",
    `${origin}/${environment.environmentId}/${ordinaryId}`,
    '[data-chat-composer-stack="true"]',
    `${chatComposer} [contenteditable="true"]`,
  );
  await page.setViewportSize({ width: 1280, height: 900 });

  // From one chat to the other and back, without a reload.
  await page.goto(origin + chat);
  await page.locator(composer).waitFor();
  await page.locator(SNOW).waitFor({ state: "attached" });
  await page.waitForTimeout(800);
  const routes = await followed(`.sws-composer, [data-chat-composer-stack="true"]`, async () => {
    await page.locator(".sws-chat-row .sws-side-row", { hasText: "Stack the firewood" }).click();
    await page.locator(chatComposer).filter({ visible: true }).first().waitFor();
    await page.waitForTimeout(500);
    await page.goBack();
    await page.locator(composer).filter({ visible: true }).first().waitFor();
  });
  check(
    "between chats: the cut follows the message box",
    routes.covered === true &&
      routes.frames > 0 &&
      routes.worstUncoveredFrames <= 1 &&
      routes.offScreenFrames === 0 &&
      routes.missingLayerFrames === 0 &&
      routes.missingBoxFrames <= 6 &&
      routes.moves > 1,
    routes,
  );

  // The classic sidebar opens a coordinator as a chat, with the chat's own input.
  const setClassic = (on) =>
    page.evaluate((value) => {
      const key = "studio:client-settings:v1";
      const stored = JSON.parse(localStorage.getItem(key) ?? "{}");
      localStorage.setItem(key, JSON.stringify({ ...stored, legacySidebarEnabled: value }));
    }, on);
  await setClassic(true);
  await page.goto(origin + chat);
  await page.locator(chatComposer).first().waitFor();
  for (const [device, width, height] of [
    ["desktop", 1280, 900],
    ["phone", 390, 844],
  ]) {
    await page.setViewportSize({ width, height });
    await page.waitForTimeout(700);
    check(
      `classic sidebar, ${device}: the coordinator chat's input is decorated`,
      await page.locator(TRIM).first().isVisible(),
    );
    await checkSheltered(`classic sidebar, ${device}`, '[data-chat-composer-stack="true"]');
    await shot(`classic-${device}`);
  }
  await page.setViewportSize({ width: 1280, height: 900 });
  await setClassic(false);

  // 9. The season ends in an open window.
  await page.evaluate(() => localStorage.setItem("verify:now", "2027-01-08T23:59:50"));
  await page.reload();
  await page.locator(HAT).waitFor({ state: "attached" });
  await page.locator(HAT).waitFor({ state: "detached", timeout: 20_000 });
  check("the scene ends by itself after January 8", (await count(`${SNOW},${TRIM}`)) === 0);
  await page.evaluate(() => localStorage.setItem("verify:now", "2026-12-24T12:00:00"));

  // 10. Settings turns it off, and it is not suggested again.
  await page.goto(origin + "/settings/mods");
  await page
    .locator(HAT)
    .waitFor({ state: "attached" })
    .catch(() => {});
  const card = page.locator("#mod-new-year");
  await card.scrollIntoViewIfNeeded();
  await shot("settings");
  const second = await page.context().newPage();
  await second.goto(origin + "/");
  await second.locator(HAT).waitFor({ state: "attached" });
  await second.waitForTimeout(11_000);
  await card.getByRole("button", { name: "Turn off", exact: true }).click();
  await card.getByRole("button", { name: "Turn on", exact: true }).waitFor();
  check("turning it off removes every part", (await count(`${SNOW},${HAT},${TRIM}`)) === 0);
  await second.evaluate(() => window.dispatchEvent(new Event("focus")));
  await second.locator(HAT).waitFor({ state: "detached" });
  check(
    "another open window follows when it comes to the front",
    (await second.locator(SNOW).count()) === 0,
  );
  await second.close();
  await page.goto(origin + chat);
  await page.locator(composer).waitFor();
  await page.waitForTimeout(1_500);
  check("a mod turned off is not suggested", (await suggestion.count()) === 0);
  check("no page errors", errors.length === 0, errors);
} catch (error) {
  receipt.failure = String(error?.message ?? error);
  await shot("failure").catch(() => {});
  throw error;
} finally {
  NodeFS.writeFileSync(NodePath.join(out, "receipt.json"), JSON.stringify(receipt, null, 2) + "\n");
  console.log(out);
  await app.close();
}
