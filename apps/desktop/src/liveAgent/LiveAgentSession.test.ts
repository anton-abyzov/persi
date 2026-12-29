// @effect-diagnostics nodeBuiltinImport:off -- The helper's fd 3 is a Node duplex socket.
import * as NodeStream from "node:stream";

import type { LiveAgentPlanStatus } from "@specweave-studio/shared/liveAgent/planStatus";
import {
  LIVE_AGENT_CONSENT_VERSION,
  LIVE_AGENT_PROTOCOL_VERSION,
  LIVE_AGENT_SHARE_SCREEN,
  encodeHelperMessage,
  parseHelperRequest,
  type HelperEvent,
  type HelperReply,
  type HelperRequest,
  type LiveAgentCapability,
  type LiveAgentConfig,
  type LiveAgentGrant,
  type LiveAgentTurnRequest,
} from "@specweave-studio/shared/liveAgent/protocol";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

vi.mock("electron", () => ({
  app: { on: () => undefined, off: () => undefined },
  powerMonitor: { on: () => undefined, off: () => undefined },
}));

const { LiveAgentSessions, barOptionsOf } = await import("./LiveAgentSession.ts");

const terra = {
  id: "gpt-6.1-terra",
  label: "GPT-6.1 Terra",
  result: "recommended",
  note: "Fast.",
  faster: true,
  ultrafast: false,
} as const;
const sol = { ...terra, id: "gpt-6.2-sol", label: "GPT-6.2 Sol", ultrafast: true } as const;

const plan = (over: Partial<LiveAgentPlanStatus> = {}): LiveAgentPlanStatus => ({
  state: "ready",
  sentence: "Ready.",
  next: "Nothing to do.",
  action: "none",
  model: terra.id,
  effort: "low",
  version: "0.180.0",
  resetsAtMs: null,
  checkedAtMs: 1,
  tier: "faster",
  tierSaved: true,
  models: [terra, sol],
  ...over,
});

const allGranted = {
  microphone: "granted",
  speech: "granted",
  screen: "granted",
  accessibility: "granted",
  inputMonitoring: "granted",
} as const;

/** A session on a helper and a server that both answer at once, unless a test holds one back. */
function rig(capabilities: readonly LiveAgentCapability[]) {
  let config: LiveAgentConfig = {
    share: LIVE_AGENT_SHARE_SCREEN,
    version: 1,
    enabled: true,
    provider: "codex-plan",
    model: terra.id,
    baseUrl: "",
    hasKey: false,
    prices: null,
    decider: "off",
    mode: "act",
    speak: false,
    capUsd: 2,
    confirmSeconds: 8,
    shortcut: "Control+Alt+H",
    consent: {
      recipients: ["ChatGPT"],
      version: LIVE_AGENT_CONSENT_VERSION,
      share: LIVE_AGENT_SHARE_SCREEN,
    },
  };
  let status = plan();
  let issued = 0;
  let current: LiveAgentGrant | null = null;
  const received: HelperRequest[] = [];
  const answer = (request: HelperRequest): HelperReply | null => {
    const { id } = request;
    switch (request.op) {
      case "hello":
        return {
          id,
          op: "hello",
          version: LIVE_AGENT_PROTOCOL_VERSION,
          capabilities: ["capture", "elements", "input", "listen", ...capabilities],
          permissions: allGranted,
        };
      case "start":
        return { id, op: "start", started: true };
      case "listen":
        return { id, op: "listen", listening: request.on };
      case "options":
        return { id, op: "options", shown: true };
      case "showInput":
        return { id, op: "showInput", shown: true };
      case "say":
        return { id, op: "say", spoken: false, t: 1 };
      case "cancel":
        return { id, op: "cancel", stopped: true, released: true };
      case "observe":
        return {
          id,
          op: "observe",
          obs: `o${id}`,
          frame: { jpeg: "AAAA", width: 1280, height: 800 },
          t: id,
          cursor: { x: 1, y: 1 },
          app: { name: "Safari", bundleId: "com.apple.Safari", pid: 7 },
          window: null,
          focused: null,
          elements: [],
        };
      case "state":
        return null;
      default:
        return { id, op: request.op, error: "unsupported" };
    }
  };
  const socket: NodeStream.Duplex = new NodeStream.Duplex({
    read() {},
    write(chunk, _encoding, done) {
      for (const line of String(chunk).split("\n").filter(Boolean)) {
        const request = parseHelperRequest(line)!;
        received.push(request);
        const reply = answer(request);
        if (reply) socket.push(encodeHelperMessage(reply)!);
      }
      done();
    },
  });
  const server = {
    getConfig: vi.fn(async () => ({ ok: true, value: config }) as const),
    status: vi.fn(
      async () =>
        ({
          ok: true,
          value: {
            enabled: true,
            ready: true,
            provider: config.provider,
            model: config.model,
            mode: "act",
            decider: "off",
            recipients: ["ChatGPT"],
            spentUsd: 0,
            capUsd: 2,
            ...(current ? { session: current.session } : {}),
          },
        }) as const,
    ),
    startSession: vi.fn(async (_mode: string, _signal?: AbortSignal, _previous?: string) => {
      issued += 1;
      current = {
        session: `session-${issued}`.padEnd(32, "0"),
        mode: "act",
        provider: config.provider,
        model: config.model,
        decider: "off",
        recipients: ["ChatGPT"],
        capUsd: 2,
        expiresAtMs: performance.timeOrigin + performance.now() + 60_000,
        configVersion: config.version,
        share: config.share,
        grid: false,
      };
      return { ok: true, value: current } as const;
    }),
    endSession: vi.fn(async () => ({ ok: true, value: { ended: true } }) as const),
    planStatus: vi.fn(async () => ({ ok: true, value: status }) as const),
    planChoose: vi.fn(async (choice: { model?: string; tier?: "standard" | "faster" }) => {
      status = { ...status, ...choice };
      if (choice.model !== undefined) {
        // As the server does: the version moves, the consent stays, and the old grant is over.
        config = { ...config, model: choice.model, version: config.version + 1 };
        current = null;
      }
      return { ok: true, value: status } as const;
    }),
    turn: vi.fn(async (_request: LiveAgentTurnRequest) => ({
      ok: true,
      end: { reason: "stop" },
    })),
    decide: vi.fn(async () => null),
    handoff: vi.fn(),
    handoffStatus: vi.fn(),
  };
  const notify = vi.fn();
  const openSettings = vi.fn(async () => undefined);
  let closed = () => {};
  const sessions = new LiveAgentSessions({
    host: { platform: "darwin", isPackaged: true, resourcesPath: "/R", rootDir: "/d" },
    server: server as never,
    notify,
    openSettings,
    record: () => undefined,
    open: async (_host, agent) => {
      closed = agent.closed;
      agent.attach(socket);
    },
  });
  const ops = (op: HelperRequest["op"]) => received.filter((request) => request.op === op);
  const chip = () => ops("options").at(-1);
  const start = async () => {
    expect(await sessions.start()).toMatchObject({ ok: true });
    expect(await sessions.panelError()).toBeNull();
  };
  return {
    sessions,
    server,
    notify,
    openSettings,
    ops,
    chip,
    start,
    send: (...events: HelperEvent[]) =>
      socket.push(events.map((event) => encodeHelperMessage(event)).join("")),
    stop: () => {
      sessions.stop();
      closed();
    },
  };
}

