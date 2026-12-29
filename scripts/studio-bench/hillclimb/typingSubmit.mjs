// Enter-to-sent timing for typing-latency.mjs --submit. The seeded fixture disables every
// provider, so the harness adds an offline ACP stub (benchAcpAgent.mjs) as a local
// provider instance, signs it in, and creates two threads on it in the first seeded
// project: one stays idle (Enter sends); each running send gets a thread of its own with
// a turn the stub holds open (Enter queues or steers). No provider account and no network.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { sleep } from "./lib.mjs";

const here = NodePath.dirname(NodeURL.fileURLToPath(import.meta.url));
export const STUB_INSTANCE_ID = "bench-stub";
export const STUB_MODEL = "bench-stub-1";
// A prompt with this word keeps its turn running in the stub.
const HOLD_WORD = "benchholdturn";
const STUB_SELECTION = { instanceId: STUB_INSTANCE_ID, model: STUB_MODEL };

/**
 * Adds the stub provider instance to the copied state's settings before the server
 * starts. The agent runs under `nodePath`, the Node that runs the server.
 */
export function addStubProvider(baseDir, nodePath) {
  const file = NodePath.join(baseDir, "userdata", "settings.json");
  const settings = JSON.parse(NodeFS.readFileSync(file, "utf8"));
  settings.providerInstances = {
    ...settings.providerInstances,
    [STUB_INSTANCE_ID]: {
      driver: "acpRegistry",
      displayName: "Bench stub",
      enabled: true,
      config: {
        source: "local",
        agentId: "",
        commandPath: nodePath,
        commandArgs: [NodePath.join(here, "benchAcpAgent.mjs"), "--hold", HOLD_WORD],
      },
    },
  };
  NodeFS.writeFileSync(file, JSON.stringify(settings));
}

/** Effect RPC calls (JSON) over the page's cookie-signed /ws; one Exit per call. */
async function rpc(page, calls, { appVersion, waitMs = 30_000 }) {
  return page.evaluate(
    async ({ calls, waitMs, appVersion }) => {
      const ws = new WebSocket(
        `${location.origin.replace("http", "ws")}/ws?clientSurface=web&clientAppVersion=${encodeURIComponent(appVersion)}&clientDeviceType=desktop&connectionMethod=direct&orchestrationProtocol=2`,
      );
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("websocket did not open in 15 s")), 15_000);
        ws.addEventListener("open", () => (clearTimeout(timer), resolve()), { once: true });
        ws.addEventListener("error", () => reject(new Error("websocket error")), { once: true });
      });
      const out = {};
      ws.addEventListener("message", (event) => {
        const message = JSON.parse(String(event.data));
        if (message._tag === "Exit") out[message.requestId] = message.exit;
        else if (message._tag === "Ping") ws.send(JSON.stringify({ _tag: "Pong" }));
      });
      calls.forEach((call, index) =>
        ws.send(
          JSON.stringify({
            _tag: "Request",
            id: String(index + 1),
            tag: call.tag,
            payload: call.payload,
            headers: [],
          }),
        ),
      );
      const start = Date.now();
      while (Object.keys(out).length < calls.length && Date.now() - start < waitMs)
        await new Promise((resolve) => setTimeout(resolve, 100));
      ws.close();
      return calls.map((_, index) => out[String(index + 1)] ?? { _tag: "Timeout" });
    },
    { calls, waitMs, appVersion },
  );
}

async function rpcOne(page, appVersion, tag, payload) {
  const [exit] = await rpc(page, [{ tag, payload }], { appVersion });
  if (exit?._tag !== "Success") throw new Error(`${tag}: ${JSON.stringify(exit).slice(0, 400)}`);
  return exit.value;
}

/** Polls the server's provider list until `accept(entry)` holds, or throws after `ms`. */
async function waitProvider(page, appVersion, accept, what, ms = 60_000) {
  const until = Date.now() + ms;
  let last = null;
  while (Date.now() < until) {
    const config = await rpcOne(page, appVersion, "server.getConfig", {});
    last = (config.providers ?? []).find((entry) => entry.instanceId === STUB_INSTANCE_ID) ?? null;
    if (last && accept(last)) return last;
    await sleep(1_000);
  }
  const seen = last && {
    status: last.status,
    enabled: last.enabled,
    message: last.message,
    auth: last.auth,
    models: (last.models ?? []).map((model) => model.slug),
  };
  throw new Error(`stub provider not ${what} in ${ms / 1000} s: ${JSON.stringify(seen)}`);
}

