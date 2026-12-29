// @effect-diagnostics nodeBuiltinImport:off globalTimers:off globalDate:off -- A pair of streams stands in for the socket.
/**
 * 2018: Settings on Linux says what is true of the screen service, passes choices on and never
 * keeps the page waiting for a service that does not answer.
 */
import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import * as NodeStream from "node:stream";

import type { ScreenShareLocalState } from "@specweave-studio/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { DesktopLineReader } from "./desktopSocket.ts";
import type { Fields } from "./linkFields.ts";
import {
  ScreenShareSettingsClient,
  type ServiceSwitch,
  type ServiceSwitchResult,
} from "./settingsClient.ts";
import {
  runServiceSwitch,
  SCREEN_BROKER_PATH,
  startAgent,
  type SpawnSwitch,
} from "./settingsClient.system.ts";

const THUMB = "abcDEF123";
const CONFIG = JSON.stringify({ v: 1, uid: 1000, user: "alex" });
const SERVICE_STATE: ScreenShareLocalState = {
  supported: true,
  enabled: true,
  link: "attached",
  screenRecording: true,
  storeHealthy: true,
  storeWritable: true,
  grants: [],
  audit: [],
  active: null,
};

describe("Settings on Linux", () => {
  let installed: boolean;
  let config: string | null;
  let answering: boolean;
  /** What the stand-in service does with a message; the default answers `get`. */
  let onMessage: (message: Fields, link: NodeStream.Duplex) => void;
  let heard: Array<Fields>;
  let opened: number;
  let link: NodeStream.Duplex | undefined;
  let near: NodeStream.Duplex | undefined;
  let state: ScreenShareLocalState;
  let switches: Array<ServiceSwitch>;
  let switchAnswer: (change: ServiceSwitch) => ServiceSwitchResult;
  let sudoAsked: number;
  let agents: number;
  let client: ScreenShareSettingsClient;

  const say = (to: NodeStream.Duplex, next = state) =>
    to.write(`${JSON.stringify({ t: "state", state: next })}\n`);
  const sent = () => heard.map((message) => message.t);

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    installed = true;
    config = CONFIG;
    answering = true;
    heard = [];
    opened = 0;
    link = undefined;
    state = SERVICE_STATE;
    switches = [];
    switchAnswer = () => "done";
    sudoAsked = 0;
    agents = 0;
    onMessage = (message, to) => {
      if (message.t === "get") say(to);
    };
    client = new ScreenShareSettingsClient({
      installed: () => installed,
      readConfig: () => config,
      uid: 1000,
      open: () => {
        opened += 1;
        const [ours, far] = NodeStream.duplexPair();
        near = ours;
        far.on("error", () => undefined);
        if (!answering) {
          setImmediate(() => ours.destroy(new Error("ECONNREFUSED")));
          return ours;
        }
        link = far;
        const reader = new DesktopLineReader();
        far.on("data", (chunk: Buffer) =>
          reader.push(chunk, (message) => {
            heard.push(message);
            onMessage(message, far);
          }),
        );
        return ours;
      },
      runSwitch: (change) => {
        switches.push(change);
        return Promise.resolve(switchAnswer(change));
      },
      startAgent: () => {
        agents += 1;
      },
      passwordlessSudo: () => {
        sudoAsked += 1;
        return Promise.resolve(true);
      },
      now: () => Date.now(),
      after: (ms, run) => {
        const timer = setTimeout(run, ms);
        return () => clearTimeout(timer);
      },
    });
  });
  afterEach(() => {
    client.dispose();
    vi.useRealTimers();
  });

  it("says why the service cannot be used, without connecting", async () => {
    config = JSON.stringify({ v: 1, uid: 1001, user: "sam" });
    expect(await client.getState()).toMatchObject({ enabled: false, systemService: "other_user" });
    config = null;
    expect(await client.getState()).toMatchObject({ supported: true, systemService: "off" });
    installed = false;
    expect(await client.getState()).toMatchObject({
      supported: false,
      systemService: "not_installed",
    });
    expect(opened).toBe(0);
  });

  it("shows the service's own state, and asks about sudo once", async () => {
    await client.getState();
    expect(await client.getState()).toMatchObject({
      link: "attached",
      platform: "linux",
      systemService: "on",
      passwordlessSudo: true,
    });
    expect(sent()).toEqual(["hello", "get", "get"]);
    expect(sudoAsked).toBe(1);
  });

  it("tries a service that does not answer less and less often, and finds it again", async () => {
    answering = false;
    for (let second = 0; second < 120; second += 1) {
      expect((await client.getState()).systemService).toBe("not_answering");
      vi.advanceTimersByTime(1_000);
    }
    expect(opened).toBeGreaterThan(4);
    expect(opened).toBeLessThan(10);
    answering = true;
    vi.advanceTimersByTime(30_000);
    expect((await client.getState()).systemService).toBe("on");
  });

  it("does not wait for a service that took the connection and says nothing", async () => {
    onMessage = () => undefined;
    const reading = client.getState();
    await vi.advanceTimersByTimeAsync(2_000);
    expect((await reading).systemService).toBe("not_answering");
  });

  it("closes the connection when Settings has not asked for a while", async () => {
    await client.getState();
    await vi.advanceTimersByTimeAsync(59_000);
    expect(near?.destroyed).toBe(false);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(near?.destroyed).toBe(true);
    expect((await client.getState()).systemService).toBe("on");
    expect(opened).toBe(2);
  });

  it("waits for the person's answer, and lets the page read meanwhile", async () => {
    const asked = new Promise<NodeStream.Duplex>((resolve) => {
      onMessage = (message, to) => {
        if (message.t === "get") say(to);
        if (message.t === "set_login") resolve(to);
      };
    });
    let done = false;
    const setting = client.setLogin(THUMB, true).finally(() => {
      done = true;
    });
    const to = await asked;
    expect((await client.getState()).loginGrants).toBeUndefined();
    expect(done).toBe(false);
    const grant = { thumbprint: THUMB, grantedAt: "2026-12-24", lastUsedAt: "2026-12-24" };
    say(to, { ...state, loginGrants: [grant] });
    expect((await setting).loginGrants).toEqual([grant]);
    expect(heard.at(-1)).toEqual({ t: "set_login", thumbprint: THUMB, on: true });
  });

  it("turns on through the system's dialog only, and then hears the service", async () => {
    config = null;
    switchAnswer = () => "cancelled";
    expect(await client.setEnabled(true)).toMatchObject({
      enabled: false,
      systemService: "off",
      serviceProblem: "cancelled",
    });
    expect(agents).toBe(0);
    switchAnswer = () => {
      config = CONFIG;
      return "done";
    };
    const on = await client.setEnabled(true);
    expect(on).toMatchObject({ enabled: true, systemService: "on" });
    expect(on.serviceProblem).toBeUndefined();
    expect(switches).toEqual(["enable", "enable"]);
    expect(agents).toBe(1);
  });

  it("turns off through the service, and through the system when it does not answer", async () => {
    onMessage = (message, to) => {
      if (message.t === "get") say(to);
      // It ends the session first, says so, and stops. Its file may outlive it for a moment.
      if (message.t === "off") {
        say(to);
        setImmediate(() => to.end());
      }
    };
    expect(await client.setEnabled(false)).toMatchObject({ enabled: false, systemService: "off" });
    expect(switches).toEqual([]);

    // Someone turned it on again from a terminal.
    vi.advanceTimersByTime(30_000);
    expect((await client.getState()).systemService).toBe("on");
    answering = false;
    link?.end();
    await new Promise<void>((resolve) => setImmediate(() => setImmediate(resolve)));
    expect(await client.setEnabled(false)).toMatchObject({ enabled: false, systemService: "off" });
    expect(switches).toEqual(["disable"]);
  });
});

