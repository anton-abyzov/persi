// Page side of typing-latency.mjs: key-to-paint latency for the focused editor, what
// kept the main thread busy, and which parts of the window React rendered per key.
// Init scripts, installed before the app's own scripts.
//
// Definitions (written into summary.json as `definitions`):
//   key_ms         keydown timeStamp (when the browser received the key) until the frame
//                  that shows the character in the focused editor is done on the main
//                  thread (its frame callback, then the first task after it). A key
//                  that waits behind a busy main thread counts that wait: this is what
//                  the person feels. Work the page queues for after that frame is not
//                  part of it: the character is already on its way to the screen.
//   key_inp_ms     the browser's own figure for the same keys (Event Timing: keydown
//                  until the next frame is presented, in 8 ms steps). Chromium reports
//                  only events of 16 ms or more; key_inp_share is the share of keys it
//                  reported, the others took less than 16 ms.
//   key_wait_ms    keydown timeStamp until the page's first keydown listener ran: time the
//                  key spent waiting for the main thread (work that is not the key's own)
//   key_work_ms    first keydown listener until the character is in the editor's DOM
//   key_frame_ms   character in the DOM until the frame that shows it is done
//   key_render_ms  that frame's own time on the main thread: its frame callback until
//                  the first task after it (style, layout, paint)
//   key_lost       keys whose character never reached the editor within 20 s
//   busy_share     main-thread task time over wall time during the burst (CDP
//                  Performance.getMetrics TaskDuration)
//   blocked_ms_per_s   long-animation-frame blocking time per second of the burst
//   longest_task_ms    the longest main-thread task in the burst (Long Tasks API: only
//                  tasks of 50 ms or more are reported, so 0 means none reached 50 ms)
//   commits_per_key    React commits during the burst over keys typed
//   renders_per_key    components React rendered per key, by where their DOM sits:
//                  composer, timeline, sidebar, chat (wraps the composer or timeline),
//                  app (wraps the sidebar too), other, none (no DOM of their own).
//                  Counted in a separate short burst at CPU rate 1 (the render audit
//                  walks fibers in every commit, which would add to key_ms), and
//                  reported for every rate of the scenario.
//   submit_clear_ms    Enter keydown until the frame after the editor no longer holds the text
//   submit_shown_ms    Enter keydown until the frame after the text shows outside the editor
//                  (the sent message row, or the queued or steering row); null, and counted
//                  in shown_missing, when the node it showed in is hidden or has no size
//   submit_enter_frame_ms  Enter keydown until the frame after it, whatever Enter did
//   submit_blocked     why the composer refused the send, when it did (for example no
//                  enabled provider), read from the composer
//
// Probe work per typed key, between keydown and the painted frame: one capture keydown
// listener (a timestamp and a record), one MutationObserver callback per DOM change in
// the editor that compares the end of the text node at the caret with the typed text
// (no read of the whole editor), and one requestAnimationFrame callback that queues the
// task which reads the paint time. The render audit is off during latency bursts; only
// a commit counter runs in React's commit hook.
//
// The frame callback is asked for in the keydown listener, before the page handles the
// key. Frame callbacks run in the order they were asked for, and so do the tasks they
// queue, so the probe's stamp comes before anything the page itself queues for after
// the same frame while it handles that key. A probe that asked later would count such
// work as part of the key, although the frame was already painted.

export const DEFINITIONS_NOTE =
  "See the header of scripts/studio-bench/hillclimb/typingProbe.mjs for each metric.";

/**
 * Init script, installed before switchInstrumentation: drops that script's capture
 * keydown listener (a MutationObserver, a frame callback and a timer per key, which
 * this benchmark does not read). typingProbe puts addEventListener back.
 */
export function dropSwitchKeyWatcher() {
  document.addEventListener = function (type, listener, options) {
    const capture = options === true || (typeof options === "object" && options?.capture);
    if (type === "keydown" && capture) return;
    return EventTarget.prototype.addEventListener.call(this, type, listener, options);
  };
}

