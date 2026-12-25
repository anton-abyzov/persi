// Page helpers shared by the hill-climb benchmarks: marks, long tasks, a signed-in context.
import { sleep } from "./lib.mjs";

// Runs in the page before app scripts: text marks on the first frame after a
// watched text appears, plus long tasks for a time-to-interactive estimate.
export function pageInstrumentation() {
  const marks = {};
  const watchers = [];
  const longTasks = [];
  try {
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries())
        longTasks.push({ start: entry.startTime, end: entry.startTime + entry.duration });
    }).observe({ type: "longtask", buffered: true });
  } catch {}
  const scan = (node) => {
    if (!node) return;
    for (const watcher of watchers) {
      if (watcher.seen || !(node.textContent ?? "").includes(watcher.text)) continue;
      watcher.seen = true;
      requestAnimationFrame(() => (marks[watcher.name] = performance.now()));
    }
  };
  new MutationObserver((records) => {
    if (watchers.every((watcher) => watcher.seen)) return;
    for (const record of records) {
      if (record.type === "characterData") scan(record.target.parentNode);
      else for (const node of record.addedNodes) scan(node);
    }
  }).observe(document, { childList: true, subtree: true, characterData: true });
  window.__hc = {
    marks,
    longTasks,
    watch(name, text) {
      delete marks[name];
      watchers.push({ name, text, seen: false });
      scan(document.body);
    },
  };
}

export async function waitMark(page, name, timeoutMs) {
  await page.waitForFunction((mark) => window.__hc?.marks[mark] !== undefined, name, {
    timeout: timeoutMs,
    polling: 25,
  });
  return page.evaluate((mark) => window.__hc.marks[mark], name);
}

/** Time to interactive: the end of the last long task before a 1 s quiet window. */
export async function waitInteractive(page, after, timeoutMs = 20_000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const state = await page.evaluate((from) => {
      const tasks = window.__hc.longTasks.filter((task) => task.end > from);
      const lastEnd = tasks.length ? Math.max(...tasks.map((task) => task.end)) : from;
      return { lastEnd, now: performance.now() };
    }, after);
    if (state.now - state.lastEnd >= 1000) return Math.max(after, state.lastEnd);
    await sleep(100);
  }
  return null;
}

/**
 * A signed-in headless context with the onboarding dismissed. `initScripts` run in every
 * page before the app's own scripts, after pageInstrumentation.
 */
export async function openContext(browser, origin, session, initScripts = []) {
  const context = await browser.newContext({
    viewport: { width: 1440, height: 1000 },
    reducedMotion: "reduce",
    serviceWorkers: "block",
  });
  await context.addInitScript(() => {
    try {
      if (!localStorage.getItem("studio:client-settings:v1"))
        localStorage.setItem(
          "studio:client-settings:v1",
          JSON.stringify({ onboardingCompletedAt: "2026-10-09T00:00:00.000Z" }),
        );
    } catch {}
  });
  await context.addInitScript(pageInstrumentation);
  for (const script of initScripts) await context.addInitScript(script);
  if (session.cookies) await context.addCookies(session.cookies);
  else {
    const auth = await context.request.post(origin + "/api/auth/browser-session", {
      data: { credential: session.credential },
      headers: { Origin: origin },
    });
    if (auth.status() !== 200) throw new Error(`browser session failed: ${await auth.text()}`);
    session.cookies = await context.cookies();
  }
  return context;
}
