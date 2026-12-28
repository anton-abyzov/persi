// @effect-diagnostics nodeBuiltinImport:off -- Fake JSONL helper script in temp dir for start-handler integration tests.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { it } from "@effect/vitest";
import type {
  DesktopJarvis2Event,
  DesktopJarvis2Result,
  SystemSettingsPane,
} from "@specweave-studio/contracts";
import { HostProcessEnvironment, HostProcessPlatform } from "@specweave-studio/shared/hostProcess";
import { JARVIS2_DEFAULT_CONFIG } from "@specweave-studio/shared/jarvis2/protocol";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import { afterEach, describe, expect, vi } from "vite-plus/test";

const emittedEvents = vi.hoisted(() => [] as Array<DesktopJarvis2Event>);
const localPlaceOverride = vi.hoisted(() => ({
  value: null as { readonly httpBaseUrl: URL; readonly proof: string } | null,
}));

const powerState = vi.hoisted(() => ({
  idle: "active" as string,
  listeners: new Map<string, Array<() => void>>(),
}));

vi.mock("electron", () => ({
  powerMonitor: {
    getSystemIdleState: () => powerState.idle,
    on: (name: string, listener: () => void) => {
      powerState.listeners.set(name, [...(powerState.listeners.get(name) ?? []), listener]);
    },
    removeListener: (name: string, listener: () => void) => {
      powerState.listeners.set(
        name,
        (powerState.listeners.get(name) ?? []).filter((l) => l !== listener),
      );
    },
  },
  BrowserWindow: {
    getAllWindows: () => [
      {
        isDestroyed: () => false,
        webContents: {
          isDestroyed: () => false,
          send: (_channel: string, payload: DesktopJarvis2Event) => {
            emittedEvents.push(payload);
          },
        },
      },
    ],
  },
  shell: {},
  clipboard: {},
}));

vi.mock("../app/DesktopLooseFileGrant.ts", async () => {
  const E = await import("effect/Effect");
  return {
    makeLocalPlace: E.succeed(E.sync(() => localPlaceOverride.value)),
  };
});

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopLocalEnvironmentAuth from "../backend/DesktopLocalEnvironmentAuth.ts";
import * as ElectronShell from "../electron/ElectronShell.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as DesktopIpc from "../ipc/DesktopIpc.ts";
import * as IpcChannels from "../ipc/channels.ts";
import * as DesktopJarvis2 from "./Jarvis2DesktopService.ts";
import { liveControlGate } from "../window/liveControlGate.ts";
import { Jarvis2NativeProcess } from "./Jarvis2NativeProcess.ts";

type FakeHelperMode = "grant" | "hang_auth" | "timeout_auth" | "crash_auth" | "crash_listen" | "takeover_listen";

const appMainFrame = { frame: "app-main" };
/** The main frame of Persi's own app window, the only sender Jarvis 2 channels answer. */
const appWindowEvent = { sender: { id: 1 }, senderFrame: appMainFrame };
const fakeAppWindow = {
  isDestroyed: () => false,
  webContents: {
    id: 1,
    mainFrame: appMainFrame,
    isDestroyed: () => false,
    send: (_channel: string, payload: DesktopJarvis2Event) => {
      emittedEvents.push(payload);
    },
  },
};

interface Harness {
  readonly call: (
    channel: string,
    raw?: unknown,
    event?: unknown,
  ) => Effect.Effect<DesktopJarvis2Result>;
  readonly sentOps: Array<string>;
  readonly openedPanes: Array<SystemSettingsPane>;
  readonly onVoicePromptSent: Deferred.Deferred<void>;
}

afterEach(() => {
  localPlaceOverride.value = null;
  powerState.idle = "active";
  powerState.listeners.clear();
  vi.restoreAllMocks();
});

