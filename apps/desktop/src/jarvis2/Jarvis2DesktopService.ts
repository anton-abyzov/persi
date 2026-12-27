// @effect-diagnostics globalFetch:off globalFetchInEffect:off globalTimers:off -- Loopback requests to this Mac's own server and bounded approval timeout.
/**
 * Desktop main-process service for Jarvis 2 (optional Mac preview, off by default).
 *
 * - Completely isolated from legacy `liveAgent`: zero imports from `liveAgent`, separate config
 *   file (`jarvis2-config.json`), separate secret slots (`jarvis2-*`), separate native binary
 *   (`persi-jarvis2-control`).
 * - Shares `liveControlGate` mutual-exclusion lock (`"jarvis2"` vs `"agent"`) so old Jarvis and
 *   Jarvis 2 can never hold control at the same time.
 * - Off by default (`previewEnabled: false`): registers zero global hotkeys, opens zero HUD
 *   windows, spawns zero native helpers until the user explicitly turns on the preview and starts
 *   a session or runs a preview turn.
 * - Never triggers macOS TCC permission prompts automatically.
 */
import type { DesktopJarvis2Event, DesktopJarvis2Result } from "@specweave-studio/contracts";
import { HostProcessEnvironment, HostProcessPlatform } from "@specweave-studio/shared/hostProcess";
import { DESKTOP_OWNER_PROOF_HEADER } from "@specweave-studio/shared/httpObservability";
import {
  JARVIS2_DEFAULT_CONFIG,
  JARVIS2_ENV_FLAG,
  JARVIS2_ROUTES,
  isJarvis2Enabled,
  isJarvis2HardDisabled,
  platformRolloutFor,
  type Jarvis2Config,
  type Jarvis2PlatformRollout,
} from "@specweave-studio/shared/jarvis2/protocol";
import type {
  Jarvis2PermissionSnapshot,
  Jarvis2ProposedAction,
} from "@specweave-studio/shared/jarvis2/safetyAndCommands";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Electron from "electron";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import { makeLocalPlace, type LocalServerPlace } from "../app/DesktopLooseFileGrant.ts";
import * as DesktopLocalEnvironmentAuth from "../backend/DesktopLocalEnvironmentAuth.ts";
import { isThisMachineServiceUrl } from "../backend/desktopServiceCredential.ts";
import * as DesktopIpc from "../ipc/DesktopIpc.ts";
import * as IpcChannels from "../ipc/channels.ts";
import { liveControlGate } from "../window/liveControlGate.ts";
import { createMacHelperAdapter, type Jarvis2PlatformAdapter } from "./Jarvis2HelperPipe.ts";
import { Jarvis2NativeProcess, resolveJarvis2NativeBinary } from "./Jarvis2NativeProcess.ts";
import {
  Jarvis2TurnEngine,
  type Jarvis2ControlLock,
  type Jarvis2PhysicalApprovalResult,
} from "./Jarvis2TurnEngine.ts";
import { Jarvis2VoiceCoordinator } from "./Jarvis2VoiceCoordinator.ts";

const LOCAL_SERVER_TIMEOUT_MS = 25_000;
const APPROVAL_TIMEOUT_MS = 45_000;

export interface Jarvis2DesktopStatus {
  readonly flagName: string;
  readonly enabled: boolean;
  readonly previewEnabled: boolean;
  readonly running: boolean;
  readonly listening: boolean;
  readonly speaking: boolean;
  readonly separateFromLiveAgent: true;
  readonly platform: Jarvis2PlatformRollout;
  readonly lockOwner: "none" | "legacy" | "jarvis2";
}

export interface Jarvis2LiveControlGateLock extends Jarvis2ControlLock {
  releaseAll(): void;
}

export function createLiveControlGateLock(): Jarvis2LiveControlGateLock {
  let jarvis2Depth = 0;
  return {
    acquire(requester) {
      if (requester === "jarvis2") {
        if (jarvis2Depth > 0 && liveControlGate.jarvis2Running) {
          jarvis2Depth++;
          return true;
        }
        jarvis2Depth = 0;
        const ok = liveControlGate.begin("jarvis2");
        if (ok) jarvis2Depth = 1;
        return ok;
      }
      return liveControlGate.begin("agent");
    },
    release(requester) {
      if (requester === "jarvis2") {
        if (jarvis2Depth <= 0) return;
        jarvis2Depth--;
        if (jarvis2Depth === 0 && liveControlGate.jarvis2Running) {
          liveControlGate.end();
        }
      } else if (requester === "legacy" && liveControlGate.agentRunning) {
        liveControlGate.end();
      }
    },
    releaseAll() {
      jarvis2Depth = 0;
      if (liveControlGate.jarvis2Running) {
        liveControlGate.end();
      }
    },
    get currentOwner() {
      if (liveControlGate.jarvis2Running) return "jarvis2";
      if (liveControlGate.agentRunning) return "legacy";
      return "none";
    },
  };
}

