// @effect-diagnostics globalFetch:off globalFetchInEffect:off globalTimers:off nodeBuiltinImport:off -- Loopback requests to this Mac's own server, bounded approval timeout, and afplay playback for cloud TTS.
/**
 * Desktop main-process service for Jarvis 2 (default Persi Jarvis on macOS; off elsewhere).
 *
 * - Completely isolated from legacy `liveAgent`: zero imports from `liveAgent`, separate config
 *   file (`jarvis2-config.json`), separate secret slots (`jarvis2-*`), separate native binary
 *   (`persi-jarvis2-control`).
 * - Shares `liveControlGate` mutual-exclusion lock (`"jarvis2"` vs `"agent"`) via owned session
 *   leases so old Jarvis and Jarvis 2 can never hold control at once and a stale turn can never
 *   release a newer session's lock.
 * - On by default for macOS (the server resolves the effective `previewEnabled`, honouring the
 *   user's explicit choice and "Use classic Persi Jarvis"). Being on makes Jarvis 2 available
 *   and registers only its talk shortcut (`Jarvis2TalkShortcut.ts`), which yields to Persi
 *   Jarvis and every other owner of the same chord. It opens zero HUD windows and keeps zero
 *   native helpers running until the user starts a session (Settings may run a one-shot,
 *   non-prompting permission probe). While off, no shortcut and not even permission probes run.
 * - Never triggers macOS TCC permission prompts automatically.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import type {
  DesktopJarvis2Event,
  DesktopJarvis2Result,
  SystemSettingsPane,
} from "@specweave-studio/contracts";
import { HostProcessEnvironment, HostProcessPlatform } from "@specweave-studio/shared/hostProcess";
import { DESKTOP_OWNER_PROOF_HEADER } from "@specweave-studio/shared/httpObservability";
import {
  jarvis2NavigateMenuAction,
  persiDestinationById,
} from "@specweave-studio/shared/jarvis2/persiKnowledge";
import {
  JARVIS2_DEFAULT_CONFIG,
  JARVIS2_ENV_FLAG,
  JARVIS2_ROUTES,
  isJarvis2HardDisabled,
  platformRolloutFor,
  type Jarvis2Config,
  type Jarvis2PlatformRollout,
  type Jarvis2SpeechInputId,
  type Jarvis2TalkShortcutPreference,
} from "@specweave-studio/shared/jarvis2/protocol";
import {
  decodeJarvis2ServerPlanResponse,
  formatJarvis2ApprovalSummary,
  type Jarvis2PermissionSnapshot,
} from "@specweave-studio/shared/jarvis2/safetyAndCommands";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Electron from "electron";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import { makeLocalPlace, type LocalServerPlace } from "../app/DesktopLooseFileGrant.ts";
import * as DesktopLocalEnvironmentAuth from "../backend/DesktopLocalEnvironmentAuth.ts";
import { isThisMachineServiceUrl } from "../backend/desktopServiceCredential.ts";
import * as ElectronShell from "../electron/ElectronShell.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as DesktopIpc from "../ipc/DesktopIpc.ts";
import * as IpcChannels from "../ipc/channels.ts";
import { localSpeechModelFolder } from "../liveAgent/localSpeechModel.ts";
import { DesktopWindow } from "../window/DesktopWindow.ts";
import { appGlobalShortcuts } from "../quickEntry/appGlobalShortcuts.ts";
import { agentUnavailable } from "../window/LiveControl.ts";
import { askHeldRelease } from "../window/heldInputWarning.ts";
import { liveControlGate } from "../window/liveControlGate.ts";
import {
  createMacHelperAdapter,
  type Jarvis2PlatformAdapter,
  type Jarvis2VoicePermissionRequestResult,
} from "./Jarvis2HelperPipe.ts";
import { Jarvis2NativeProcess, resolveJarvis2NativeBinary } from "./Jarvis2NativeProcess.ts";
import {
  makeJarvis2TalkShortcut,
  makeJarvis2TalkToggle,
  type Jarvis2ShortcutRegistry,
  type Jarvis2TalkShortcutStatus,
} from "./Jarvis2TalkShortcut.ts";
import {
  Jarvis2TurnEngine,
  type Jarvis2ControlLease,
  type Jarvis2ControlLock,
  type Jarvis2PhysicalApprovalResult,
  type Jarvis2TurnPlan,
  type Jarvis2TurnTimingDraft,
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
  readonly talkShortcut: Jarvis2TalkShortcutStatus;
}

export interface Jarvis2LiveControlGateLock extends Jarvis2ControlLock {
  acquireLease(requester: "legacy" | "jarvis2"): Jarvis2ControlLease | null;
  releaseAll(): void;
}

/**
 * Why Jarvis 2 could not take the gate. A key or button a session may have left down asks the
 * person on this Mac to release it (the one prompt that can lift that record) and refuses.
 */
export function jarvis2LeaseRefusal(
  askRelease: () => Promise<boolean> = askHeldRelease,
): "input_may_be_held" | "old_jarvis_running" | "live_control_busy" {
  if (liveControlGate.releasePending !== null) {
    void askRelease();
    return "input_may_be_held";
  }
  return liveControlGate.agentRunning ? "old_jarvis_running" : "live_control_busy";
}