function createFakeHelperBinary(dir: string, mode: FakeHelperMode): string {
  const binPath = NodePath.join(dir, "fake-jarvis2-helper");
  const script = `#!/usr/bin/env node
const readline = require("node:readline");
const mode = ${JSON.stringify(mode)};
let mic = "not_determined";
let speech = "not_determined";
const emit = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const req = JSON.parse(trimmed);
  if (req.op === "permissions") {
    emit({
      event: "response",
      id: req.id,
      ok: true,
      detail: "permissions",
      permissions: { accessibility: "denied", screenRecording: "denied", microphone: mic, speechRecognition: speech },
    });
    return;
  }
  if (req.op === "request_voice_permissions") {
    if (mode === "hang_auth") {
      return;
    }
    if (mode === "crash_auth") {
      process.exit(1);
    }
    mic = "granted";
    speech = "granted";
    emit({
      event: "response",
      id: req.id,
      ok: true,
      detail: "voice_permissions_granted",
      permissions: { accessibility: "denied", screenRecording: "denied", microphone: mic, speechRecognition: speech },
    });
    return;
  }
  if (req.op === "start_listening") {
    if (mode === "crash_listen") {
      process.exit(1);
    }
    if (mode === "takeover_listen") {
      emit({ event: "takeover", reason: "mouse_move", atMs: Date.now() });
      setTimeout(() => emit({ event: "response", id: req.id, ok: true, detail: "ok:start_listening" }), 30);
      return;
    }
  }
  if (req.op === "shutdown") {
    emit({ event: "response", id: req.id, ok: true, detail: "bye" });
    process.exit(0);
  }
  emit({ event: "response", id: req.id, ok: true, detail: "ok:" + req.op });
});
`;
  NodeFS.writeFileSync(binPath, script, { mode: 0o755 });
  return binPath;
}