function broadcastJarvis2Event(event: DesktopJarvis2Event): void {
  try {
    for (const win of Electron.BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed() && !win.webContents.isDestroyed()) {
        win.webContents.send(IpcChannels.JARVIS2_EVENT_CHANNEL, event);
      }
    }
  } catch {
    // Window broadcasting is best-effort.
  }
}

async function callLocalServerJson(input: {
  readonly place: LocalServerPlace;
  readonly bearerToken: string;
  readonly method: "GET" | "POST";
  readonly path: string;
  readonly body?: unknown;
}): Promise<DesktopJarvis2Result> {
  if (!isThisMachineServiceUrl(input.place.httpBaseUrl)) {
    return { ok: false, error: "not_this_machine" };
  }
  try {
    const headers: Record<string, string> = {
      authorization: `Bearer ${input.bearerToken}`,
      [DESKTOP_OWNER_PROOF_HEADER]: input.place.proof,
    };
    const init: RequestInit = {
      method: input.method,
      headers,
      redirect: "error",
      signal: AbortSignal.timeout(LOCAL_SERVER_TIMEOUT_MS),
    };
    if (input.body !== undefined) {
      headers["content-type"] = "application/json";
      init.body = JSON.stringify(input.body);
    }
    const res = await fetch(new URL(input.path, input.place.httpBaseUrl), init);
    const parsed: unknown = await res.json().catch(() => null);
    if (!res.ok) {
      const errCode =
        typeof parsed === "object" &&
        parsed !== null &&
        "error" in parsed &&
        typeof (parsed as { error?: unknown }).error === "string"
          ? (parsed as { error: string }).error
          : `http_${res.status}`;
      return { ok: false, error: errCode };
    }
    return { ok: true, value: parsed };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "server_unreachable" };
  }
}

class DesktopJarvis2 extends Context.Service<
  DesktopJarvis2,
  {
    readonly status: Effect.Effect<Jarvis2DesktopStatus>;
  }
>()("@specweave-studio/desktop/jarvis2/Jarvis2DesktopService/DesktopJarvis2") {}