/** Init script: `window.__ty`. */
export function typingProbe() {
  // Undo dropSwitchKeyWatcher before anything else registers a listener.
  if (Object.prototype.hasOwnProperty.call(document, "addEventListener"))
    delete document.addEventListener;
  const COMPOSER =
    "[data-chat-composer-form], [data-chat-composer-overlay], form:has(#project-prompt)";
  const TIMELINE = ".messages-timeline-scroll, .project-conversation";
  const SIDEBAR = ".sws-sidebar";
  const realSetTimeout = window.setTimeout.bind(window);
  const ty = {
    keys: [],
    pending: [],
    typed: "",
    target: null,
    loafs: [],
    events: [],
    longTasks: [],
    fullReads: 0,
    submit: null,
    audit: { on: false, commits: 0, renders: {}, mounts: 0, names: {} },
  };
  window.__ty = ty;

  // The first task after the frame being drawn: a user-blocking task runs before
  // message-channel and timer tasks, and before user-blocking tasks queued after it.
  const afterThisFrame = (done) => {
    const finish = () => done(performance.now());
    if (typeof scheduler !== "undefined" && typeof scheduler.postTask === "function") {
      scheduler.postTask(finish, { priority: "user-blocking" });
      return;
    }
    const channel = new MessageChannel();
    channel.port1.onmessage = finish;
    channel.port2.postMessage(0);
  };
  const afterNextPaint = (done) => requestAnimationFrame(() => afterThisFrame(done));
  const isField = (node) =>
    node instanceof HTMLTextAreaElement ||
    (node instanceof HTMLInputElement && node.type === "text");
  const isEditable = (node) => isField(node) || node?.isContentEditable === true;
  // A contenteditable shows a trailing space as a no-break space.
  const read = (node) =>
    (isField(node) ? node.value : (node?.textContent ?? "")).replaceAll("\u00a0", " ");
  // The text that ends at the caret: the field's value, or the editor's last text node
  // (typing happens at the end of the editor). Reading one text node costs the same
  // whether the editor holds 10 characters or a 6,000-character draft.
  const tailText = (target) => {
    if (isField(target)) return target.value;
    let node = target;
    while (node !== null && node.nodeType !== 3) {
      let child = node.lastChild;
      // Skip a trailing <br> and empty nodes the editor keeps after the text.
      while (child !== null && child.nodeType !== 3 && child.lastChild === null)
        child = child.previousSibling;
      node = child;
    }
    return node === null ? "" : node.data;
  };
  const endsWithTyped = (text, prefix) =>
    text.length >= prefix.length &&
    text.slice(text.length - prefix.length).replaceAll("\u00a0", " ") === prefix;

  // Keys whose character is in the editor and whose frame has not been drawn yet.
  const awaiting = [];
  let frameAsked = false;
  /** Asks once for the next frame; see the note on ordering at the top of this file. */
  const askFrame = () => {
    if (frameAsked) return;
    frameAsked = true;
    requestAnimationFrame(() => {
      frameAsked = false;
      // A key still on its way to the editor needs a later frame.
      if (ty.pending.length > 0) askFrame();
      if (awaiting.length === 0) return;
      const shown = awaiting.splice(0);
      const frameAt = performance.now();
      afterThisFrame((at) => {
        for (const record of shown) {
          record.frameAt = frameAt;
          record.painted = at;
        }
      });
    });
  };

  // One watcher per burst: a key has arrived once the editor's text ends with everything
  // typed up to it, so a redraw between two queued keys never counts for the later one.
  let observer = null;
  const check = () => {
    const pending = ty.pending;
    if (pending.length === 0 || ty.target === null) return;
    // Keys apply in order: the newest key whose text is there brings the older ones.
    const newest = (text) => {
      for (let index = pending.length - 1; index >= 0; index--)
        if (endsWithTyped(text, pending[index].prefix)) return index;
      return -1;
    };
    let last = newest(tailText(ty.target));
    // The editor split its text over several nodes: read all of it (counted, as it costs
    // more in a long draft).
    if (last < 0 && ty.target.childNodes.length > 0) {
      ty.fullReads++;
      last = newest(read(ty.target));
    }
    if (last < 0) return;
    const arrived = pending.splice(0, last + 1);
    const now = performance.now();
    for (const record of arrived) {
      record.changed = now;
      awaiting.push(record);
    }
    askFrame();
  };
  const watch = (target) => {
    if (ty.target === target) return;
    observer?.disconnect();
    ty.target?.removeEventListener("input", check, true);
    ty.target = target;
    // A field's value changes without DOM mutations; an editor's changes are mutations.
    if (isField(target)) target.addEventListener("input", check, true);
    else {
      observer = new MutationObserver(check);
      observer.observe(target, { subtree: true, childList: true, characterData: true });
    }
  };
  /** Starts a burst: forgets the text typed so far. Returns the index of its first key. */
  ty.begin = () => {
    ty.typed = "";
    ty.pending = [];
    awaiting.length = 0;
    ty.fullReads = 0;
    return ty.keys.length;
  };
  document.addEventListener(
    "keydown",
    (event) => {
      if (!event.isTrusted) return;
      const submit = ty.submit;
      if (event.key === "Enter" && submit !== null && submit.down === null) {
        submit.down = event.timeStamp;
        afterNextPaint((at) => (submit.enterPaint = at));
        return;
      }
      if (event.key.length !== 1 || event.metaKey || event.ctrlKey) return;
      const target = document.activeElement;
      ty.typed += event.key;
      const record = {
        key: event.key,
        down: event.timeStamp,
        seen: performance.now(),
        changed: null,
        frameAt: null,
        painted: null,
        tracked: isEditable(target),
        prefix: ty.typed,
      };
      ty.keys.push(record);
      if (!record.tracked) return;
      watch(target);
      ty.pending.push(record);
      askFrame();
    },
    true,
  );

  // Enter to "the text left the editor" and to "the text shows somewhere else".
  ty.armSubmit = (marker) => {
    const state = {
      down: null,
      enterPaint: null,
      cleared: null,
      clearedPaint: null,
      shown: null,
      shownPaint: null,
      where: null,
      visible: null,
    };
    ty.submit = state;
    const editor = document.activeElement;
    const outside = (node) => {
      const element = node.nodeType === 1 ? node : node.parentElement;
      return element !== null && !editor.contains(element) && element.isConnected;
    };
    const describe = (node) => {
      const element = node.nodeType === 1 ? node : node.parentElement;
      const row = element?.closest("[data-timeline-row-id], [data-testid], [class]");
      return (
        row?.getAttribute("data-timeline-row-id")?.replace(/^.*:/, "row:") ??
        row?.getAttribute("data-testid") ??
        row?.className?.toString().slice(0, 60) ??
        null
      );
    };
    const submitObserver = new MutationObserver((records) => {
      if (state.down === null) return;
      const now = performance.now();
      if (state.cleared === null && !read(editor).includes(marker)) {
        state.cleared = now;
        afterNextPaint((at) => (state.clearedPaint = at));
      }
      if (state.shown === null)
        for (const record of records) {
          const nodes = record.type === "characterData" ? [record.target] : record.addedNodes;
          for (const node of nodes)
            if ((node.textContent ?? "").includes(marker) && outside(node)) {
              state.shown = now;
              state.where = describe(node);
              const element = node.nodeType === 1 ? node : node.parentElement;
              afterNextPaint((at) => {
                state.shownPaint = at;
                // After the stamp, so the style read it forces is not timed: a match in a
                // hidden or zero-size node is not text the person sees.
                const box = element.getBoundingClientRect();
                state.visible =
                  element.isConnected &&
                  box.width > 0 &&
                  box.height > 0 &&
                  element.checkVisibility({ opacityProperty: true, visibilityProperty: true });
              });
              break;
            }
          if (state.shown !== null) break;
        }
      if (state.cleared !== null && state.shown !== null) submitObserver.disconnect();
    });
    submitObserver.observe(document.body, { subtree: true, childList: true, characterData: true });
    realSetTimeout(() => submitObserver.disconnect(), 30_000);
  };

  // Observer callbacks only keep the entries; typing-latency.mjs reads them after the burst.
  try {
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) ty.events.push(entry);
    }).observe({ type: "event", durationThreshold: 16, buffered: true });
  } catch {}
  try {
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) ty.loafs.push(entry);
    }).observe({ type: "long-animation-frame", buffered: true });
  } catch {}
  try {
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) ty.longTasks.push(entry);
    }).observe({ type: "longtask", buffered: true });
  } catch {}
  /** What the burst since `from` (performance.now()) needs from the observers. */
  ty.collect = (from) => {
    const events = ty.events
      .filter((entry) => entry.name === "keydown" && entry.startTime >= from)
      .map((entry) => ({ start: entry.startTime, duration: entry.duration }));
    const loafs = ty.loafs.filter((entry) => entry.startTime >= from);
    const tasks = ty.longTasks.filter((entry) => entry.startTime >= from);
    return {
      events,
      fullReads: ty.fullReads,
      blocking: loafs.reduce((sum, entry) => sum + entry.blockingDuration, 0),
      longestTask: tasks.reduce((max, entry) => Math.max(max, entry.duration), 0),
      loafs: loafs
        .sort((a, b) => b.duration - a.duration)
        .slice(0, 5)
        .map((entry) => ({
          start: entry.startTime,
          duration: entry.duration,
          blocking: entry.blockingDuration,
          render: entry.renderStart ? entry.startTime + entry.duration - entry.renderStart : 0,
          scripts: [...entry.scripts]
            .sort((a, b) => b.duration - a.duration)
            .slice(0, 3)
            .map((script) => ({
              invoker: script.invoker,
              type: script.invokerType,
              fn: script.sourceFunctionName,
              source: script.sourceURL.replace(/^.*\//, "").slice(0, 60),
              ms: script.duration,
              layout: script.forcedStyleAndLayoutDuration,
            })),
        })),
    };
  };

  // React commits, and with `audit.on` the components each commit rendered, by region.
  const regionCache = new WeakMap();
  const regionOf = (element) => {
    let region = regionCache.get(element);
    if (region !== undefined) return region;
    if (!element.isConnected) region = "detached";
    else if (element.closest(COMPOSER)) region = "composer";
    else if (element.closest(TIMELINE)) region = "timeline";
    else if (element.closest(SIDEBAR)) region = "sidebar";
    else if (element.querySelector(SIDEBAR)) region = "app";
    else if (element.querySelector(COMPOSER) || element.querySelector(TIMELINE)) region = "chat";
    else region = "other";
    regionCache.set(element, region);
    return region;
  };
  const hostOf = (fiber) => {
    for (let node = fiber.child; node !== null; node = node.child)
      if (node.tag === 5 && node.stateNode instanceof Element) return node.stateNode;
    return null;
  };
  // Function, class, forwardRef, memo and simple memo components.
  const isComponent = (tag) => tag === 0 || tag === 1 || tag === 11 || tag === 14 || tag === 15;
  const nameOf = (fiber) => {
    const type = fiber.type;
    const inner = type?.render ?? type?.type ?? type;
    return type?.displayName ?? inner?.displayName ?? inner?.name ?? "?";
  };
  const count = (fiber, mounted) => {
    const audit = ty.audit;
    if (mounted) audit.mounts++;
    const host = hostOf(fiber);
    const region = host === null ? "none" : regionOf(host);
    audit.renders[region] = (audit.renders[region] ?? 0) + 1;
    const key = `${region}:${nameOf(fiber)}`;
    audit.names[key] = (audit.names[key] ?? 0) + 1;
  };
  // A fiber whose child pointer equals its previous version's bailed out with its whole
  // subtree; PerformedWork (flag 1) marks a component React actually called.
  const visit = (fiber, previous) => {
    if (isComponent(fiber.tag) && (previous === null || (fiber.flags & 1) === 1))
      count(fiber, previous === null);
    if (previous !== null && fiber.child === previous.child) return;
    for (let child = fiber.child; child !== null; child = child.sibling)
      visit(child, previous === null ? null : child.alternate);
  };
  ty.resetAudit = (on) => {
    ty.audit = { on, commits: 0, renders: {}, mounts: 0, names: {} };
  };
  const hook = {
    renderers: new Map(),
    supportsFiber: true,
    inject(renderer) {
      const id = hook.renderers.size + 1;
      hook.renderers.set(id, renderer);
      return id;
    },
    onCommitFiberRoot(_id, root) {
      ty.audit.commits++;
      if (!ty.audit.on) return;
      try {
        visit(root.current, root.current.alternate);
      } catch {}
    },
    onPostCommitFiberRoot() {},
    onCommitFiberUnmount() {},
    onScheduleFiberRoot() {},
    setStrictMode() {},
    checkDCE() {},
  };
  if (window.__REACT_DEVTOOLS_GLOBAL_HOOK__ === undefined)
    window.__REACT_DEVTOOLS_GLOBAL_HOOK__ = hook;
}