/** This Mac's server, answering every Jarvis 2 route with an enabled, consented config. */
function serveConfig(extra: Record<string, unknown> = {}): void {
  localPlaceOverride.value = { httpBaseUrl: new URL("http://127.0.0.1:1"), proof: "test-proof" };
  vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
    new Response(
      JSON.stringify({
        config: { ...JARVIS2_DEFAULT_CONFIG, previewEnabled: true },
        consentValid: true,
        ...extra,
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    ),
  );
}

const bootService = (
  mode: FakeHelperMode,
  options: { readonly packaged?: boolean; readonly refuseSpeak?: boolean } = {},
) =>
  Effect.gen(function* () {
    emittedEvents.length = 0;
    if (localPlaceOverride.value === null) serveConfig();
    const tempDir = yield* Effect.acquireRelease(
      Effect.sync(() => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "jarvis2-start-test-"))),
      (dir) =>
        Effect.sync(() => {
          NodeFS.rmSync(dir, { recursive: true, force: true });
        }),
    );
    const helperPath = createFakeHelperBinary(tempDir, mode);
    const sentOps: Array<string> = [];
    const onVoicePromptSent = yield* Deferred.make<void>();
    const origSend = Jarvis2NativeProcess.prototype.send;
    vi.spyOn(Jarvis2NativeProcess.prototype, "send").mockImplementation(function (
      this: Jarvis2NativeProcess,
      req,
      opts,
    ) {
      sentOps.push(req.op);
      if (mode === "timeout_auth" && req.op === "request_voice_permissions") {
        Deferred.doneUnsafe(onVoicePromptSent, Exit.void);
        return Promise.reject(new Error("jarvis2_helper_timeout:request_voice_permissions"));
      }
      if (options.refuseSpeak === true && req.op === "speak") {
        return Promise.resolve({ event: "response", id: req.id, ok: false, detail: "empty_noop" });
      }
      const result = origSend.call(this, req, opts);
      if (req.op === "request_voice_permissions") {
        Deferred.doneUnsafe(onVoicePromptSent, Exit.void);
      }
      return result;
    });

    const handlers = new Map<
      string,
      (raw?: unknown, event?: unknown) => Effect.Effect<DesktopJarvis2Result>
    >();
    const openedPanes: Array<SystemSettingsPane> = [];

    const deps = Layer.mergeAll(
      Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
        platform: "darwin",
        isPackaged: options.packaged ?? false,
        resourcesPath: "/nonexistent",
        rootDir: "/nonexistent",
        stateDir: tempDir,
        path: NodePath,
      } as unknown as DesktopEnvironment.DesktopEnvironment["Service"]),
      Layer.succeed(DesktopIpc.DesktopIpc, {
        handle: (spec: {
          readonly channel: string;
          readonly handler: (raw?: unknown, event?: unknown) => Effect.Effect<DesktopJarvis2Result>;
        }) =>
          Effect.sync(() => {
            handlers.set(spec.channel, spec.handler);
          }),
      } as unknown as DesktopIpc.DesktopIpc["Service"]),
      Layer.succeed(ElectronWindow.ElectronWindow, {
        appWindows: Effect.succeed([fakeAppWindow]),
      } as unknown as ElectronWindow.ElectronWindow["Service"]),
      Layer.succeed(ElectronShell.ElectronShell, {
        openExternal: () => Effect.succeed(true),
        openSystemSettings: (pane: SystemSettingsPane) =>
          Effect.sync(() => {
            openedPanes.push(pane);
            return true;
          }),
        copyText: () => Effect.void,
      }),
      Layer.succeed(DesktopLocalEnvironmentAuth.DesktopLocalEnvironmentAuth, {
        getBearerToken: Effect.succeed("test-token"),
      } as unknown as DesktopLocalEnvironmentAuth.DesktopLocalEnvironmentAuth["Service"]),
      Layer.succeed(HostProcessEnvironment, {
        JARVIS_2_ENABLED: "1",
        PATH: process.env.PATH,
        JARVIS2_HELPER_PATH: helperPath,
      }),
      Layer.succeed(HostProcessPlatform, "darwin"),
    );

    yield* Layer.build(
      // The fakes above cover every service the layer reads; the cast drops the unused rest.
      // @effect-diagnostics-next-line unsafeEffectTypeAssertion:off
      DesktopJarvis2.layer.pipe(Layer.provide(deps)) as Layer.Layer<unknown, never, never>,
    );

    const call = (
      channel: string,
      raw?: unknown,
      event: unknown = appWindowEvent,
    ): Effect.Effect<DesktopJarvis2Result> => {
      const handler = handlers.get(channel);
      if (!handler) {
        return Effect.die(new Error(`Missing IPC handler for ${channel}`));
      }
      return handler(raw, event);
    };

    yield* Effect.addFinalizer(() =>
      call(IpcChannels.JARVIS2_STOP_CHANNEL).pipe(Effect.ignore),
    );

    return {
      call,
      sentOps,
      openedPanes,
      onVoicePromptSent,
    } satisfies Harness;
  });