/**
 * Signs the stub in and creates the idle thread. Returns its id, the environment id
 * (thread URLs are /<environmentId>/<threadId>) and `create(kind)`, which makes another
 * stub thread.
 */
export async function prepareStub(page, origin, { projectId, tag }) {
  const descriptor = await (
    await fetch(`${origin}/.well-known/studio/environment`, { signal: AbortSignal.timeout(10_000) })
  ).json();
  const appVersion = descriptor.serverVersion ?? "";
  await waitProvider(
    page,
    appVersion,
    (entry) =>
      (entry.status === "ready" || entry.status === "warning") &&
      (entry.models ?? []).some((model) => model.slug === STUB_MODEL),
    "ready",
  );
  await rpcOne(page, appVersion, "provider.auth.start", {
    instanceId: STUB_INSTANCE_ID,
    methodId: "bench-sign-in",
  });
  await waitProvider(
    page,
    appVersion,
    (entry) => entry.auth?.status === "authenticated",
    "signed in",
  );
  const create = async (kind) => {
    const threadId = `bench-submit-${kind}-${tag}`;
    await rpcOne(page, appVersion, "orchestration.dispatchCommand", {
      type: "thread.create",
      createdBy: "user",
      creationSource: "web",
      commandId: `bench-submit-create-${kind}-${tag}`,
      threadId,
      projectId,
      title: `Bench submit ${kind}`,
      modelSelection: STUB_SELECTION,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
    });
    return threadId;
  };
  return { environmentId: descriptor.environmentId, idle: await create("idle"), create };
}

/**
 * Why the focused composer would refuse a send, or null. The composer swaps its model
 * picker for "Open provider settings" or "No provider available" when no enabled
 * provider can take the message, and its submit handler then returns before sending.
 */
export function sendBlock(page) {
  return page.evaluate(() => {
    const form = document.activeElement?.closest?.("form");
    if (!form) return "the editor is in no form";
    const gates = new Set(["Open provider settings", "No provider available"]);
    const gate = [...form.querySelectorAll("button")]
      .map((button) => button.textContent.trim())
      .find((label) => gates.has(label));
    return gate ? `no enabled provider (the composer shows "${gate}")` : null;
  });
}

/** Waits until the focused editor's text holds `marker` (keys can lag at high CPU rates). */
async function waitTyped(page, marker) {
  await page
    .waitForFunction(
      (marker) =>
        (document.activeElement?.textContent ?? "").replaceAll("\u00a0", " ").includes(marker),
      marker,
      { timeout: 15_000, polling: 50 },
    )
    .catch(() => {});
}

/**
 * Enter in the composer: until the text leaves the editor and until it shows somewhere
 * else (the sent row, or the queued or steering row). A refused send is reported as
 * `blocked` with nulls for both, and Enter's own frame time. With `cdp` and `rate`, the
 * CPU is slowed from 1.5 s before typing the marker until both frames are in.
 */
export async function measureSubmit(page, marker, { clearEditor, cdp = null, rate = 1 }) {
  if (cdp) {
    await cdp.send("Emulation.setCPUThrottlingRate", { rate });
    await sleep(1_500);
  }
  try {
    await page.keyboard.type(marker, { delay: 15 });
    await waitTyped(page, marker);
    await sleep(400);
    const blocked = await sendBlock(page);
    await page.evaluate((marker) => window.__ty.armSubmit(marker), marker);
    await page.keyboard.press("Enter");
    await page
      .waitForFunction(
        () => {
          const state = window.__ty.submit;
          return state.clearedPaint !== null && state.shownPaint !== null;
        },
        null,
        // A refused send changes nothing: 3 s show that it stayed refused.
        { timeout: blocked ? 3_000 : 15_000, polling: 50 },
      )
      .catch(() => {});
    const state = await page.evaluate(() => window.__ty.submit);
    const since = (at) => (at === null || state.down === null ? null : at - state.down);
    const result = {
      rate,
      clear_ms: since(state.clearedPaint),
      // Text that landed only in a hidden node never showed to the person.
      shown_ms: state.visible === false ? null : since(state.shownPaint),
      shown_hidden: state.visible === false,
      enter_frame_ms: since(state.enterPaint),
      blocked: state.clearedPaint === null && state.shownPaint === null ? blocked : null,
      where: state.where,
    };
    // A refused send leaves the text in the editor.
    if (state.clearedPaint === null) await clearEditor(page);
    return result;
  } finally {
    if (cdp) await cdp.send("Emulation.setCPUThrottlingRate", { rate: 1 });
  }
}