describe("turning the service on or off through pkexec", () => {
  const start = (change: ServiceSwitch) => {
    const child = Object.assign(new NodeEvents.EventEmitter(), {
      stderr: new NodeEvents.EventEmitter() as never,
      kill: () => false,
    });
    const spawned: Array<unknown> = [];
    const spawn = ((file, args) => {
      spawned.push([file, ...args]);
      return child as never;
    }) satisfies SpawnSwitch;
    const notes: Array<string> = [];
    return { child, spawned, notes, result: runServiceSwitch(change, (n) => notes.push(n), spawn) };
  };

  it("runs one fixed command and tells a cancel from a refusal and a failure", async () => {
    const enable = start("enable");
    expect(enable.spawned).toEqual([
      ["/usr/bin/pkexec", "--disable-internal-agent", SCREEN_BROKER_PATH, "enable"],
    ]);
    enable.child.emit("close", 0);
    expect(await enable.result).toBe("done");
    for (const [code, result] of [
      [126, "cancelled"],
      [127, "not_allowed"],
      [1, "failed"],
      [null, "failed"],
    ] as const) {
      const run = start("disable");
      run.child.emit("close", code);
      expect(await run.result).toBe(result);
      expect(run.notes).toHaveLength(1);
    }
    const missing = start("enable");
    missing.child.emit("error", new Error("spawn ENOENT"));
    expect(await missing.result).toBe("failed");
  });

  it("stops waiting for a dialog nobody answers", async () => {
    vi.useFakeTimers();
    try {
      const run = start("enable");
      vi.advanceTimersByTime(5 * 60_000);
      expect(await run.result).toBe("failed");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("starting the session agent from Settings", () => {
  it("starts it as the sign-in does, with the app's own path, and says when it failed", () => {
    const child = Object.assign(new NodeEvents.EventEmitter(), { unref: () => {} });
    const spawned: Array<ReadonlyArray<string>> = [];
    const notes: Array<string> = [];
    startAgent(
      (note) => notes.push(note),
      (file, args) => {
        spawned.push([file, ...args]);
        return child as never;
      },
    );
    const autostart = NodeFS.readFileSync(
      new URL("../../../resources/linux/screen/persi-screen-agent.desktop", import.meta.url),
      "utf8",
    );
    const atSignIn = /^Exec=(\S+) (\S+) "@APP_DIR@\/@APP_EXECUTABLE@"$/m.exec(autostart);
    expect(spawned).toEqual([[atSignIn?.[1], atSignIn?.[2], process.execPath]]);
    child.emit("exit", 0);
    expect(notes).toEqual([]);
    child.emit("exit", 2);
    expect(notes).toEqual(["The session agent ended: exit 2."]);
  });
});