/**
 * Init script for the `stored` scenario: before the app loads, fills localStorage with
 * `count` saved drafts for other threads and an edit log of the same length, in the
 * draft store's persisted format. Runs once per context (a reload keeps what the app
 * wrote since).
 */
export function seedStoredDrafts({ draftKey, editLogKey, version, environmentId, count }) {
  try {
    if (localStorage.getItem(draftKey) !== null) return;
    const words = "check the retry path and rerun the focused tests before the release ".split(" ");
    const drafts = {};
    const edits = {};
    const now = Date.now();
    for (let index = 0; index < count; index++) {
      const threadId = `bench-stored-thread-${index}`;
      // 40 to about 900 characters, the spread of real unsent drafts.
      const length = 40 + ((index * 7919) % 860);
      let prompt = "";
      for (let word = index; prompt.length < length; word++)
        prompt += words[word % words.length] + " ";
      drafts[`${environmentId}:${threadId}`] = { prompt: prompt.slice(0, length), attachments: [] };
      edits[`thread:${threadId}`] = {
        at: now - ((index * 104729) % (30 * 86_400_000)),
        empty: false,
      };
    }
    localStorage.setItem(
      draftKey,
      JSON.stringify({
        state: {
          draftsByThreadKey: drafts,
          draftThreadsByThreadKey: {},
          logicalProjectDraftThreadKeyByLogicalProjectKey: {},
        },
        version,
      }),
    );
    localStorage.setItem(editLogKey, JSON.stringify(edits));
  } catch (error) {
    window.__tyStoredSeedError = String(error?.message ?? error);
  }
}