const make = Effect.gen(function* () {
  const hostEnv = yield* HostProcessEnvironment;
  const hostPlatform = yield* HostProcessPlatform;
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const ipc = yield* DesktopIpc.DesktopIpc;
  const place = yield* makeLocalPlace;
  const localAuth = yield* DesktopLocalEnvironmentAuth.DesktopLocalEnvironmentAuth;
  const clock = yield* Clock.Clock;
  const nowMs = () => clock.currentTimeMillisUnsafe();

  const hardDisabled = isJarvis2HardDisabled(hostEnv);
  const envEnabled = isJarvis2Enabled(hostEnv);
  const platform = platformRolloutFor(hostPlatform);
  const gateLock = createLiveControlGateLock();

  let previewEnabledCached = envEnabled;
  let sessionRunning = false;
  let helperProcess: Jarvis2NativeProcess | null = null;
  let helperAdapter: Jarvis2PlatformAdapter | null = null;
  let voiceCoordinator: Jarvis2VoiceCoordinator | null = null;
  let turnEngine: Jarvis2TurnEngine | null = null;
  let speechDoneWaiter: (() => void) | null = null;
  let approvalSeq = 0;

  const pendingApprovals = new Map<
    string,
    {
      readonly resolve: (result: Jarvis2PhysicalApprovalResult) => void;
      readonly timer: ReturnType<typeof setTimeout>;
    }
  >();

  const cancelAllPendingApprovals = () => {
    for (const [id, entry] of pendingApprovals.entries()) {
      pendingApprovals.delete(id);
      clearTimeout(entry.timer);
      entry.resolve({ approved: false, method: "cancelled" });
    }
  };

  const emitEvent = (
    kind: DesktopJarvis2Event["kind"],
    detail: string,
    extra?: Pick<DesktopJarvis2Event, "approval" | "state">,
  ) => {
    broadcastJarvis2Event({
      kind,
      detail,
      atMs: nowMs(),
      state: extra?.state ?? {
        running: sessionRunning,
        listening: voiceCoordinator?.state.mic === "listening",
        speaking: voiceCoordinator?.state.tts === "speaking",
      },
      ...(extra?.approval !== undefined ? { approval: extra.approval } : {}),
    });
  };

  const serverRequest = (
    method: "GET" | "POST",
    path: string,
    body?: unknown,
  ): Effect.Effect<DesktopJarvis2Result> =>
    Effect.gen(function* () {
      if (hardDisabled) return { ok: false, error: "jarvis2_disabled" } as const;
      const found = yield* place.pipe(Effect.orElseSucceed(() => null));
      if (found === null) return { ok: false, error: "local_server_unavailable" } as const;
      const bearerToken = yield* localAuth.getBearerToken.pipe(Effect.orElseSucceed(() => null));
      if (bearerToken === null) return { ok: false, error: "local_auth_unavailable" } as const;
      return yield* Effect.promise(() =>
        callLocalServerJson({ place: found, bearerToken, method, path, body }),
      );
    });

  const readConfigSnapshot = (): Effect.Effect<{
    readonly config: Jarvis2Config;
    readonly raw: DesktopJarvis2Result;
  }> =>
    Effect.gen(function* () {
      const raw = yield* serverRequest("GET", JARVIS2_ROUTES.config);
      if (
        raw.ok &&
        typeof raw.value === "object" &&
        raw.value !== null &&
        "config" in raw.value
      ) {
        const cfg = (raw.value as { readonly config: Jarvis2Config }).config;
        previewEnabledCached = cfg.previewEnabled || envEnabled;
        return { config: cfg, raw };
      }
      return { config: JARVIS2_DEFAULT_CONFIG, raw };
    });

  const ensureHelperBinary = async (): Promise<string | null> =>
    resolveJarvis2NativeBinary({
      resourcesPath: environment.resourcesPath,
      repoRoot: environment.isPackaged ? undefined : environment.rootDir,
      overridePath: hostEnv.JARVIS2_HELPER_PATH,
    });

  const stopSessionAsync = async (reason?: string): Promise<void> => {
    cancelAllPendingApprovals();
    sessionRunning = false;
    if (speechDoneWaiter !== null) {
      const done = speechDoneWaiter;
      speechDoneWaiter = null;
      done();
    }
    try {
      await voiceCoordinator?.stopAll();
    } catch {
      // ignore
    }
    try {
      await helperAdapter?.stopTakeoverMonitor?.();
      await helperAdapter?.hideHud?.();
    } catch {
      // ignore
    }
    try {
      await helperProcess?.stop();
    } catch {
      // ignore
    }
    helperProcess = null;
    helperAdapter = null;
    voiceCoordinator = null;
    turnEngine = null;
    gateLock.releaseAll();
    emitEvent("status", reason ?? "Jarvis 2 preview stopped.");
  };

  const buildDesktopRuntime = async (
    config: Jarvis2Config,
    runServerTurn: (payload: Record<string, unknown>) => Promise<DesktopJarvis2Result>,
  ): Promise<{ readonly ok: true } | { readonly ok: false; readonly error: string }> => {
    const binPath = await ensureHelperBinary();
    if (!binPath) {
      return { ok: false, error: "jarvis2_native_helper_missing" };
    }

    const proc = new Jarvis2NativeProcess(binPath);
    proc.start();
    const adapter = createMacHelperAdapter(proc, { nowMs });

    const voice = new Jarvis2VoiceCoordinator({
      transport: {
        startListening: async () => {
          const res = await proc.send({ id: `listen-on-${nowMs()}`, op: "start_listening" });
          if (res.event === "response" && !res.ok) {
            throw new Error(res.detail);
          }
        },
        stopListening: async () => {
          await proc.send({ id: `listen-off-${nowMs()}`, op: "stop_listening" });
        },
        speak: async (_engine, text, voiceName) => {
          const waitDone = new Promise<void>((resolve) => {
            const fallbackTimer = setTimeout(() => {
              if (speechDoneWaiter === finish) speechDoneWaiter = null;
              resolve();
            }, Math.min(20_000, Math.max(2_500, text.length * 110)));
            const finish = () => {
              clearTimeout(fallbackTimer);
              resolve();
            };
            speechDoneWaiter = finish;
          });
          await proc.send({
            id: `speak-${nowMs()}`,
            op: "speak",
            text,
            voiceName,
          });
          await waitDone;
        },
        stopSpeaking: async () => {
          if (speechDoneWaiter !== null) {
            const done = speechDoneWaiter;
            speechDoneWaiter = null;
            done();
          }
          await proc.send({ id: `stop-speak-${nowMs()}`, op: "stop_speaking" });
        },
      },
      speechEngine: config.speechInput,
      voiceOutput: config.voiceOutput,
      voiceName: config.voiceName,
      halfDuplexEchoSafe: config.halfDuplexEchoSafe,
    });

    const engine = new Jarvis2TurnEngine({
      adapter,
      voice,
      lock: gateLock,
      nowMs,
      requestPlan: async ({ transcript, look }) => {
        emitEvent(
          "look",
          `Looked at ${look.appName}${look.windowTitle ? ` (${look.windowTitle})` : ""} in ${look.captureMs ?? 0}ms`,
        );
        const res = await runServerTurn({
          transcript,
          activeApp: look.appName,
          windowTitle: look.windowTitle,
          axSummary: look.axSummary,
          hasScreenshot: look.hasScreenshot,
          ...(look.screenshotBase64 ? { screenshotBase64: look.screenshotBase64 } : {}),
        });
        if (!res.ok) {
          return { replyText: `Planner unavailable (${res.error}).`, actions: [] };
        }
        const value = res.value as {
          readonly ok?: boolean;
          readonly replyText?: string;
          readonly refusedReason?: string;
          readonly actions?: readonly Jarvis2ProposedAction[];
        };
        if (value.ok === false) {
          return {
            replyText: value.refusedReason ?? "Planner refused turn.",
            actions: [],
          };
        }
        return {
          replyText: value.replyText ?? "",
          actions: value.actions ?? [],
        };
      },
      awaitPhysicalApproval: async (action, reason) =>
        await new Promise<Jarvis2PhysicalApprovalResult>((resolve) => {
          const id = `j2-approve-${++approvalSeq}`;
          const timer = setTimeout(() => {
            pendingApprovals.delete(id);
            resolve({ approved: false, method: "timeout" });
          }, APPROVAL_TIMEOUT_MS);
          pendingApprovals.set(id, { resolve, timer });
          const summary = [action.kind, action.targetApp, action.label ?? action.text]
            .filter(Boolean)
            .join(" — ");
          emitEvent("approval_needed", reason, {
            approval: { id, actionKind: action.kind, summary, reason },
          });
        }),
    });

    proc.onEvent((nativeEvent) => {
      if (nativeEvent.event === "speech_done") {
        if (speechDoneWaiter !== null) {
          const done = speechDoneWaiter;
          speechDoneWaiter = null;
          done();
        }
        return;
      }
      if (nativeEvent.event === "takeover") {
        emitEvent("takeover", `User takeover (${nativeEvent.reason}): halted immediately.`);
        void engine
          .triggerTakeover(nativeEvent.reason)
          .finally(() => stopSessionAsync(`Halted by ${nativeEvent.reason}.`));
        return;
      }
      if (nativeEvent.event === "transcript") {
        emitEvent("transcript", nativeEvent.text);
        if (nativeEvent.isFinal && nativeEvent.text.trim().length > 0) {
          void engine.handleUtterance(nativeEvent.text, { isPartial: false }).then((outcome) => {
            emitEvent("turn_result", `${outcome.status}: ${outcome.replyText}`);
          });
        }
      }
    });

    helperProcess = proc;
    helperAdapter = adapter;
    voiceCoordinator = voice;
    turnEngine = engine;
    return { ok: true };
  };

  yield* Effect.addFinalizer(() => Effect.promise(() => stopSessionAsync("App closing.")));

  const getStatusSync = (): Jarvis2DesktopStatus => ({
    flagName: JARVIS2_ENV_FLAG,
    enabled: previewEnabledCached && !hardDisabled,
    previewEnabled: previewEnabledCached,
    running: sessionRunning,
    listening: voiceCoordinator?.state.mic === "listening",
    speaking: voiceCoordinator?.state.tts === "speaking",
    separateFromLiveAgent: true as const,
    platform,
    lockOwner: gateLock.currentOwner,
  });

  if (platform.platform === "macos" && !hardDisabled) {
    const context = yield* Effect.context<never>();
    const runServerTurnAsync = (payload: Record<string, unknown>) =>
      Effect.runPromiseWith(context)(serverRequest("POST", JARVIS2_ROUTES.turn, payload));

    yield* ipc.handle({
      channel: IpcChannels.JARVIS2_STATUS_CHANNEL,
      handler: () =>
        Effect.gen(function* () {
          const { config } = yield* readConfigSnapshot();
          previewEnabledCached = config.previewEnabled || envEnabled;
          return { ok: true, value: getStatusSync() } satisfies DesktopJarvis2Result;
        }),
    });

    yield* ipc.handle({
      channel: IpcChannels.JARVIS2_GET_CONFIG_CHANNEL,
      handler: () =>
        Effect.gen(function* () {
          const { raw } = yield* readConfigSnapshot();
          return raw;
        }),
    });

    yield* ipc.handle({
      channel: IpcChannels.JARVIS2_SAVE_CONFIG_CHANNEL,
      handler: (raw) =>
        Effect.gen(function* () {
          const res = yield* serverRequest("POST", JARVIS2_ROUTES.config, raw);
          if (res.ok) {
            const { config } = yield* readConfigSnapshot();
            if (!config.previewEnabled && sessionRunning) {
              yield* Effect.promise(() => stopSessionAsync("Preview switched off."));
            }
          }
          return res;
        }),
    });

    yield* ipc.handle({
      channel: IpcChannels.JARVIS2_SET_KEY_CHANNEL,
      handler: (raw) => serverRequest("POST", JARVIS2_ROUTES.keys, raw),
    });

    yield* ipc.handle({
      channel: IpcChannels.JARVIS2_CAPABILITIES_CHANNEL,
      handler: () => serverRequest("GET", JARVIS2_ROUTES.capabilities),
    });

    yield* ipc.handle({
      channel: IpcChannels.JARVIS2_PERMISSIONS_CHANNEL,
      handler: () =>
        Effect.promise(async (): Promise<DesktopJarvis2Result> => {
          if (helperAdapter?.permissions) {
            const perms = await helperAdapter.permissions();
            return perms
              ? { ok: true, value: perms }
              : { ok: false, error: "permissions_unavailable" };
          }
          // Non-prompting one-shot probe without keeping a helper process running.
          const binPath = await ensureHelperBinary();
          if (!binPath) return { ok: false, error: "jarvis2_native_helper_missing" };
          const probe = new Jarvis2NativeProcess(binPath);
          probe.start();
          try {
            const adapter = createMacHelperAdapter(probe, { nowMs });
            const perms: Jarvis2PermissionSnapshot | null = (await adapter.permissions?.()) ?? null;
            return perms
              ? { ok: true, value: perms }
              : { ok: false, error: "permissions_unavailable" };
          } finally {
            await probe.stop();
          }
        }),
    });

    yield* ipc.handle({
      channel: IpcChannels.JARVIS2_START_CHANNEL,
      handler: (raw) =>
        Effect.gen(function* () {
          const { config } = yield* readConfigSnapshot();
          if (!config.previewEnabled && !envEnabled) {
            return { ok: false, error: "jarvis2_preview_disabled" } satisfies DesktopJarvis2Result;
          }
          if (sessionRunning) {
            return { ok: true, value: getStatusSync() } satisfies DesktopJarvis2Result;
          }
          if (!gateLock.acquire("jarvis2")) {
            return {
              ok: false,
              error: liveControlGate.agentRunning ? "old_jarvis_running" : "live_control_busy",
            } satisfies DesktopJarvis2Result;
          }

          const listenRequested =
            typeof raw === "object" &&
            raw !== null &&
            "listen" in raw &&
            (raw as { listen?: unknown }).listen === true;

          const built = yield* Effect.promise(() =>
            buildDesktopRuntime(config, runServerTurnAsync),
          );
          if (!built.ok) {
            gateLock.release("jarvis2");
            return { ok: false, error: built.error } satisfies DesktopJarvis2Result;
          }

          sessionRunning = true;
          yield* Effect.promise(async () => {
            await helperAdapter?.startTakeoverMonitor?.();
            let hudLabel = "Jarvis 2 Preview — Ready";
            if (listenRequested) {
              const perms = await helperAdapter?.permissions?.();
              // Strict rule: never trigger a macOS TCC prompt automatically.
              if (perms?.microphone === "granted" && perms?.speechRecognition === "granted") {
                try {
                  await voiceCoordinator?.startSession();
                  hudLabel = "Jarvis 2 Preview — Listening";
                } catch {
                  hudLabel = "Jarvis 2 Preview — Ready (mic unavailable)";
                }
              } else {
                emitEvent(
                  "status",
                  "Microphone/Speech permission not yet granted on this Mac; started in text-turn mode without prompting.",
                );
              }
            }
            await helperAdapter?.showHud?.(hudLabel);
          });

          emitEvent("status", "Jarvis 2 preview active.");
          return { ok: true, value: getStatusSync() } satisfies DesktopJarvis2Result;
        }),
    });

    yield* ipc.handle({
      channel: IpcChannels.JARVIS2_STOP_CHANNEL,
      handler: () =>
        Effect.promise(async (): Promise<DesktopJarvis2Result> => {
          await stopSessionAsync("Stopped by user.");
          return { ok: true, value: getStatusSync() };
        }),
    });

    yield* ipc.handle({
      channel: IpcChannels.JARVIS2_RUN_TURN_CHANNEL,
      handler: (raw) =>
        Effect.gen(function* () {
          const transcript =
            typeof raw === "object" &&
            raw !== null &&
            "transcript" in raw &&
            typeof (raw as { transcript?: unknown }).transcript === "string"
              ? (raw as { transcript: string }).transcript.trim()
              : "";
          if (!transcript) {
            return { ok: false, error: "empty_transcript" } satisfies DesktopJarvis2Result;
          }
          const { config } = yield* readConfigSnapshot();
          if (!config.previewEnabled && !envEnabled) {
            return { ok: false, error: "jarvis2_preview_disabled" } satisfies DesktopJarvis2Result;
          }

          const temporarySession = !sessionRunning;
          if (temporarySession) {
            if (!gateLock.acquire("jarvis2")) {
              return {
                ok: false,
                error: liveControlGate.agentRunning ? "old_jarvis_running" : "live_control_busy",
              } satisfies DesktopJarvis2Result;
            }
            const built = yield* Effect.promise(() =>
              buildDesktopRuntime(config, runServerTurnAsync),
            );
            if (!built.ok) {
              gateLock.release("jarvis2");
              return { ok: false, error: built.error } satisfies DesktopJarvis2Result;
            }
            sessionRunning = true;
            yield* Effect.promise(async () => {
              await helperAdapter?.startTakeoverMonitor?.();
              await helperAdapter?.showHud?.("Jarvis 2 Preview — Working");
            });
          }

          const engine = turnEngine;
          if (!engine) {
            return { ok: false, error: "engine_not_ready" } satisfies DesktopJarvis2Result;
          }
          const outcome = yield* Effect.promise(() =>
            engine.handleUtterance(transcript, { isPartial: false }),
          );
          emitEvent("turn_result", `${outcome.status}: ${outcome.replyText}`);
          if (temporarySession) {
            yield* Effect.promise(() => stopSessionAsync("Turn complete."));
          }
          return { ok: true, value: outcome } satisfies DesktopJarvis2Result;
        }),
    });

    yield* ipc.handle({
      channel: IpcChannels.JARVIS2_APPROVE_ACTION_CHANNEL,
      handler: (raw) =>
        Effect.sync((): DesktopJarvis2Result => {
          const approvalId =
            typeof raw === "object" &&
            raw !== null &&
            "approvalId" in raw &&
            typeof (raw as { approvalId?: unknown }).approvalId === "string"
              ? (raw as { approvalId: string }).approvalId
              : "";
          const approved =
            typeof raw === "object" &&
            raw !== null &&
            "approved" in raw &&
            (raw as { approved?: unknown }).approved === true;
          const entry = pendingApprovals.get(approvalId);
          if (!entry) {
            return { ok: false, error: "approval_not_found" };
          }
          pendingApprovals.delete(approvalId);
          clearTimeout(entry.timer);
          // Strict invariant: only this explicit UI click path grants physical_click approval.
          entry.resolve({
            approved,
            method: approved ? "physical_click" : "cancelled",
          });
          return { ok: true, value: { approvalId, approved } };
        }),
    });
  }

  return DesktopJarvis2.of({
    status: Effect.sync(getStatusSync),
  });
});

export const layer = Layer.effect(DesktopJarvis2, make);