/** Opens a stub thread by URL and leaves the caret in its composer once it can send. */
async function openStubThread(page, origin, environmentId, threadId, focusComposer) {
  await page.goto(
    `${origin}/${encodeURIComponent(environmentId)}/${encodeURIComponent(threadId)}`,
    {
      waitUntil: "domcontentloaded",
      timeout: 120_000,
    },
  );
  await page.getByTestId("composer-editor").first().waitFor({ timeout: 60_000 });
  await sleep(1_500);
  await focusComposer(page);
}

/**
 * Both cases at every rate, `repeats` times each, on fresh stub threads. Each running
 * send has a running thread of its own: the queue strip shows only its first message
 * (later ones sit in its collapsed list), so a second queued send would never show.
 * Returns {idle: [...], running: [...], running_state, warm_up} with one measureSubmit
 * result per send, how the running turn was confirmed and the unmeasured first send.
 * With `shotDir`, saves a screenshot of each thread after its sends.
 */
export async function measureSubmits({
  page,
  cdp,
  origin,
  projectId,
  tag,
  rates,
  repeats = 1,
  focusComposer,
  clearEditor,
  shotDir = null,
}) {
  const stub = await prepareStub(page, origin, { projectId, tag });
  const out = { idle: [], running: [], running_state: null, warm_up: null };
  const shot = async (name) => {
    if (shotDir) await page.screenshot({ path: NodePath.join(shotDir, `${tag}-${name}.png`) });
  };
  // The stub answers at once; let the reply land before the next send.
  const replied = async () => {
    await page
      .waitForFunction(
        () => !document.querySelector('form button[aria-label="Stop generation"]'),
        null,
        { timeout: 15_000, polling: 100 },
      )
      .catch(() => {});
    await sleep(1_000);
  };
  await openStubThread(page, origin, stub.environmentId, stub.idle, focusComposer);
  // One unmeasured send first: the first message of an empty thread also mounts its
  // timeline, which a send in a thread that already has messages does not.
  out.warm_up = await measureSubmit(page, `bench warm up ${tag}`, { clearEditor });
  await replied();
  for (let round = 0; round < repeats; round++)
    for (const rate of rates) {
      out.idle.push(
        await measureSubmit(page, `bench send ${tag} ${round} at ${rate}x`, {
          clearEditor,
          cdp,
          rate,
        }),
      );
      await replied();
    }
  await shot("idle");
  for (let round = 0; round < repeats; round++)
    for (const rate of rates) {
      const threadId = await stub.create(`running-${round}-${rate}x`);
      await openStubThread(page, origin, stub.environmentId, threadId, focusComposer);
      // The first message starts a turn the stub never finishes.
      await page.keyboard.type(`${HOLD_WORD} start the running turn`, { delay: 10 });
      await sleep(300);
      await page.keyboard.press("Enter");
      const running = await page
        .waitForFunction(
          () => document.querySelector('form button[aria-label="Stop generation"]') !== null,
          null,
          { timeout: 30_000, polling: 100 },
        )
        .then(() => true)
        .catch(() => false);
      // The first state that is not running names the run's state.
      if (out.running_state === null || out.running_state.startsWith("running"))
        out.running_state = running
          ? "running (the composer shows Stop generation)"
          : `no running turn seen in 30 s (round ${round}, ${rate}x)`;
      await sleep(1_000);
      out.running.push(
        await measureSubmit(page, `bench queue ${tag} ${round} at ${rate}x`, {
          clearEditor,
          cdp,
          rate,
        }),
      );
      await sleep(1_000);
    }
  await shot("running");
  return out;
}