describe("Jarvis2DesktopService start-handler voice authorization lifecycle", () => {
  it.effect("starts takeover monitor strictly AFTER voice permission prompts resolve on Start with Mic", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* bootService("grant");
        const res = yield* harness.call(IpcChannels.JARVIS2_START_CHANNEL, { listen: true });
        expect(res.ok).toBe(true);

        const reqIdx = harness.sentOps.indexOf("request_voice_permissions");
        const monitorIdx = harness.sentOps.indexOf("start_takeover_monitor");
        const listenIdx = harness.sentOps.indexOf("start_listening");
        const hudIdx = harness.sentOps.indexOf("show_hud");

        expect(reqIdx).toBeGreaterThanOrEqual(0);
        expect(monitorIdx).toBeGreaterThan(reqIdx);
        expect(listenIdx).toBeGreaterThan(monitorIdx);
        expect(hudIdx).toBeGreaterThan(listenIdx);
      }),
    ),
  );

  it.effect("the talk shortcut's start (prompt: false) never sends a macOS voice permission prompt", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* bootService("grant");
        const res = yield* harness.call(IpcChannels.JARVIS2_START_CHANNEL, {
          listen: true,
          prompt: false,
        });
        expect(res.ok).toBe(true);
        expect(harness.sentOps).not.toContain("request_voice_permissions");
        expect(harness.sentOps).toContain("start_takeover_monitor");
      }),
    ),
  );

  it.effect("keeps the session running in text-turn mode when request_voice_permissions times out", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* bootService("timeout_auth");
        const res = yield* harness.call(IpcChannels.JARVIS2_START_CHANNEL, { listen: true });
        expect(res.ok).toBe(true);
        if (res.ok) {
          const status = res.value as { readonly running: boolean; readonly listening: boolean };
          expect(status.running).toBe(true);
          expect(status.listening).toBe(false);
        }
        expect(
          emittedEvents.some(
            (e) =>
              e.detail.includes("Timed out waiting") &&
              e.detail.includes("trigger mouse takeover"),
          ),
        ).toBe(true);
        expect(harness.sentOps).toContain("start_takeover_monitor");
        expect(harness.sentOps).toContain("show_hud");
      }),
    ),
  );

  it.effect("handles duplicate start and Stop mid-prompt cleanly, then restarts in text-only mode with zero prompts", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* bootService("hang_auth");
        const pendingStartFiber = yield* Effect.forkChild(
          harness.call(IpcChannels.JARVIS2_START_CHANNEL, { listen: true }),
        );

        yield* Deferred.await(harness.onVoicePromptSent);
        expect(harness.sentOps).toContain("request_voice_permissions");
        expect(harness.sentOps).not.toContain("start_takeover_monitor");

        // Duplicate start while prompt is open returns running status without issuing a second prompt.
        const dupRes = yield* harness.call(IpcChannels.JARVIS2_START_CHANNEL, { listen: true });
        expect(dupRes.ok).toBe(true);
        expect(harness.sentOps.filter((op) => op === "request_voice_permissions")).toHaveLength(1);

        // Stop cancels startup cleanly and releases the lease.
        yield* harness.call(IpcChannels.JARVIS2_STOP_CHANNEL);
        const firstRes = yield* Fiber.join(pendingStartFiber);
        expect(firstRes).toEqual({ ok: false, error: "cancelled_during_startup" });

        // Immediate restart with listen: false succeeds and sends zero additional voice auth requests.
        const restartRes = yield* harness.call(IpcChannels.JARVIS2_START_CHANNEL, { listen: false });
        expect(restartRes.ok).toBe(true);
        expect(harness.sentOps.filter((op) => op === "request_voice_permissions")).toHaveLength(1);
      }),
    ),
  );

  it.effect("skips macOS voice prompting when the configured speechInput engine is not wired on Mac", () =>
    Effect.scoped(
      Effect.gen(function* () {
        localPlaceOverride.value = {
          httpBaseUrl: new URL("http://127.0.0.1:1"),
          proof: "test-proof",
        };
        vi.spyOn(globalThis, "fetch").mockResolvedValue(
          new Response(
            JSON.stringify({
              config: {
                ...JARVIS2_DEFAULT_CONFIG,
                previewEnabled: true,
                speechInput: "whisper-local",
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
        );

        const harness = yield* bootService("grant");
        const res = yield* harness.call(IpcChannels.JARVIS2_START_CHANNEL, { listen: true });
        expect(res.ok).toBe(true);
        expect(harness.sentOps).not.toContain("request_voice_permissions");
        expect(emittedEvents.some((e) => e.detail.includes("whisper-local"))).toBe(true);
      }),
    ),
  );

  it.effect("opens only allowlisted System Settings panes via JARVIS2_OPEN_PERMISSION_SETTINGS_CHANNEL", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* bootService("grant");
        const micRes = yield* harness.call(IpcChannels.JARVIS2_OPEN_PERMISSION_SETTINGS_CHANNEL, {
          pane: "microphone",
        });
        const speechRes = yield* harness.call(IpcChannels.JARVIS2_OPEN_PERMISSION_SETTINGS_CHANNEL, {
          pane: "speech-recognition",
        });
        const badRes = yield* harness.call(IpcChannels.JARVIS2_OPEN_PERMISSION_SETTINGS_CHANNEL, {
          pane: "full-disk-access",
        });

        expect(micRes.ok).toBe(true);
        expect(speechRes.ok).toBe(true);
        expect(badRes).toEqual({ ok: false, error: "invalid_permission_pane" });
        expect(harness.openedPanes).toEqual(["microphone", "speech-recognition"]);
      }),
    ),
  );

  it.effect("refuses JARVIS2_RUN_TURN_CHANNEL with jarvis2_starting_up while voice permission prompt is open", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* bootService("hang_auth");
        const pendingStartFiber = yield* Effect.forkChild(
          harness.call(IpcChannels.JARVIS2_START_CHANNEL, { listen: true }),
        );

        yield* Deferred.await(harness.onVoicePromptSent);
        expect(harness.sentOps).not.toContain("start_takeover_monitor");

        const turnRes = yield* harness.call(IpcChannels.JARVIS2_RUN_TURN_CHANNEL, {
          transcript: "Open Notes",
        });
        expect(turnRes).toEqual({ ok: false, error: "jarvis2_starting_up" });
        expect(harness.sentOps).not.toContain("open_app");
        expect(harness.sentOps).not.toContain("speak");

        yield* harness.call(IpcChannels.JARVIS2_STOP_CHANNEL);
        const startRes = yield* Fiber.join(pendingStartFiber);
        expect(startRes).toEqual({ ok: false, error: "cancelled_during_startup" });
      }),
    ),
  );

  it.effect("returns helper_exited_during_startup (not cancelled_during_startup) when helper crashes mid-prompt", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* bootService("crash_auth");
        const res = yield* harness.call(IpcChannels.JARVIS2_START_CHANNEL, { listen: true });
        expect(res).toEqual({ ok: false, error: "helper_exited_during_startup" });
        expect(
          emittedEvents.some((e) => e.detail.includes("Native helper exited unexpectedly")),
        ).toBe(true);

        // Lease is released so a subsequent Start Preview succeeds cleanly.
        const retryRes = yield* harness.call(IpcChannels.JARVIS2_START_CHANNEL, { listen: false });
        expect(retryRes.ok).toBe(true);
      }),
    ),
  );

  it.effect("returns helper_exited_during_startup when helper crashes during start_listening", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* bootService("crash_listen");
        const res = yield* harness.call(IpcChannels.JARVIS2_START_CHANNEL, { listen: true });
        expect(res).toEqual({ ok: false, error: "helper_exited_during_startup" });
        expect(emittedEvents.some((e) => e.detail === "Persi Jarvis is active.")).toBe(false);
        expect(
          emittedEvents.some((e) => e.detail.includes("Native helper exited unexpectedly")),
        ).toBe(true);
        expect(harness.sentOps).not.toContain("show_hud");

        const retryRes = yield* harness.call(IpcChannels.JARVIS2_START_CHANNEL, { listen: false });
        expect(retryRes.ok).toBe(true);
      }),
    ),
  );

  it.effect("returns cancelled_during_startup when mouse takeover fires during start_listening", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* bootService("takeover_listen");
        const res = yield* harness.call(IpcChannels.JARVIS2_START_CHANNEL, { listen: true });
        expect(res).toEqual({ ok: false, error: "cancelled_during_startup" });
        expect(emittedEvents.some((e) => e.detail === "Persi Jarvis is active.")).toBe(false);
        expect(emittedEvents.some((e) => e.kind === "takeover")).toBe(true);
        expect(harness.sentOps).not.toContain("show_hud");

        const retryRes = yield* harness.call(IpcChannels.JARVIS2_START_CHANNEL, { listen: false });
        expect(retryRes.ok).toBe(true);
      }),
    ),
  );
});