export function createLiveControlGateLock(): Jarvis2LiveControlGateLock {
  let jarvis2Depth = 0;
  let activeGeneration = 0;

  return {
    acquire(requester) {
      if (requester === "jarvis2") {
        if (jarvis2Depth > 0 && liveControlGate.jarvis2Running) {
          jarvis2Depth++;
          return true;
        }
        jarvis2Depth = 0;
        const ok = liveControlGate.begin("jarvis2");
        if (ok) {
          jarvis2Depth = 1;
          activeGeneration++;
        }
        return ok;
      }
      const ok = liveControlGate.begin("agent");
      if (ok) activeGeneration++;
      return ok;
    },
    release(requester) {
      if (requester === "jarvis2") {
        if (jarvis2Depth <= 0) return;
        jarvis2Depth--;
        if (jarvis2Depth === 0 && liveControlGate.jarvis2Running) {
          activeGeneration++;
          liveControlGate.end();
        }
      } else if (requester === "legacy" && liveControlGate.agentRunning) {
        activeGeneration++;
        liveControlGate.end();
      }
    },
    acquireLease(requester) {
      if (requester === "jarvis2") {
        if (jarvis2Depth > 0 || liveControlGate.jarvis2Running) return null;
        if (!liveControlGate.begin("jarvis2")) return null;
        jarvis2Depth = 1;
        const token = ++activeGeneration;
        let released = false;
        return {
          requester,
          release: (mayBeHeld) => {
            if (released) return;
            released = true;
            if (activeGeneration === token && liveControlGate.jarvis2Running) {
              jarvis2Depth = 0;
              activeGeneration++;
              liveControlGate.end(mayBeHeld ?? null);
            }
          },
        };
      }
      if (!liveControlGate.begin("agent")) return null;
      const token = ++activeGeneration;
      let released = false;
      return {
        requester,
        release: () => {
          if (released) return;
          released = true;
          if (activeGeneration === token && liveControlGate.agentRunning) {
            activeGeneration++;
            liveControlGate.end();
          }
        },
      };
    },
    releaseAll() {
      jarvis2Depth = 0;
      if (liveControlGate.jarvis2Running) {
        activeGeneration++;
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

/**
 * Decodes and unwraps a `/api/jarvis2/turn` server response into the flat `Jarvis2TurnPlan`
 * shape consumed by `Jarvis2TurnEngine` (`actions` are unwrapped from `{ action, safety }[]`).
 */
export function decodeServerTurnResultToPlan(res: DesktopJarvis2Result): Jarvis2TurnPlan {
  if (!res.ok) {
    // The server's own message says exactly why (a $0 cap, the cap passed, an unpriced model).
    // Consent keeps its own instruction below.
    if (res.error !== "consent_required" && res.refusedReason !== undefined && res.refusedReason.length > 0) {
      return { replyText: res.refusedReason, actions: [], planError: res.error };
    }
    if (res.error === "spend_cap_reached") {
      return {
        replyText:
          "Persi Jarvis did not call the per-token planner: this month's spend cap would be passed. Raise the cap or switch to the ChatGPT plan or a local model in Settings > Persi Jarvis.",
        actions: [],
        planError: "spend_cap_reached",
      };
    }
    if (res.error === "consent_required") {
      return {
        replyText:
          "Explicit recipient consent is required before sending screen or audio data. Approve recipients in Settings > Persi Jarvis first.",
        actions: [],
        planError: "consent_required",
      };
    }
    return {
      replyText: `Planner unavailable (${res.error}).`,
      actions: [],
      planError: res.error,
    };
  }
  const decoded = decodeJarvis2ServerPlanResponse(res.value);
  if (decoded === null) {
    return {
      replyText: "Planner returned an unexpected response format.",
      actions: [],
      planError: "invalid_planner_response",
    };
  }
  if (!decoded.ok) {
    return {
      replyText: decoded.refusedReason ?? decoded.error ?? "Planner refused turn.",
      actions: [],
      planError: decoded.error ?? decoded.refusedReason ?? "turn_refused",
    };
  }
  return {
    replyText: decoded.replyText ?? "",
    actions: (decoded.actions ?? []).map((item) => item.action),
    ...(decoded.done !== undefined ? { done: decoded.done } : {}),
    ...(decoded.progressNote !== undefined ? { progressNote: decoded.progressNote } : {}),
  };
}

/**
 * Sends a Jarvis 2 event only to Persi's own app windows. Installed pages, previews and screen
 * viewers never see transcripts, approval summaries or session state.
 */
function broadcastJarvis2Event(
  windows: readonly Electron.BrowserWindow[],
  event: DesktopJarvis2Event,
): void {
  for (const win of windows) {
    try {
      if (!win.isDestroyed() && !win.webContents.isDestroyed()) {
        win.webContents.send(IpcChannels.JARVIS2_EVENT_CHANNEL, event);
      }
    } catch {
      // Window broadcasting is best-effort.
    }
  }
}

/** Whether a `GET /api/jarvis2/config` answer says the recipients consent is in force. */
function jarvis2ConsentValidOf(raw: DesktopJarvis2Result): boolean {
  return (
    raw.ok &&
    typeof raw.value === "object" &&
    raw.value !== null &&
    (raw.value as { readonly consentValid?: unknown }).consentValid !== false
  );
}

/**
 * Classic Persi Jarvis's start checks (`agentUnavailable`): this Mac is unlocked, nobody
 * controls it remotely and no remote screen is viewed or shown. Null when Jarvis 2 may run.
 */
function jarvis2ControlRefusal(): string | null {
  return agentUnavailable();
}

const forbiddenSender = { ok: false, error: "forbidden" } as const satisfies DesktopJarvis2Result;

async function callLocalServerJson(input: {
  readonly place: LocalServerPlace;
  readonly bearerToken: string;
  readonly method: "GET" | "POST";
  readonly path: string;
  readonly body?: unknown;
  readonly signal?: AbortSignal;
}): Promise<DesktopJarvis2Result> {
  if (!isThisMachineServiceUrl(input.place.httpBaseUrl)) {
    return { ok: false, error: "not_this_machine" };
  }
  if (input.signal?.aborted) {
    return { ok: false, error: "aborted" };
  }
  try {
    const headers: Record<string, string> = {
      authorization: `Bearer ${input.bearerToken}`,
      [DESKTOP_OWNER_PROOF_HEADER]: input.place.proof,
    };
    const timeoutSignal = AbortSignal.timeout(LOCAL_SERVER_TIMEOUT_MS);
    const signal = input.signal ? AbortSignal.any([timeoutSignal, input.signal]) : timeoutSignal;
    const init: RequestInit = {
      method: input.method,
      headers,
      redirect: "error",
      signal,
    };
    if (input.body !== undefined) {
      headers["content-type"] = "application/json";
      init.body = JSON.stringify(input.body);
    }
    const res = await fetch(new URL(input.path, input.place.httpBaseUrl), init);
    const parsed: unknown = await res.json().catch(() => null);
    if (!res.ok) {
      const obj =
        typeof parsed === "object" && parsed !== null
          ? (parsed as { error?: unknown; refusedReason?: unknown; message?: unknown })
          : null;
      const errCode =
        typeof obj?.error === "string" && obj.error.length > 0
          ? obj.error
          : typeof obj?.refusedReason === "string" && obj.refusedReason.length > 0
            ? obj.refusedReason
            : typeof obj?.message === "string" && obj.message.length > 0
              ? obj.message
              : `http_${res.status}`;
      const refusedReason =
        typeof obj?.refusedReason === "string" && obj.refusedReason.trim().length > 0
          ? obj.refusedReason
          : null;
      return refusedReason === null
        ? { ok: false, error: errCode }
        : { ok: false, error: errCode, refusedReason };
    }
    return { ok: true, value: parsed };
  } catch (err) {
    if (input.signal?.aborted) {
      return { ok: false, error: "aborted" };
    }
    return { ok: false, error: err instanceof Error ? err.message : "server_unreachable" };
  }
}

const JARVIS2_PERMISSION_SETTINGS_PANES = new Set<SystemSettingsPane>([
  "microphone",
  "speech-recognition",
  "screen-recording",
  "accessibility",
]);

export function parseJarvis2PermissionSettingsPane(raw: unknown): SystemSettingsPane | null {
  if (typeof raw !== "object" || raw === null || !("pane" in raw)) {
    return null;
  }
  const pane = (raw as { pane?: unknown }).pane;
  if (typeof pane !== "string") {
    return null;
  }
  return JARVIS2_PERMISSION_SETTINGS_PANES.has(pane as SystemSettingsPane)
    ? (pane as SystemSettingsPane)
    : null;
}

export interface Jarvis2VoiceStartPermissionOutcome {
  readonly canListen: boolean;
  readonly permissions: Jarvis2PermissionSnapshot | null;
  readonly detail: string;
  readonly statusMessage: string | null;
}

/** Speech inputs this Mac helper can listen with. Cloud and Whisper stay unwired. */
export function isJarvis2WiredSpeechInput(engineId: Jarvis2SpeechInputId): boolean {
  return engineId === "apple-speech" || engineId === "parakeet-local";
}

/**
 * What `start_listening` carries for the chosen engine. "parakeet-local" names the model folder the
 * server downloaded to; the helper verifies every file against its pinned hash before listening,
 * and never falls back to Apple Speech when it cannot.
 */
export function jarvis2ListenRequest(
  engineId: Jarvis2SpeechInputId,
  modelFolder: () => string,
):
  | {
      readonly ok: true;
      readonly fields: {
        readonly engine?: "parakeet-local";
        readonly modelDirectory?: string;
      };
    }
  | { readonly ok: false; readonly message: string } {
  if (engineId === "apple-speech") return { ok: true, fields: {} };
  if (engineId === "parakeet-local") {
    return { ok: true, fields: { engine: "parakeet-local", modelDirectory: modelFolder() } };
  }
  return {
    ok: false,
    message: `Speech input engine "${engineId}" is not wired on this Mac yet. Switch Speech Input to Apple Speech in Settings > Persi Jarvis.`,
  };
}

/** The status line when the helper closes the microphone. */
export function describeJarvis2MicClosed(reason: string | null): string {
  if (reason !== null && reason.startsWith("parakeet_unavailable:")) {
    const why = reason.slice("parakeet_unavailable:".length);
    const plain =
      why === "engine_not_linked"
        ? "this build has no local speech engine"
        : why.startsWith("weights_missing") || why === "weights_path_missing"
          ? "the Parakeet model is not downloaded"
          : why.startsWith("weights_wrong")
            ? "the Parakeet model files do not match their pinned checksums"
            : why === "load_failed"
              ? "the Parakeet model could not load"
              : why;
    return `Local Parakeet speech is not available: ${plain}. The microphone stays off; Persi Jarvis does not switch to Apple Speech by itself. Type a request, or choose Apple Speech in Settings > Persi Jarvis.`;
  }
  return `Microphone closed (${reason ?? "stopped"}).`;
}

/**
 * Pure coordination for explicit user-initiated `Start with Mic`.
 * Never prompts when already granted, denied, or restricted; prompts only when `not_determined`.
 * Always falls back cleanly to text-turn mode when voice cannot start.
 */
export async function resolveVoiceStartPermissions(input: {
  readonly readPermissions: () => Promise<Jarvis2PermissionSnapshot | null>;
  readonly requestVoicePermissions?: (options?: {
    readonly includeSpeech?: boolean;
  }) => Promise<Jarvis2VoicePermissionRequestResult>;
  readonly includeSpeech?: boolean;
  readonly onPrompting?: () => void;
}): Promise<Jarvis2VoiceStartPermissionOutcome> {
  const includeSpeech = input.includeSpeech ?? true;
  let perms = await input.readPermissions();
  if (perms === null) {
    return {
      canListen: false,
      permissions: null,
      detail: "permissions_unavailable",
      statusMessage: "Could not read macOS Microphone/Speech permissions; started in text-turn mode.",
    };
  }

  const isGranted = (snapshot: Jarvis2PermissionSnapshot | null): boolean =>
    snapshot !== null &&
    snapshot.microphone === "granted" &&
    (!includeSpeech || snapshot.speechRecognition === "granted");

  if (isGranted(perms)) {
    return {
      canListen: true,
      permissions: perms,
      detail: "voice_permissions_granted",
      statusMessage: null,
    };
  }

  const speechBlocked =
    includeSpeech &&
    perms.speechRecognition !== "granted" &&
    perms.speechRecognition !== "not_determined";
  const shouldPrompt =
    !speechBlocked &&
    (perms.microphone === "not_determined" ||
      (includeSpeech &&
        perms.microphone === "granted" &&
        perms.speechRecognition === "not_determined"));

  if (shouldPrompt && input.requestVoicePermissions !== undefined) {
    input.onPrompting?.();
    let res: Jarvis2VoicePermissionRequestResult;
    try {
      res = await input.requestVoicePermissions({ includeSpeech });
    } catch (err) {
      if (err instanceof Error && err.message.startsWith("jarvis2_helper_timeout:")) {
        return {
          canListen: false,
          permissions: perms,
          detail: "voice_permission_timeout",
          statusMessage:
            "Timed out waiting for the macOS Microphone/Speech permission prompt; started in text-turn mode. Answering the late prompt later will trigger mouse takeover and stop this session; restart with Mic after allowing.",
        };
      }
      throw err;
    }
    perms = res.permissions ?? (await input.readPermissions());
    if (res.ok && isGranted(perms)) {
      return {
        canListen: true,
        permissions: perms,
        detail: res.detail,
        statusMessage: null,
      };
    }
    if (res.detail === "host_missing_voice_usage_description") {
      return {
        canListen: false,
        permissions: perms,
        detail: res.detail,
        statusMessage:
          "This app bundle is missing macOS Microphone/Speech usage descriptions; started in text-turn mode without prompting.",
      };
    }
    if (res.detail === "voice_auth_in_progress") {
      return {
        canListen: false,
        permissions: perms,
        detail: res.detail,
        statusMessage:
          "A macOS Microphone/Speech permission prompt is already open; started in text-turn mode.",
      };
    }
  }

  if (perms?.microphone === "restricted" || (includeSpeech && perms?.speechRecognition === "restricted")) {
    const which = perms?.microphone === "restricted" ? "Microphone" : "Speech Recognition";
    return {
      canListen: false,
      permissions: perms,
      detail: perms?.microphone === "restricted" ? "microphone_restricted" : "speech_restricted",
      statusMessage: `${which} access is restricted by macOS policy on this Mac; started in text-turn mode.`,
    };
  }

  if (perms?.microphone === "denied" || (includeSpeech && perms?.speechRecognition === "denied")) {
    const which =
      perms?.microphone === "denied" && includeSpeech && perms?.speechRecognition === "denied"
        ? "Microphone and Speech Recognition"
        : perms?.microphone === "denied"
          ? "Microphone"
          : "Speech Recognition";
    return {
      canListen: false,
      permissions: perms,
      detail: perms?.microphone === "denied" ? "microphone_denied" : "speech_denied",
      statusMessage: `${which} access is denied on this Mac. Open System Settings > Privacy & Security to allow it; started in text-turn mode.`,
    };
  }

  return {
    canListen: false,
    permissions: perms,
    detail: "permission_not_granted",
    statusMessage: "Microphone/Speech permission is not granted on this Mac; started in text-turn mode.",
  };
}

export class DesktopJarvis2 extends Context.Service<
  DesktopJarvis2,
  {
    readonly status: Effect.Effect<Jarvis2DesktopStatus>;
    /** The entry outside Settings: the app menu's items, on macOS. */
    readonly entry: {
      /** "Talk to Persi Jarvis": the same toggle as the talk shortcut. */
      readonly talk: () => Promise<void>;
      /** Whether the menu items show now: Jarvis 2 is on. */
      readonly menuVisible: () => boolean;
      /** How a press that needs Settings opens it; the menu provides this. */
      readonly setOpenSettings: (open: () => void) => void;
    };
  }
>()("@specweave-studio/desktop/jarvis2/Jarvis2DesktopService/DesktopJarvis2") {}

/** The registry the talk shortcut uses: the app's one registry, or a fake in tests. */
export class Jarvis2ShortcutRegistryRef extends Context.Reference<() => Jarvis2ShortcutRegistry>(
  "@specweave-studio/desktop/jarvis2/Jarvis2DesktopService/Jarvis2ShortcutRegistryRef",
  { defaultValue: () => appGlobalShortcuts },
) {}

/** Menu item ids for the Jarvis 2 entry, so the service can show them only while it is on. */
export const JARVIS2_MENU_ITEM_IDS = {
  talk: "jarvis2-talk",
  typeRequest: "jarvis2-type-request",
} as const;
/** The renderer action that opens the typed-request panel. */
export const JARVIS2_TYPE_REQUEST_ACTION = "jarvis2-type-request";

function setJarvis2MenuItemsVisible(visible: boolean): void {
  try {
    const menu = Electron.Menu?.getApplicationMenu?.();
    for (const id of Object.values(JARVIS2_MENU_ITEM_IDS)) {
      const item = menu?.getMenuItemById(id);
      if (item) item.visible = visible;
    }
  } catch {
    // The menu is best-effort; the Settings card stays the way in.
  }
}

/** The talk shortcut preference in a `GET /api/jarvis2/config` answer, or null. */
export function talkShortcutPreferenceOf(value: unknown): Jarvis2TalkShortcutPreference | null {
  if (typeof value !== "object" || value === null || !("talkShortcut" in value)) return null;
  const pref = (value as { readonly talkShortcut?: unknown }).talkShortcut;
  if (typeof pref !== "object" || pref === null) return null;
  const { accelerator, source, persiJarvis } = pref as Record<string, unknown>;
  if (typeof accelerator !== "string") return null;
  if (source !== "jarvis2" && source !== "persi-jarvis" && source !== "default") return null;
  const legacy =
    typeof persiJarvis === "object" && persiJarvis !== null
      ? (persiJarvis as { readonly enabled?: unknown; readonly shortcut?: unknown })
      : null;
  return {
    accelerator,
    source,
    persiJarvis:
      legacy === null
        ? null
        : {
            enabled: legacy.enabled === true,
            shortcut: typeof legacy.shortcut === "string" ? legacy.shortcut : null,
          },
  };
}

const make = Effect.gen(function* () {
  const hostEnv = yield* HostProcessEnvironment;
  const hostPlatform = yield* HostProcessPlatform;
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const baseIpc = yield* DesktopIpc.DesktopIpc;
  const electronWindow = yield* ElectronWindow.ElectronWindow;
  // The entry outside Settings runs the very same handlers (and so the same gates) as Settings.
  const entryHandlers = new Map<string, (raw: unknown) => Effect.Effect<unknown, never, never>>();
  // Every Jarvis 2 channel answers only the main frame of Persi's own app windows. The shared
  // IPC gate also admits installed pages' windows, which must never start, steer or approve.
  const ipc: typeof baseIpc = {
    ...baseIpc,
    handle: (input) => {
      entryHandlers.set(
        input.channel,
        input.handler as (raw: unknown) => Effect.Effect<unknown, never, never>,
      );
      return baseIpc.handle({
        ...input,
        handler: (raw, event) =>
          Effect.flatMap(electronWindow.appWindows, (windows) =>
            event !== undefined && DesktopIpc.isAppWindowSender(windows, event)
              ? input.handler(raw, event)
              : Effect.succeed(forbiddenSender),
          ),
      });
    },
  };
  const shortcutRegistry = yield* Jarvis2ShortcutRegistryRef;
  const shell = yield* ElectronShell.ElectronShell;
  const place = yield* makeLocalPlace;
  const localAuth = yield* DesktopLocalEnvironmentAuth.DesktopLocalEnvironmentAuth;
  const clock = yield* Clock.Clock;
  const nowMs = () => clock.currentTimeMillisUnsafe();
  // Jarvis 2 moves within Persi only through the main window's menu-action channel.
  const desktopWindow = yield* Effect.serviceOption(DesktopWindow);
  const runDesktopEffect = Effect.runPromiseWith(yield* Effect.context<never>());

  const hardDisabled = isJarvis2HardDisabled(hostEnv);
  const platform = platformRolloutFor(hostPlatform);
  const gateLock = createLiveControlGateLock();

  // Filled from the server's effective state on the first config read (env flag included there).
  let previewEnabledCached = false;
  let sessionRunning = false;
  let startupInFlightToken: number | null = null;
  let startupHelperExitedToken: number | null = null;
  let activeSessionToken = 0;
  let activeSessionLease: Jarvis2ControlLease | null = null;
  let helperProcess: Jarvis2NativeProcess | null = null;
  let helperAdapter: Jarvis2PlatformAdapter | null = null;
  let voiceCoordinator: Jarvis2VoiceCoordinator | null = null;
  let turnEngine: Jarvis2TurnEngine | null = null;
  let speechDoneWaiter: (() => void) | null = null;
  let activeAudioChild: NodeChildProcess.ChildProcess | null = null;
  let stopInFlight: Promise<void> | null = null;
  let approvalSeq = 0;
  let audioSeq = 0;
  /** Ids for requests sent to the helper here: two in the same millisecond must differ. */
  let helperRequestSeq = 0;
  /** The session a typed turn started for itself, which ends with that turn. */
  let temporaryTurnToken: number | null = null;
  let openSettingsFromEntry: () => void = () => undefined;
  let menuVisible = false;
  /** Sends one content-free turn timing to the local server; set once the server is reachable. */
  let recordTurnTimings: ((draft: Jarvis2TurnTimingDraft) => void) | null = null;
  /** When the first partial transcript of the utterance in progress arrived. */
  let speechStartMs: number | null = null;

  const pendingApprovals = new Map<
    string,
    {
      readonly resolve: (result: Jarvis2PhysicalApprovalResult) => void;
      readonly timer: ReturnType<typeof setTimeout>;
      readonly cleanup: () => void;
    }
  >();

  const resolvePendingApproval = (
    approvalId: string,
    result: Jarvis2PhysicalApprovalResult,
  ): boolean => {
    const entry = pendingApprovals.get(approvalId);
    if (!entry) return false;
    pendingApprovals.delete(approvalId);
    clearTimeout(entry.timer);
    entry.cleanup();
    entry.resolve(result);
    return true;
  };

  const cancelAllPendingApprovals = () => {
    for (const id of Array.from(pendingApprovals.keys())) {
      resolvePendingApproval(id, { approved: false, method: "cancelled" });
    }
  };

  const stopCloudAudioPlayback = () => {
    const child = activeAudioChild;
    activeAudioChild = null;
    if (child && !child.killed) {
      try {
        child.kill("SIGTERM");
      } catch {
        // ignore
      }
    }
  };

  const currentAppWindows = (): readonly Electron.BrowserWindow[] => {
    try {
      return Effect.runSync(electronWindow.appWindows);
    } catch {
      return [];
    }
  };

  const emitEvent = (
    kind: DesktopJarvis2Event["kind"],
    detail: string,
    extra?: Pick<DesktopJarvis2Event, "approval" | "state">,
  ) => {
    broadcastJarvis2Event(currentAppWindows(), {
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
    signal?: AbortSignal,
  ): Effect.Effect<DesktopJarvis2Result> =>
    Effect.gen(function* () {
      if (hardDisabled) return { ok: false, error: "jarvis2_disabled" } as const;
      const found = yield* place.pipe(Effect.orElseSucceed(() => null));
      if (found === null) return { ok: false, error: "local_server_unavailable" } as const;
      const bearerToken = yield* localAuth.getBearerToken.pipe(Effect.orElseSucceed(() => null));
      if (bearerToken === null) return { ok: false, error: "local_auth_unavailable" } as const;
      return yield* Effect.promise(() =>
        callLocalServerJson({
          place: found,
          bearerToken,
          method,
          path,
          body,
          ...(signal !== undefined ? { signal } : {}),
        }),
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
        previewEnabledCached = cfg.previewEnabled;
        syncTalkShortcut(cfg, raw.value);
        return { config: cfg, raw };
      }
      return { config: JARVIS2_DEFAULT_CONFIG, raw };
    });

  const ensureHelperBinary = async (): Promise<string | null> =>
    resolveJarvis2NativeBinary({
      resourcesPath: environment.resourcesPath,
      repoRoot: environment.isPackaged ? undefined : environment.rootDir,
      // A packaged app runs only its own signed helper; the override is for dev checkouts.
      overridePath: environment.isPackaged ? undefined : hostEnv.JARVIS2_HELPER_PATH,
    });

  const playCloudAudioBase64 = async (
    audioBase64: string,
    mimeType: string,
    signal?: AbortSignal,
  ): Promise<void> => {
    if (signal?.aborted) return;
    const ext = mimeType.includes("wav") ? "wav" : "mp3";
    const tmpPath = NodePath.join(
      NodeOS.tmpdir(),
      `persi-jarvis2-tts-${process.pid}-${++audioSeq}.${ext}`,
    );
    await NodeFSP.writeFile(tmpPath, Buffer.from(audioBase64, "base64"), { mode: 0o600 });
    try {
      if (signal?.aborted) return;
      await new Promise<void>((resolve) => {
        const child = NodeChildProcess.spawn("/usr/bin/afplay", [tmpPath], {
          stdio: "ignore",
        });
        activeAudioChild = child;
        const onAbort = () => {
          stopCloudAudioPlayback();
        };
        const finish = () => {
          signal?.removeEventListener("abort", onAbort);
          if (activeAudioChild === child) activeAudioChild = null;
          resolve();
        };
        signal?.addEventListener("abort", onAbort, { once: true });
        child.once("exit", finish);
        child.once("error", finish);
      });
    } finally {
      await NodeFSP.unlink(tmpPath).catch(() => {});
    }
  };

  const stopSessionAsync = async (
    reason?: string,
    options?: { readonly skipEngineTakeover?: boolean; readonly expectedSessionToken?: number },
  ): Promise<void> => {
    if (
      options?.expectedSessionToken !== undefined &&
      options.expectedSessionToken !== activeSessionToken
    ) {
      return;
    }
    if (stopInFlight !== null) {
      await stopInFlight;
      return;
    }

    // Advance session token immediately so any in-flight startup build or cloud TTS reply is invalidated.
    activeSessionToken += 1;

    const doStop = async () => {
      const engine = turnEngine;
      const proc = helperProcess;
      const adapter = helperAdapter;
      const voice = voiceCoordinator;
      const lease = activeSessionLease;

      // Clear session references immediately so concurrent turns or callbacks see stopped state.
      sessionRunning = false;
      turnEngine = null;
      helperProcess = null;
      helperAdapter = null;
      voiceCoordinator = null;
      activeSessionLease = null;

      cancelAllPendingApprovals();
      stopCloudAudioPlayback();
      if (speechDoneWaiter !== null) {
        const done = speechDoneWaiter;
        speechDoneWaiter = null;
        done();
      }

      // Abort any in-flight turn/planner call BEFORE stopping the native helper.
      if (!options?.skipEngineTakeover && engine) {
        try {
          await engine.triggerTakeover("stop_button");
        } catch {
          // ignore
        }
      }
      try {
        await voice?.stopAll();
      } catch {
        // ignore
      }
      if (proc?.running) {
        try {
          await adapter?.hideApproval?.();
          await adapter?.stopTakeoverMonitor?.();
          await adapter?.hideHud?.();
        } catch {
          // ignore
        }
      }
      try {
        await proc?.stop();
      } catch {
        // ignore
      }

      // Release ONLY this session's lease so a late stop can never free a newer session's gate.
      // A helper that ended with a click, keys, drag or draw unanswered may have left input
      // down: the gate keeps that (`[]`, which key is unknown) until the person releases it.
      lease?.release(proc?.mayHaveLeftInputHeld === true ? [] : null);
      emitEvent("status", reason ?? "Persi Jarvis stopped.");
    };

    stopInFlight = doStop().finally(() => {
      stopInFlight = null;
    });
    await stopInFlight;
  };

  const buildDesktopRuntime = async (
    config: Jarvis2Config,
    sessionToken: number,
    runServerTurn: (
      payload: Record<string, unknown>,
      signal: AbortSignal,
    ) => Promise<DesktopJarvis2Result>,
    runServerSpeak: (
      payload: Record<string, unknown>,
      signal?: AbortSignal,
    ) => Promise<DesktopJarvis2Result>,
  ): Promise<{ readonly ok: true } | { readonly ok: false; readonly error: string }> => {
    const binPath = await ensureHelperBinary();
    if (!binPath) {
      return { ok: false, error: "jarvis2_native_helper_missing" };
    }
    if (sessionToken !== activeSessionToken || !previewEnabledCached) {
      return { ok: false, error: "cancelled_during_startup" };
    }

    const proc = new Jarvis2NativeProcess(binPath, hostEnv);
    proc.start();
    const adapter = createMacHelperAdapter(proc, { nowMs });

    const voice = new Jarvis2VoiceCoordinator({
      transport: {
        startListening: async (engineId) => {
          const listen = jarvis2ListenRequest(engineId, () =>
            localSpeechModelFolder(environment.baseDir),
          );
          if (!listen.ok) {
            emitEvent("error", listen.message);
            throw new Error(`speech_input_unavailable:${engineId}`);
          }
          const res = await proc.send({
            id: `listen-on-${++helperRequestSeq}`,
            op: "start_listening",
            ...listen.fields,
          });
          if (res.event === "response" && !res.ok) {
            throw new Error(res.detail);
          }
        },
        stopListening: async () => {
          await proc.send({ id: `listen-off-${++helperRequestSeq}`, op: "stop_listening" });
        },
        speak: async (engineId, text, voiceName, signal) => {
          if (signal?.aborted || sessionToken !== activeSessionToken || !sessionRunning) {
            return;
          }
          if (engineId === "local-neural-tts") {
            emitEvent(
              "error",
              "Local neural TTS weights are not installed on this Mac. Switch Output Voice to macOS AVSpeech or configure a cloud voice.",
            );
            return;
          }
          if (engineId === "elevenlabs-tts" || engineId === "openai-tts") {
            const synth = await runServerSpeak(
              {
                text,
                ...(voiceName ? { voiceName } : {}),
              },
              signal,
            );
            if (signal?.aborted || sessionToken !== activeSessionToken || !sessionRunning) {
              return;
            }
            if (!synth.ok) {
              emitEvent("error", `Cloud voice unavailable (${synth.error}).`);
              return;
            }
            const payload = synth.value as {
              readonly ok?: boolean;
              readonly audioBase64?: string;
              readonly mimeType?: string;
              readonly error?: string;
            };
            if (!payload.ok || typeof payload.audioBase64 !== "string") {
              emitEvent("error", `Cloud voice synthesis failed (${payload.error ?? "unknown"}).`);
              return;
            }
            if (signal?.aborted || sessionToken !== activeSessionToken || !sessionRunning) {
              return;
            }
            await playCloudAudioBase64(
              payload.audioBase64,
              payload.mimeType ?? "audio/mpeg",
              signal,
            );
            return;
          }

          if (signal?.aborted || sessionToken !== activeSessionToken || !sessionRunning) {
            return;
          }
          // Ends on speech_done, abort, a refused or failed send, or the fallback timer.
          let endWait: () => void = () => undefined;
          const waitDone = new Promise<void>((resolve) => {
            const finish = () => {
              clearTimeout(fallbackTimer);
              signal?.removeEventListener("abort", finish);
              if (speechDoneWaiter === finish) speechDoneWaiter = null;
              resolve();
            };
            const fallbackTimer = setTimeout(
              finish,
              Math.min(20_000, Math.max(2_500, text.length * 110)),
            );
            signal?.addEventListener("abort", finish, { once: true });
            speechDoneWaiter = finish;
            endWait = finish;
          });
          try {
            const sent = await proc.send({
              id: `speak-${++helperRequestSeq}`,
              op: "speak",
              text,
              voiceName,
            });
            if (sent.event === "response" && !sent.ok) endWait();
          } catch (err) {
            endWait();
            throw err;
          }
          await waitDone;
        },
        stopSpeaking: async () => {
          stopCloudAudioPlayback();
          if (speechDoneWaiter !== null) {
            const done = speechDoneWaiter;
            speechDoneWaiter = null;
            done();
          }
          if (proc.running) {
            await proc.send({ id: `stop-speak-${++helperRequestSeq}`, op: "stop_speaking" });
          }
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
      sessionOwnedLock: true,
      textParser: config.textParser,
      speakReplies: config.speakReplies,
      nowMs,
      homeDirectory: NodeOS.homedir(),
      onTurnTimings: (draft) => recordTurnTimings?.(draft),
      onSessionStop: (reason) => {
        if (turnEngine === engine) {
          void stopSessionAsync(`Halted by ${reason}.`, { skipEngineTakeover: true, expectedSessionToken: sessionToken });
        }
      },
      onStepProgress: (progress) => {
        const note = progress.note.trim();
        const planned = `${progress.actionCount} action${progress.actionCount === 1 ? "" : "s"} planned`;
        const next = progress.final ? "" : " (will look again)";
        emitEvent("status", `Step ${progress.step}: ${note.length > 0 ? note : planned}${next}`);
      },
      requestPlan: async ({ transcript, look, cachedLayout, signal, stepIndex, stepHistory }) => {
        emitEvent(
          "look",
          `Looked at ${look.appName}${look.windowTitle ? ` (${look.windowTitle})` : ""} in ${look.captureMs ?? 0}ms`,
        );
        const res = await runServerTurn(
          {
            transcript,
            activeApp: look.appName,
            bundleId: look.bundleId,
            windowTitle: look.windowTitle,
            axSummary: look.axSummary,
            ...(cachedLayout ? { layoutSummary: cachedLayout.summary } : {}),
            hasScreenshot: look.hasScreenshot,
            ...(look.screenshotBase64 ? { screenshotBase64: look.screenshotBase64 } : {}),
            viewportWidth: look.viewportWidth,
            viewportHeight: look.viewportHeight,
            ...(look.imageWidth !== undefined ? { imageWidth: look.imageWidth } : {}),
            ...(look.imageHeight !== undefined ? { imageHeight: look.imageHeight } : {}),
            ...(stepIndex > 1 ? { stepIndex, stepHistory } : {}),
          },
          signal,
        );
        return decodeServerTurnResultToPlan(res);
      },
      navigatePersi: async (destinationId, signal) => {
        const destination = persiDestinationById(destinationId);
        if (destination === null) return { ok: false, detail: "persi_destination_not_allowed" };
        if (Option.isNone(desktopWindow)) {
          return { ok: false, detail: "persi_navigation_unavailable" };
        }
        // Last check before the dispatch: a stop, takeover or newer session wins.
        if (
          signal.aborted ||
          engine.isStopped ||
          turnEngine !== engine ||
          sessionToken !== activeSessionToken ||
          !sessionRunning
        ) {
          return { ok: false, detail: "cancelled" };
        }
        await runDesktopEffect(
          desktopWindow.value.dispatchMenuAction(jarvis2NavigateMenuAction(destination.id), {
            reveal: true,
            target: "main",
          }),
        );
        return { ok: true, detail: `navigated:${destination.id}` };
      },
      awaitPhysicalApproval: async (action, reason, signal, providedSummary) => {
        if (signal.aborted) {
          return { approved: false, method: "cancelled" };
        }
        return await new Promise<Jarvis2PhysicalApprovalResult>((resolve) => {
          const id = `j2-approve-${++approvalSeq}`;
          const summary = providedSummary ?? formatJarvis2ApprovalSummary(action);
          const onAbort = () => {
            resolvePendingApproval(id, { approved: false, method: "cancelled" });
          };
          const cleanup = () => {
            signal.removeEventListener("abort", onAbort);
            if (proc.running) {
              void adapter.hideApproval?.().catch(() => {});
            }
          };
          const timer = setTimeout(() => {
            resolvePendingApproval(id, { approved: false, method: "timeout" });
          }, APPROVAL_TIMEOUT_MS);
          pendingApprovals.set(id, { resolve, timer, cleanup });
          signal.addEventListener("abort", onAbort, { once: true });

          // Prefer the non-activating floating HUD so target app focus never changes.
          if (proc.running) {
            void adapter.showApproval?.(id, summary, reason).catch(() => {});
          }
          emitEvent("approval_needed", reason, {
            approval: { id, actionKind: action.kind, summary, reason },
          });
        });
      },
    });

    proc.onEvent((nativeEvent) => {
      // A stopped or replaced helper can still drain buffered stdout; its events belong to no session.
      if (helperProcess !== proc || sessionToken !== activeSessionToken) return;
      if (nativeEvent.event === "speech_done") {
        if (speechDoneWaiter !== null) {
          const done = speechDoneWaiter;
          speechDoneWaiter = null;
          done();
        }
        return;
      }
      if (nativeEvent.event === "approval_response") {
        resolvePendingApproval(nativeEvent.approvalId, {
          approved: nativeEvent.approved,
          method: nativeEvent.approved ? "physical_click" : "cancelled",
        });
        return;
      }
      if (nativeEvent.event === "takeover") {
        emitEvent("takeover", `User takeover (${nativeEvent.reason}): halted immediately.`);
        void engine.triggerTakeover(nativeEvent.reason);
        return;
      }
      if (nativeEvent.event === "mic_state") {
        if (nativeEvent.listening) {
          voice.markMicOpen();
        } else {
          speechStartMs = null;
          voice.markMicClosed();
        }
        emitEvent(
          "status",
          nativeEvent.listening
            ? "Microphone listening."
            : describeJarvis2MicClosed(nativeEvent.reason ?? null),
        );
        return;
      }
      if (nativeEvent.event === "transcript") {
        emitEvent("transcript", nativeEvent.text);
        if (nativeEvent.text.trim().length > 0) {
          if (nativeEvent.isFinal) {
            const speechMs = speechStartMs === null ? undefined : nowMs() - speechStartMs;
            speechStartMs = null;
            void engine
              .handleUtterance(nativeEvent.text, {
                isPartial: false,
                ...(speechMs !== undefined ? { speechMs } : {}),
              })
              .then((outcome) => {
              emitEvent("turn_result", `${outcome.status}: ${outcome.replyText}`);
            });
          } else {
            speechStartMs ??= nowMs();
            // Forward partials so spoken "stop" / "cancel" / "halt" interrupts in-flight turns immediately.
            void engine.handleUtterance(nativeEvent.text, { isPartial: true });
          }
        }
      }
    });

    proc.onExit((code) => {
      if (helperProcess === proc) {
        if (startupInFlightToken === sessionToken) {
          startupHelperExitedToken = sessionToken;
        }
        void stopSessionAsync(
          `Native helper exited unexpectedly (code=${code ?? "null"}).`,
          { expectedSessionToken: sessionToken },
        );
      }
    });

    helperProcess = proc;
    helperAdapter = adapter;
    voiceCoordinator = voice;
    turnEngine = engine;
    return { ok: true };
  };

  yield* Effect.addFinalizer(() => Effect.promise(() => stopSessionAsync("App closing.")));

  // Set inside the macOS block below, where the start handler lives.
  let toggleFromEntry: () => Promise<void> = async () => undefined;
  const talkShortcut = makeJarvis2TalkShortcut({
    registry: shortcutRegistry,
    platform: hostPlatform,
    onPress: () => {
      void toggleFromEntry();
    },
    onChanged: (state) => {
      if (state.kind === "in_use" || state.kind === "held_by_persi_jarvis") {
        emitEvent("status", `Talk shortcut ${state.accelerator} is not active: ${talkShortcut.status().message ?? "in use"}`);
      }
    },
  });
  // Quit and teardown let go of exactly the chord Jarvis 2 registered.
  yield* Effect.addFinalizer(() => Effect.sync(() => talkShortcut.release()));
  function syncTalkShortcut(config: Jarvis2Config, value: unknown): void {
    if (hardDisabled || platform.platform !== "macos") return;
    const enabled = config.previewEnabled;
    try {
      talkShortcut.sync({ enabled, preference: talkShortcutPreferenceOf(value) });
    } catch {
      // A failed registration leaves the in-app entry working.
    }
    if (menuVisible !== enabled) {
      menuVisible = enabled;
      setJarvis2MenuItemsVisible(enabled);
    }
  }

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
    talkShortcut: talkShortcut.status(),
  });

  if (platform.platform === "macos" && !hardDisabled) {
    const context = yield* Effect.context<never>();
    const runServerTurnAsync = (payload: Record<string, unknown>, signal: AbortSignal) =>
      Effect.runPromiseWith(context)(serverRequest("POST", JARVIS2_ROUTES.turn, payload, signal));
    const runServerSpeakAsync = (payload: Record<string, unknown>, signal?: AbortSignal) =>
      Effect.runPromiseWith(context)(serverRequest("POST", JARVIS2_ROUTES.speak, payload, signal));
    const runEntryHandler = async (channel: string, raw?: unknown): Promise<DesktopJarvis2Result> => {
      const handler = entryHandlers.get(channel);
      if (handler === undefined) return { ok: false, error: "entry_unavailable" };
      try {
        return (await Effect.runPromiseWith(context)(handler(raw))) as DesktopJarvis2Result;
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : "entry_failed" };
      }
    };
    const talkToggle = makeJarvis2TalkToggle({
      readGate: async () => {
        const { config, raw } = await Effect.runPromiseWith(context)(readConfigSnapshot());
        return {
          enabled: raw.ok && (config.previewEnabled),
          consentValid: jarvis2ConsentValidOf(raw),
        };
      },
      isActive: () => sessionRunning || startupInFlightToken !== null || activeSessionLease !== null,
      // The Settings start handler: same lease, gates and startup checks. `prompt: false` keeps
      // macOS permission prompts on the explicit Start with Mic path only.
      start: () => runEntryHandler(IpcChannels.JARVIS2_START_CHANNEL, { listen: true, prompt: false }),
      stop: () => stopSessionAsync("Stopped by the talk shortcut."),
      notify: (kind, detail) => emitEvent(kind, detail),
      openSettings: () => openSettingsFromEntry(),
    });
    toggleFromEntry = async () => {
      await talkToggle.toggle();
    };
    // The menu and the shortcut need the app ready and this Mac's service up; try a few times.
    let shortcutTries = 0;
    let shortcutRetry: ReturnType<typeof setTimeout> | undefined;
    let shortcutCancelled = false;
    const firstShortcutSync = async () => {
      if (shortcutCancelled) return;
      const { raw } = await Effect.runPromiseWith(context)(readConfigSnapshot());
      if (shortcutCancelled || raw.ok) return;
      if (++shortcutTries < 8) shortcutRetry = setTimeout(() => void firstShortcutSync(), 15_000);
    };
    const whenReady = (() => {
      try {
        return Electron.app?.whenReady?.();
      } catch {
        return undefined;
      }
    })();
    if (whenReady !== undefined) void whenReady.then(firstShortcutSync).catch(() => undefined);
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        shortcutCancelled = true;
        clearTimeout(shortcutRetry);
      }),
    );
    // Like classic Persi Jarvis: a lock, sleep or user switch ends the session at once, so no
    // turn keeps acting on a Mac nobody is watching.
    const stopOnLeave = () => {
      if (sessionRunning || activeSessionLease !== null || startupInFlightToken !== null) {
        void stopSessionAsync("Persi Jarvis stopped because this Mac locked, slept or switched user.");
      }
    };
    try {
      Electron.powerMonitor.on("lock-screen", stopOnLeave);
      Electron.powerMonitor.on("suspend", stopOnLeave);
      Electron.powerMonitor.on("user-did-resign-active", stopOnLeave);
    } catch {
      // No power monitor (tests): the start and turn checks still refuse a locked Mac.
    }
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        try {
          Electron.powerMonitor.removeListener("lock-screen", stopOnLeave);
          Electron.powerMonitor.removeListener("suspend", stopOnLeave);
          Electron.powerMonitor.removeListener("user-did-resign-active", stopOnLeave);
        } catch {
          // ignore
        }
      }),
    );
    recordTurnTimings = (draft) => {
      void Effect.runPromiseWith(context)(
        serverRequest("POST", JARVIS2_ROUTES.timings, { ...draft }),
      ).catch(() => {});
    };

    yield* ipc.handle({
      channel: IpcChannels.JARVIS2_STATUS_CHANNEL,
      handler: () =>
        Effect.gen(function* () {
          const { config } = yield* readConfigSnapshot();
          previewEnabledCached = config.previewEnabled;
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
            if (!config.previewEnabled && (sessionRunning || activeSessionLease !== null)) {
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
        Effect.gen(function* () {
          const { config } = yield* readConfigSnapshot();
          if (!config.previewEnabled) {
            return { ok: false, error: "jarvis2_preview_disabled" } satisfies DesktopJarvis2Result;
          }
          return yield* Effect.promise(async (): Promise<DesktopJarvis2Result> => {
            if (helperAdapter?.permissions) {
              const perms = await helperAdapter.permissions();
              return perms
                ? { ok: true, value: perms }
                : { ok: false, error: "permissions_unavailable" };
            }
            // Non-prompting one-shot probe without keeping a helper process running.
            const binPath = await ensureHelperBinary();
            if (!binPath) return { ok: false, error: "jarvis2_native_helper_missing" };
            const probe = new Jarvis2NativeProcess(binPath, hostEnv);
            probe.start();
            try {
              const adapter = createMacHelperAdapter(probe, { nowMs });
              const perms: Jarvis2PermissionSnapshot | null =
                (await adapter.permissions?.()) ?? null;
              return perms
                ? { ok: true, value: perms }
                : { ok: false, error: "permissions_unavailable" };
            } finally {
              await probe.stop();
            }
          });
        }),
    });

    yield* ipc.handle({
      channel: IpcChannels.JARVIS2_OPEN_PERMISSION_SETTINGS_CHANNEL,
      handler: (raw) =>
        Effect.gen(function* () {
          const { config } = yield* readConfigSnapshot();
          if (!config.previewEnabled) {
            return { ok: false, error: "jarvis2_preview_disabled" } satisfies DesktopJarvis2Result;
          }
          const pane = parseJarvis2PermissionSettingsPane(raw);
          if (pane === null) {
            return { ok: false, error: "invalid_permission_pane" } satisfies DesktopJarvis2Result;
          }
          const opened = yield* shell.openSystemSettings(pane);
          return opened
            ? ({ ok: true, value: { pane } } satisfies DesktopJarvis2Result)
            : ({ ok: false, error: "open_settings_failed" } satisfies DesktopJarvis2Result);
        }),
    });

    yield* ipc.handle({
      channel: IpcChannels.JARVIS2_START_CHANNEL,
      handler: (raw) =>
        Effect.gen(function* () {
          const { config, raw: configRaw } = yield* readConfigSnapshot();
          if (!config.previewEnabled) {
            return { ok: false, error: "jarvis2_preview_disabled" } satisfies DesktopJarvis2Result;
          }
          // A typed turn's own session ends with the turn: it is not a session to join.
          if (temporaryTurnToken !== null && temporaryTurnToken === activeSessionToken) {
            return { ok: false, error: "jarvis2_turn_in_progress" } satisfies DesktopJarvis2Result;
          }
          if (sessionRunning) {
            return { ok: true, value: getStatusSync() } satisfies DesktopJarvis2Result;
          }
          if (!jarvis2ConsentValidOf(configRaw)) {
            return { ok: false, error: "consent_required" } satisfies DesktopJarvis2Result;
          }
          const refusal = jarvis2ControlRefusal();
          if (refusal !== null) {
            return { ok: false, error: refusal } satisfies DesktopJarvis2Result;
          }
          const lease = gateLock.acquireLease("jarvis2");
          if (lease === null) {
            return {
              ok: false,
              error: jarvis2LeaseRefusal(),
            } satisfies DesktopJarvis2Result;
          }
          const mySessionToken = ++activeSessionToken;
          activeSessionLease = lease;
          startupInFlightToken = mySessionToken;
          startupHelperExitedToken = null;
          const startupAbortError = () =>
            startupHelperExitedToken === mySessionToken
              ? "helper_exited_during_startup"
              : "cancelled_during_startup";

          const listenRequested =
            typeof raw === "object" &&
            raw !== null &&
            "listen" in raw &&
            (raw as { listen?: unknown }).listen === true;
          // The talk shortcut and menu pass `prompt: false`: they never open a macOS prompt.
          const promptAllowed = !(
            typeof raw === "object" &&
            raw !== null &&
            (raw as { prompt?: unknown }).prompt === false
          );

          return yield* Effect.promise(async (): Promise<DesktopJarvis2Result> => {
            try {
              const built = await buildDesktopRuntime(
                config,
                mySessionToken,
                runServerTurnAsync,
                runServerSpeakAsync,
              );
              // A dev compile of the helper can span a lock or a new remote view.
              const lateRefusal = built.ok ? jarvis2ControlRefusal() : null;
              if (
                !built.ok ||
                lateRefusal !== null ||
                mySessionToken !== activeSessionToken ||
                !previewEnabledCached
              ) {
                // Stop the spawned helper before the gate opens to anyone else.
                if (built.ok) {
                  await stopSessionAsync("Cancelled during startup.", {
                    expectedSessionToken: mySessionToken,
                  });
                }
                if (activeSessionLease === lease) activeSessionLease = null;
                lease.release();
                return {
                  ok: false,
                  error: built.ok ? (lateRefusal ?? startupAbortError()) : built.error,
                };
              }
              sessionRunning = true;
              const abortIfStartupInterrupted = async (): Promise<
                { readonly ok: false; readonly error: string } | null
              > => {
                if (
                  mySessionToken !== activeSessionToken ||
                  !sessionRunning ||
                  !previewEnabledCached
                ) {
                  if (mySessionToken === activeSessionToken) {
                    await stopSessionAsync("Cancelled during startup.", {
                      expectedSessionToken: mySessionToken,
                    });
                  } else if (stopInFlight !== null) {
                    await stopInFlight;
                  }
                  return { ok: false, error: startupAbortError() };
                }
                return null;
              };
              let hudLabel = "Persi Jarvis - Ready";
              let startListeningAfterMonitor = false;
              if (listenRequested) {
                if (!isJarvis2WiredSpeechInput(config.speechInput)) {
                  emitEvent(
                    "status",
                    `Speech input engine "${config.speechInput}" is not wired on this Mac yet. Switch Speech Input to Apple Speech in Settings > Persi Jarvis; started in text-turn mode.`,
                  );
                  hudLabel = "Persi Jarvis - Ready (mic unavailable)";
                } else {
                  // Only user-initiated `Start with Mic` may trigger macOS voice authorization,
                  // and only when status is `not_determined` on a host declaring usage strings.
                  // Takeover monitoring starts AFTER permissions resolve so moving the mouse
                  // to click "Allow" on the macOS prompt cannot trigger takeover and kill the helper.
                  const voicePerm = await resolveVoiceStartPermissions({
                    readPermissions: async () => (await helperAdapter?.permissions?.()) ?? null,
                    ...(helperAdapter?.requestVoicePermissions && promptAllowed
                      ? { requestVoicePermissions: helperAdapter.requestVoicePermissions }
                      : {}),
                    // Local Parakeet needs only the microphone, never Speech Recognition.
                    includeSpeech: config.speechInput === "apple-speech",
                    onPrompting: () => {
                      emitEvent(
                        "status",
                        "Requesting macOS Microphone and Speech Recognition permission...",
                      );
                    },
                  });
                  const abortedAfterPermissions = await abortIfStartupInterrupted();
                  if (abortedAfterPermissions) return abortedAfterPermissions;
                  if (voicePerm.canListen) {
                    startListeningAfterMonitor = true;
                  } else if (voicePerm.statusMessage) {
                    emitEvent("status", voicePerm.statusMessage);
                  }
                }
              }
              const abortedBeforeMonitor = await abortIfStartupInterrupted();
              if (abortedBeforeMonitor) return abortedBeforeMonitor;
              await helperAdapter?.startTakeoverMonitor?.();
              const abortedAfterMonitor = await abortIfStartupInterrupted();
              if (abortedAfterMonitor) return abortedAfterMonitor;
              if (startListeningAfterMonitor) {
                try {
                  await voiceCoordinator?.startSession();
                  hudLabel = "Persi Jarvis - Listening";
                } catch {
                  hudLabel = "Persi Jarvis - Ready (mic unavailable)";
                }
                const abortedAfterListening = await abortIfStartupInterrupted();
                if (abortedAfterListening) return abortedAfterListening;
              }
              await helperAdapter?.showHud?.(hudLabel);
              const abortedAfterHud = await abortIfStartupInterrupted();
              if (abortedAfterHud) return abortedAfterHud;
              if (startupInFlightToken === mySessionToken) {
                startupInFlightToken = null;
              }
              emitEvent("status", "Persi Jarvis is active.");
              return { ok: true, value: getStatusSync() };
            } catch (err) {
              if (mySessionToken !== activeSessionToken) {
                if (stopInFlight !== null) {
                  await stopInFlight;
                }
                return { ok: false, error: startupAbortError() };
              }
              await stopSessionAsync("Failed to start Persi Jarvis.", { expectedSessionToken: mySessionToken });
              return {
                ok: false,
                error: err instanceof Error ? err.message : "start_failed",
              };
            } finally {
              if (startupInFlightToken === mySessionToken) {
                startupInFlightToken = null;
              }
            }
          });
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
          const { config, raw: configRaw } = yield* readConfigSnapshot();
          if (!config.previewEnabled) {
            return { ok: false, error: "jarvis2_preview_disabled" } satisfies DesktopJarvis2Result;
          }
          if (startupInFlightToken !== null) {
            return { ok: false, error: "jarvis2_starting_up" } satisfies DesktopJarvis2Result;
          }
          if (!jarvis2ConsentValidOf(configRaw)) {
            return { ok: false, error: "consent_required" } satisfies DesktopJarvis2Result;
          }
          const refusal = jarvis2ControlRefusal();
          if (refusal !== null) {
            return { ok: false, error: refusal } satisfies DesktopJarvis2Result;
          }
          // Another typed turn's session ends with that turn, and would cut this one off.
          if (temporaryTurnToken !== null && temporaryTurnToken === activeSessionToken) {
            return { ok: false, error: "jarvis2_turn_in_progress" } satisfies DesktopJarvis2Result;
          }

          const temporarySession = !sessionRunning;
          let tempLease: Jarvis2ControlLease | null = null;
          let mySessionToken = activeSessionToken;
          if (temporarySession) {
            tempLease = gateLock.acquireLease("jarvis2");
            if (tempLease === null) {
              return {
                ok: false,
                error: jarvis2LeaseRefusal(),
              } satisfies DesktopJarvis2Result;
            }
            mySessionToken = ++activeSessionToken;
            activeSessionLease = tempLease;
            temporaryTurnToken = mySessionToken;
          }

          return yield* Effect.promise(async (): Promise<DesktopJarvis2Result> => {
            try {
              if (temporarySession) {
                const built = await buildDesktopRuntime(
                  config,
                  mySessionToken,
                  runServerTurnAsync,
                  runServerSpeakAsync,
                );
                const lateRefusal = built.ok ? jarvis2ControlRefusal() : null;
                if (
                  !built.ok ||
                  lateRefusal !== null ||
                  mySessionToken !== activeSessionToken ||
                  !previewEnabledCached
                ) {
                  // Stop the spawned helper before the gate opens to anyone else.
                  if (built.ok) {
                    await stopSessionAsync("Cancelled during startup.", {
                      expectedSessionToken: mySessionToken,
                    });
                  }
                  if (activeSessionLease === tempLease) activeSessionLease = null;
                  tempLease?.release();
                  return {
                    ok: false,
                    error: built.ok ? (lateRefusal ?? "cancelled_during_startup") : built.error,
                  };
                }
                sessionRunning = true;
                await helperAdapter?.startTakeoverMonitor?.();
                await helperAdapter?.showHud?.("Persi Jarvis - Working");
              }

              // A stop, or a stop and a newer session, while this turn waited: never run the
              // typed request in someone else's session.
              if (mySessionToken !== activeSessionToken || !sessionRunning) {
                return { ok: false, error: "cancelled_during_startup" };
              }
              const engine = turnEngine;
              if (!engine) {
                return { ok: false, error: "engine_not_ready" };
              }
              const outcome = await engine.handleUtterance(transcript, { isPartial: false });
              emitEvent("turn_result", `${outcome.status}: ${outcome.replyText}`);
              return { ok: true, value: outcome };
            } catch (err) {
              return {
                ok: false,
                error: err instanceof Error ? err.message : "turn_failed",
              };
            } finally {
              if (temporarySession) {
                if (temporaryTurnToken === mySessionToken) temporaryTurnToken = null;
                await stopSessionAsync("Turn complete.", { expectedSessionToken: mySessionToken });
              }
            }
          });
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
          // A renderer may only cancel. Approval is a physical click on the helper's native
          // panel, so a page can never turn a risky action into a "physical_click".
          if (approved) {
            return pendingApprovals.has(approvalId)
              ? { ok: false, error: "approve_on_native_panel" }
              : { ok: false, error: "approval_not_found" };
          }
          const found = resolvePendingApproval(approvalId, {
            approved: false,
            method: "cancelled",
          });
          if (!found) {
            return { ok: false, error: "approval_not_found" };
          }
          return { ok: true, value: { approvalId, approved: false } };
        }),
    });
  }

  return DesktopJarvis2.of({
    status: Effect.sync(getStatusSync),
    entry: {
      talk: () => toggleFromEntry(),
      menuVisible: () => menuVisible,
      setOpenSettings: (open) => {
        openSettingsFromEntry = open;
      },
    },
  });
});

export const layer = Layer.effect(DesktopJarvis2, make);