describe("the bar's model and speed", () => {
  let open: ReturnType<typeof rig> | null = null;
  const session = async (capabilities: readonly LiveAgentCapability[] = ["barOptions"]) => {
    open = rig(capabilities);
    await open.start();
    return open;
  };
  afterEach(() => {
    open?.stop();
    open = null;
  });

  it("offers only the speeds a model has, and names the one that runs", () => {
    const config = { provider: "codex-plan", model: terra.id } as const;
    const stepped = barOptionsOf(config, plan({ tier: "ultrafast" }))!;
    expect(stepped.speed).toBe("Faster");
    expect(stepped.speeds).toEqual([
      { id: "standard", label: "Standard", on: false },
      { id: "faster", label: "Faster", on: true },
    ]);
    expect(stepped.models.map(({ id, on }) => [id, on])).toEqual([
      [terra.id, true],
      [sol.id, false],
    ]);
    const full = barOptionsOf({ ...config, model: sol.id }, plan({ tier: "ultrafast" }))!;
    expect(full.speeds.at(-1)).toEqual({ id: "ultrafast", label: "Ultrafast", on: true });
    // Another provider, or a plan that was not checked: the name alone, nothing to choose.
    expect(barOptionsOf({ provider: "anthropic", model: "claude-opus-5-5" }, plan())).toEqual({
      model: "claude-opus-5-5",
      models: [],
      speeds: [],
    });
    expect(barOptionsOf(config, null)?.models).toEqual([]);
  });

  it("goes on with a new grant on a picked model, and keeps what was typed meanwhile", async () => {
    const r = await session();
    await vi.waitFor(() => expect(r.chip()).toMatchObject({ model: terra.label, speed: "Faster" }));
    const saving = Promise.withResolvers<void>();
    const save = r.server.planChoose.getMockImplementation()!;
    r.server.planChoose.mockImplementationOnce(async (choice) => {
      await saving.promise;
      return save(choice);
    });
    r.send(
      { event: "choose", kind: "model", choice: sol.id },
      { event: "typed", text: "describe the current document" },
    );
    await vi.waitFor(() => expect(r.server.planChoose).toHaveBeenCalledWith({ model: sol.id }));
    expect(r.server.turn).not.toHaveBeenCalled();
    saving.resolve();
    await vi.waitFor(() => expect(r.server.turn).toHaveBeenCalled());
    // The old grant is over, so the new one names none, and the request runs on the new one.
    expect(r.server.startSession.mock.calls.map((call) => call[2])).toEqual([undefined, undefined]);
    expect(r.server.turn.mock.calls[0]![0].session).toBe("session-2".padEnd(32, "0"));
    await vi.waitFor(() => expect(r.chip()).toMatchObject({ model: sol.label }));
    expect(r.sessions.running).toBe(true);
    expect(r.notify).not.toHaveBeenCalled();
  });

  it("lets the running request finish before the model changes", async () => {
    const r = await session();
    await vi.waitFor(() => expect(r.chip()).toBeDefined());
    const answer = Promise.withResolvers<void>();
    r.server.turn.mockImplementationOnce(async () => {
      await answer.promise;
      return { ok: true, end: { reason: "stop" } };
    });
    r.send({ event: "typed", text: "describe the current document" });
    await vi.waitFor(() => expect(r.server.turn).toHaveBeenCalled());
    r.send(
      { event: "choose", kind: "model", choice: sol.id },
      { event: "choose", kind: "speed", choice: "standard" },
    );
    // The speed applies at once; the model, picked before it, waits for the request to end.
    await vi.waitFor(() => expect(r.chip()).toMatchObject({ speed: "Standard" }));
    expect(r.server.planChoose.mock.calls).toEqual([[{ tier: "standard" }]]);
    answer.resolve();
    await vi.waitFor(() => expect(r.server.planChoose).toHaveBeenCalledWith({ model: sol.id }));
    await vi.waitFor(() => expect(r.chip()).toMatchObject({ model: sol.label }));
    expect(r.sessions.running).toBe(true);
  });

  it("goes on after the person asked for another model in words", async () => {
    const astra = { ...terra, id: "gpt-6.3-astra", label: "GPT-6.3 Astra" };
    const r = rig(["barOptions"]);
    open = r;
    r.server.planStatus.mockImplementation(
      async () =>
        ({
          ok: true,
          value: plan({ model: current(), models: [terra, astra] }),
        }) as const,
    );
    const current = () => r.server.planChoose.mock.calls.at(-1)?.[0].model ?? astra.id;
    await r.server.planChoose({ model: astra.id });
    r.server.planChoose.mockClear();
    await r.start();
    r.send({ event: "typed", text: "use the fastest model" });
    await vi.waitFor(() => expect(r.server.planChoose).toHaveBeenCalledWith({ model: terra.id }));
    await vi.waitFor(() => expect(r.server.startSession).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(r.chip()).toMatchObject({ model: terra.label }));
    expect(r.sessions.running).toBe(true);
    // The next request runs, also when it comes while the answer is still being said.
    r.send({ event: "typed", text: "who are you" });
    await vi.waitFor(() => expect(r.server.startSession).toHaveBeenCalledTimes(2));
    expect(r.sessions.running).toBe(true);
    expect(r.notify).not.toHaveBeenCalled();
  });

  it("shows a speed asked for in words", async () => {
    const r = await session();
    await vi.waitFor(() => expect(r.chip()).toBeDefined());
    r.send({ event: "typed", text: "use standard" });
    await vi.waitFor(() => expect(r.chip()).toMatchObject({ speed: "Standard" }));
    expect(r.server.startSession).toHaveBeenCalledOnce();
  });

  it("changes the speed without a new grant", async () => {
    const r = await session();
    await vi.waitFor(() => expect(r.chip()).toBeDefined());
    r.send({ event: "choose", kind: "speed", choice: "standard" });
    await vi.waitFor(() => expect(r.chip()).toMatchObject({ speed: "Standard" }));
    expect(r.server.planChoose).toHaveBeenCalledExactlyOnceWith({ tier: "standard" });
    expect(r.server.startSession).toHaveBeenCalledOnce();
  });

  it("refuses a choice that the bar was not given", async () => {
    const r = await session();
    await vi.waitFor(() => expect(r.chip()).toBeDefined());
    r.send(
      { event: "choose", kind: "model", choice: "gpt-6-luna" },
      { event: "choose", kind: "speed", choice: "ultrafast" },
      { event: "choose", kind: "speed", choice: sol.id },
      { event: "openSettings" },
    );
    await vi.waitFor(() => expect(r.openSettings).toHaveBeenCalledOnce());
    expect(r.server.planChoose).not.toHaveBeenCalled();
    expect(r.sessions.running).toBe(true);
  });

  it("asks an older helper for nothing and takes no pick from it", async () => {
    const r = await session([]);
    r.send(
      { event: "choose", kind: "model", choice: sol.id },
      { event: "openSettings" },
      { event: "typed", text: "describe the current document" },
    );
    await vi.waitFor(() => expect(r.server.turn).toHaveBeenCalled());
    expect(r.ops("options")).toEqual([]);
    expect(r.server.planChoose).not.toHaveBeenCalled();
    expect(r.openSettings).not.toHaveBeenCalled();
    expect(await r.sessions.openForTyping()).toBe(false);
  });

  it("opens the field with the keyboard for typing, never over speech", async () => {
    const r = await session(["showInput"]);
    expect(await r.sessions.openForTyping()).toBe(true);
    expect(r.ops("showInput")).toMatchObject([{ hold: false }]);
    await r.sessions.listen(true);
    expect(await r.sessions.openForTyping()).toBe(false);
    expect(r.ops("showInput")).toHaveLength(1);
  });
});