describe("Jarvis2DesktopService IPC trust, helper path and start gates", () => {
  it.effect("refuses every Jarvis 2 channel from a sender that is not an app window's main frame", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* bootService("grant");
        const pageWindow = { sender: { id: 7 }, senderFrame: { frame: "page" } };
        const subFrame = { sender: { id: 1 }, senderFrame: { frame: "iframe" } };
        for (const event of [pageWindow, subFrame]) {
          expect(
            yield* harness.call(IpcChannels.JARVIS2_START_CHANNEL, { listen: false }, event),
          ).toEqual({ ok: false, error: "forbidden" });
          expect(
            yield* harness.call(IpcChannels.JARVIS2_RUN_TURN_CHANNEL, { transcript: "Open Notes" }, event),
          ).toEqual({ ok: false, error: "forbidden" });
          expect(
            yield* harness.call(
              IpcChannels.JARVIS2_APPROVE_ACTION_CHANNEL,
              { approvalId: "j2-approve-1", approved: true },
              event,
            ),
          ).toEqual({ ok: false, error: "forbidden" });
          expect(yield* harness.call(IpcChannels.JARVIS2_STATUS_CHANNEL, undefined, event)).toEqual({
            ok: false,
            error: "forbidden",
          });
        }
        expect(harness.sentOps).toEqual([]);
      }),
    ),
  );

  it.effect("a renderer can cancel an approval but never approve it as a physical click", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* bootService("grant");
        const turnFiber = yield* Effect.forkChild(
          harness.call(IpcChannels.JARVIS2_RUN_TURN_CHANNEL, { transcript: "Open Terminal" }),
        );
        let approvalId: string | undefined;
        for (let i = 0; i < 200 && approvalId === undefined; i++) {
          approvalId = emittedEvents.find((e) => e.kind === "approval_needed")?.approval?.id;
          if (approvalId === undefined)
            // @effect-diagnostics-next-line globalTimers:off -- Test polling for a helper event, outside the service runtime.
            yield* Effect.promise(() => new Promise((r) => setTimeout(r, 10)));
        }
        expect(approvalId).toBeDefined();
        const approve = yield* harness.call(IpcChannels.JARVIS2_APPROVE_ACTION_CHANNEL, {
          approvalId,
          approved: true,
        });
        expect(approve).toEqual({ ok: false, error: "approve_on_native_panel" });
        const cancel = yield* harness.call(IpcChannels.JARVIS2_APPROVE_ACTION_CHANNEL, {
          approvalId,
          approved: false,
        });
        expect(cancel).toEqual({ ok: true, value: { approvalId, approved: false } });
        const turn = yield* Fiber.join(turnFiber);
        expect(turn.ok).toBe(true);
        if (turn.ok) expect((turn.value as { status: string }).status).toBe("denied_approval");
        expect(harness.sentOps).not.toContain("open_app");
      }),
    ),
  );

  it.effect("a packaged app ignores JARVIS2_HELPER_PATH and runs only its bundled helper", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* bootService("grant", { packaged: true });
        expect(yield* harness.call(IpcChannels.JARVIS2_START_CHANNEL, { listen: false })).toEqual({
          ok: false,
          error: "jarvis2_native_helper_missing",
        });
        expect(yield* harness.call(IpcChannels.JARVIS2_PERMISSIONS_CHANNEL)).toEqual({
          ok: false,
          error: "jarvis2_native_helper_missing",
        });
        expect(harness.sentOps).toEqual([]);
      }),
    ),
  );

  it.effect("start and a typed turn refuse without consent", () =>
    Effect.scoped(
      Effect.gen(function* () {
        serveConfig({ consentValid: false });
        const harness = yield* bootService("grant");
        expect(yield* harness.call(IpcChannels.JARVIS2_START_CHANNEL, { listen: false })).toEqual({
          ok: false,
          error: "consent_required",
        });
        expect(
          yield* harness.call(IpcChannels.JARVIS2_RUN_TURN_CHANNEL, { transcript: "Open Notes" }),
        ).toEqual({ ok: false, error: "consent_required" });
        expect(harness.sentOps).toEqual([]);
      }),
    ),
  );

  it.effect("start and a typed turn refuse on a locked Mac", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* bootService("grant");
        powerState.idle = "locked";
        expect(yield* harness.call(IpcChannels.JARVIS2_START_CHANNEL, { listen: false })).toEqual({
          ok: false,
          error: "locked",
        });
        expect(
          yield* harness.call(IpcChannels.JARVIS2_RUN_TURN_CHANNEL, { transcript: "Open Notes" }),
        ).toEqual({ ok: false, error: "locked" });
        expect(harness.sentOps).toEqual([]);
      }),
    ),
  );

  it.effect.each(["lock-screen", "suspend", "user-did-resign-active"])(
    "%s ends a running session",
    (name) =>
      Effect.scoped(
        Effect.gen(function* () {
          const harness = yield* bootService("grant");
          const started = yield* harness.call(IpcChannels.JARVIS2_START_CHANNEL, { listen: false });
          expect(started).toMatchObject({ ok: true });
          const listeners = powerState.listeners.get(name) ?? [];
          expect(listeners.length).toBeGreaterThan(0);
          for (const listener of listeners) listener();
          const stoppedNotice = () =>
            emittedEvents.some((e) => e.detail.includes("this Mac locked, slept or switched user"));
          for (let i = 0; i < 200 && !stoppedNotice(); i++) {
            // @effect-diagnostics-next-line globalTimers:off -- Test polling for a helper event, outside the service runtime.
            yield* Effect.promise(() => new Promise((r) => setTimeout(r, 10)));
          }
          expect(stoppedNotice()).toBe(true);
          const status = yield* harness.call(IpcChannels.JARVIS2_STATUS_CHANNEL);
          expect(status).toMatchObject({ ok: true, value: { running: false } });
          expect(harness.sentOps).toContain("stop_takeover_monitor");
        }),
      ),
  );

  it.effect("a lock during helper startup stops the helper before the gate opens", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* bootService("grant");
        const origStart = Jarvis2NativeProcess.prototype.start;
        vi.spyOn(Jarvis2NativeProcess.prototype, "start").mockImplementation(function (
          this: Jarvis2NativeProcess,
        ) {
          origStart.call(this);
          powerState.idle = "locked";
        });
        const gateHeldAtStop: boolean[] = [];
        const origStop = Jarvis2NativeProcess.prototype.stop;
        vi.spyOn(Jarvis2NativeProcess.prototype, "stop").mockImplementation(function (
          this: Jarvis2NativeProcess,
        ) {
          gateHeldAtStop.push(liveControlGate.jarvis2Running);
          return origStop.call(this);
        });
        const res = yield* harness.call(IpcChannels.JARVIS2_START_CHANNEL, { listen: false });
        expect(res).toEqual({ ok: false, error: "locked" });
        expect(gateHeldAtStop[0]).toBe(true);
        expect(liveControlGate.active).toBe(false);
      }),
    ),
  );

  it.effect("a spoken reply the helper refuses ends at once, not at the fallback timer", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* bootService("grant", { refuseSpeak: true });
        const started = yield* harness.call(IpcChannels.JARVIS2_START_CHANNEL, { listen: false });
        expect(started).toMatchObject({ ok: true });
        // @effect-diagnostics-next-line globalDateInEffect:off -- Measures wall time for the no-stall check.
        const t0 = Date.now();
        const turn = yield* harness.call(IpcChannels.JARVIS2_RUN_TURN_CHANNEL, {
          transcript: "Open Notes",
        });
        expect(turn.ok).toBe(true);
        expect(harness.sentOps).toContain("speak");
        // @effect-diagnostics-next-line globalDateInEffect:off -- Measures wall time for the no-stall check.
        expect(Date.now() - t0).toBeLessThan(2_000);
      }),
    ),
  );
});
