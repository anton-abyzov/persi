// @effect-diagnostics nodeBuiltinImport:off -- The helper's fd 3 socket and the local timing log.
// @effect-diagnostics globalTimers:off -- Session bounds run outside any Effect fiber.
/**
 * One Ask Persi session on this Mac (AC-01, AC-08).
 *
 * - Opens through the Live Control overlay lifecycle: the `agent` gate kind is taken before the
 *   helper starts and is released only when the helper process closed.
 * - Hello first, with a version check. Then the permission checklist until every permission the
 *   mode needs is granted, then the server's grant and consent, then `start`. Only then does the
 *   loop hear speech or capture anything.
 * - A second start focuses the running session. Lock, sleep, a user switch, quitting, the helper's
 *   own stop, a closed pipe and a lost grant each stop it.
 * - Stop: the loop is closed, the grant revoked, the helper asked to cancel and release its keys
 *   and buttons (waited on for `AGENT_RELEASE_WAIT_MS`), then stdin ends, SIGTERM, and SIGKILL
 *   after 1 s.
 */
import { canonicalAccelerator } from "../quickEntry/GlobalShortcutRegistry.ts";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import type * as NodeStream from "node:stream";

import { screenShareControlListFor } from "@specweave-studio/contracts";
import {
  LIVE_AGENT_NAME,
  LIVE_AGENT_SETTINGS_LABEL,
} from "@specweave-studio/shared/liveAgent/names";
import {
  LIVE_AGENT_PLAN_TIER_TEXT,
  planModelLeftOut,
  planTierRuns,
  type LiveAgentPlanChoice,
  type LiveAgentPlanStatus,
  type LiveAgentPlanTier,
} from "@specweave-studio/shared/liveAgent/planStatus";
import type { PersiAppControl } from "./jarvisPreferences.ts";
import {
  type InputCard,
  LIVE_AGENT_CLOUD_SPEECH,
  LIVE_AGENT_LIVE_AUDIO_RECIPIENT,
  LIVE_AGENT_LIVE_VOICE,
  LIVE_AGENT_LIVE_VOICE_BACKEND,
  LIVE_AGENT_PLAN_VOICE,
  LIVE_AGENT_PLAN_VOICE_AUDIO_RECIPIENT,
  LIVE_AGENT_LOCAL_SPEECH,
  LIVE_AGENT_LOCAL_SPEECH_BACKEND,
  LIVE_AGENT_PERMISSION_NAMES,
  LIVE_AGENT_PROTOCOL_VERSION,
  LIVE_AGENT_REVEAL_PERMISSIONS,
  confirmSecondsOf,
  consentCovers,
  isCompatibleHello,
  liveAgentPlatformOf,
  missingBaseCapabilities,
  narrowerMode,
  onlyDisplayChanged,
  sameLiveAgentShare,
  permissionsReady,
  possibleModes,
  requiredPermissions,
  showsInRecordings,
  speechAudioRecipients,
  speechBackendOf,
  textWindowOf,
  showsHeard,
  type HelperEvent,
  type PracticeSignal,
  type LiveAgentBridgeError,
  type LiveAgentBarOption,
  type LiveAgentBarOptions,
  type LiveAgentBridgeResult,
  LIVE_AGENT_MAX_BAR_OPTIONS,
  type LiveAgentCapability,
  type LiveAgentConfigPatch,
  type LiveAgentConfig,
  type LiveAgentGrant,
  type LiveAgentMode,
  type LiveAgentPermissionName,
  type LiveAgentPermissionReport,
  type LiveAgentPermissions,
  type LiveAgentPermissionState,
  type LiveAgentPlatform,
  type LiveAgentSpeechBackend,
  type LiveAgentSpeechFallbackReason,
  type LiveAgentSpeechKeyLostReason,
  type LiveAgentStartRefusal,
  type LiveAgentStartResult,
  type LiveAgentState,
  type LiveAgentStatusReason,
  type MouseButton,
} from "@specweave-studio/shared/liveAgent/protocol";

import {
  AGENT_EXIT_DRAIN_MS,
  AGENT_RELEASE_WAIT_MS,
  liveAgentOpensOn,
  openAgentOverlay,
  type AgentOverlay,
} from "../window/LiveControl.ts";
import { nodeFileReader } from "./liveAgentFiles.ts";
import { LiveAgentLoop, type LoopServer, type TimingRow } from "./liveAgentLoop.ts";
import { RecentTargets } from "./liveAgentFollowUp.ts";
import { heldButtonsText } from "./liveAgentGestures.ts";
import { LiveAgentPipe, type LiveAgentPipeOptions } from "./LiveAgentPipe.ts";
import { markLocalSpeechLoadFailed } from "./localSpeechModel.ts";
import { GrantKeeper, type LiveAgentServer } from "./LiveAgentServer.ts";
import { claudeFailureText, planStatusOf } from "./turnFailureText.ts";
import { VoiceRelay, voiceFallbackText, type FinalEvent } from "./liveAgentVoice.ts";
import { PlanVoiceRelay, planVoiceFallbackText, type LiveVoice } from "./liveAgentPlanVoice.ts";
import type { OpenVoiceWindow } from "./LiveAgentVoiceWindow.ts";

// Only disambiguates "switch to". LiveInput still checks the actual app's
// name, bundle and policy before activation.
export async function installedMacApp(
  name: string,
  home = NodeOS.homedir(),
  systemFolders: readonly string[] = [
    "/Applications",
    "/Applications/Utilities",
    "/System/Applications",
    "/System/Applications/Utilities",
  ],
  coreServices = "/System/Library/CoreServices",
): Promise<boolean> {
  const base = name.replace(/\.app$/i, "");
  if (!base || /[/\\\0]/.test(base)) return false;
  const valid = (folder: string, entry: string) =>
    NodeFSP.stat(NodePath.join(folder, entry, "Contents", "Info.plist")).then(
      (file) => file.isFile(),
      () => false,
    );
  const wanted = base.toLowerCase().normalize() + ".app";
  if (wanted === "finder.app") return valid(coreServices, "Finder.app");
  const folders = [...systemFolders, NodePath.join(home, "Applications")];
  // Direct lookup follows links without requiring a directory listing.
  const exact = await Promise.all(folders.map((dir) => valid(dir, base + ".app")));
  if (exact.some(Boolean)) return true;
  // Case-sensitive volumes still need to handle speech recognition casing.
  const matches = await Promise.all(
    folders.map(async (dir) => {
      const entries = await NodeFSP.readdir(dir).catch(() => []);
      const found = entries.find((entry) => entry.toLowerCase().normalize() === wanted);
      return found ? valid(dir, found) : false;
    }),
  );
  return matches.some(Boolean);
}

export type StartResult = LiveAgentBridgeResult<
  LiveAgentStartResult,
  LiveAgentStartRefusal | LiveAgentBridgeError
>;

type Host = Parameters<typeof openAgentOverlay>[0];

export type SessionServer = Pick<LiveAgentServer, "getConfig" | "status" | "endSession"> & {
  /**
   * `platform`: `"windows"` only for a session whose helper's hello said windows, so the server
   * grants it with the PC's share, recipient and consent rules. A Mac session passes nothing.
   */
  startSession(
    mode: LiveAgentMode,
    signal?: AbortSignal,
    previous?: string,
    platform?: "windows",
  ): ReturnType<LiveAgentServer["startSession"]>;
} & LoopServer &
  Partial<
    Pick<
      LiveAgentServer,
      | "voiceSample"
      | "speechSecret"
      | "planStatus"
      | "planChoose"
      | "voice"
      | "voiceSend"
      | "planVoice"
      | "planVoiceSend"
    >
  >;

export interface LiveAgentSessionDeps {
  readonly openSettings?: () => Promise<void>;
  readonly appControl?: PersiAppControl;
  readonly hostGranted?: (name: "accessibility" | "screen") => boolean;
  readonly host: Host;
  readonly server: SessionServer;
  readonly rehearsal?: string;
  /** A plain message for the person, for failures after the panel is up. */
  readonly notify: (message: string, confirmation?: boolean) => void;
  /** Where each finished request's numbers go. */
  readonly record: (row: TimingRow) => void;
  readonly open?: (host: Host, agent: AgentOverlay) => Promise<void>;
  /**
   * Saves a display-only change the person made on the helper (the text window's close button or
   * the pill's menu). A display-only save keeps the session and its grant.
   */
  readonly saveDisplay?: (patch: LiveAgentConfigPatch) => Promise<unknown>;
  readonly now?: () => number;
  /** Wall time, for a speech secret's expiry; `Date.now` when left out. */
  readonly wallNow?: () => number;
  readonly after?: (ms: number, run: () => void) => () => void;
  /** Milliseconds since any mouse or keyboard input on this machine, never more than it was. */
  readonly idleMs?: () => number;
  /** Whether this build offers OpenAI speech; `LIVE_AGENT_CLOUD_SPEECH` when left out. */
  readonly cloudSpeech?: boolean;
  /** Whether the local model may run here; `LIVE_AGENT_LOCAL_SPEECH` on Apple silicon when left out. */
  readonly localSpeech?: boolean;
  /** Whether this build offers GPT-Live voice; `LIVE_AGENT_LIVE_VOICE` when left out. */
  readonly liveVoice?: boolean;
  /**
   * Whether this build offers ChatGPT voice; `LIVE_AGENT_PLAN_VOICE` when left out. It also needs
   * `voiceWindow`: without one, ChatGPT voice reads as the recognizer on this Mac.
   */
  readonly planVoice?: boolean;
  /** Opens the hidden voice window that holds ChatGPT voice's WebRTC peer. */
  readonly voiceWindow?: OpenVoiceWindow;
  /** The follow-up record; a session makes its own, and a test may hand one in to read it. */
  readonly followUp?: RecentTargets;
  /** The local model's absolute folder (`localSpeechModel.ts`), resolved in main for the server's home. */
  readonly speechModelFolder?: () => string | null | Promise<string | null>;
  /**
   * The talk shortcut this app holds now, or null when another app or feature has it. Left out,
   * the saved one is assumed held. The pill names it only while a press reaches Persi Jarvis.
   */
  readonly talkShortcut?: () => string | null;
}

/** Shown when the helper refuses start although the permission checklist looked complete. */
export const START_NO_PERMISSION = `${LIVE_AGENT_NAME} could not start. Check Screen Recording and the control permissions in ${LIVE_AGENT_SETTINGS_LABEL}. Allow Input Monitoring only if listed for double Esc, then try again.`;

/** The same on a PC: Windows has no Screen Recording or Input Monitoring setting for Persi. */
export const START_NO_PERMISSION_PC = `${LIVE_AGENT_NAME} could not start. Check the access rows in ${LIVE_AGENT_SETTINGS_LABEL}, then try again.`;

/** Shown when the helper could not release a key or mouse button it pressed. */
export const RELEASE_FAILED = `${LIVE_AGENT_NAME} stopped, but a key or mouse button it pressed may still be held. Press and release it once.`;

/** Shown when a settings save ended the running session's grant. */
export const SETTINGS_CHANGED = `Settings changed, so ${LIVE_AGENT_NAME} stopped. Start it again to use the new settings.`;

/** A speech secret lasts two hours; a running session asks for a new one well before. */
export const SPEECH_KEY_REFRESH_MS = 45 * 60_000;

/** How long a start waits for the first speech secret before the helper starts without it. */
export const SPEECH_KEY_WAIT_MS = 2_000;

/** After a failed speech secret: the next tries, then the usual refresh. */
export const SPEECH_KEY_RETRY_MS = [15_000, 60_000, 5 * 60_000] as const;

/** A helper whose secret expired or is missing asks for a new one at most this often. */
export const SPEECH_KEY_FORCED_EVERY_MS = 60_000;

const ON_THIS_MAC = "Using speech recognition on this Mac.";
/** OpenAI cannot hear and its backup, Speech Recognition, is not allowed. */
const NO_BACKUP = "Speech Recognition is off, so voice is off. Allow it or type.";
/** A PC has no recognizer for Persi to fall back on when OpenAI cannot hear (design 10). */
const NO_BACKUP_PC = "Voice is off for now, so type your request.";

const SPEECH_REFUSALS: Partial<Record<LiveAgentBridgeError, string>> = {
  no_speech_key: "To use OpenAI speech, add an OpenAI API key in Settings.",
  not_configured: "OpenAI speech is off in Settings.",
  disabled: "Persi Jarvis is off in Settings.",
  key_rejected: "OpenAI did not accept the API key.",
  budget: "This session reached its spending limit.",
  rules_hold: "Current rules prevent OpenAI speech.",
  consent_required: "Review screen and audio sharing in Settings first.",
  grant_revoked: "Permission for this session ended.",
};
/**
 * Startup speech note: mentions on-Mac backup only when Speech Recognition allows it. A PC has no
 * backup recognizer, so its note never offers one.
 */
export function speechUnavailableText(
  error: LiveAgentBridgeError | "helper",
  appleSpeech = true,
  machine: "Mac" | "PC" = "Mac",
) {
  const after = machine === "PC" ? NO_BACKUP_PC : appleSpeech ? ON_THIS_MAC : NO_BACKUP;
  if (error === "helper") return `OpenAI speech needs a newer Persi on this ${machine}. ${after}`;
  return `${SPEECH_REFUSALS[error] ?? "OpenAI speech is not available right now."} ${after}`;
}

/** GPT-Live was chosen, but the helper on this Mac cannot stream its audio. */
export const LIVE_VOICE_HELPER_TEXT = `GPT-Live needs a newer Persi on this Mac. ${ON_THIS_MAC}`;

/** Shown when ChatGPT voice was chosen but the helper cannot stream audio. */
export const PLAN_VOICE_HELPER_TEXT = `ChatGPT voice needs a newer Persi on this Mac. ${ON_THIS_MAC}`;

/** The voice notes above for this computer: a PC names itself and offers no backup recognizer. */
export function voiceHelperText(voice: "GPT-Live" | "ChatGPT voice", machine: "Mac" | "PC") {
  if (machine === "Mac")
    return voice === "GPT-Live" ? LIVE_VOICE_HELPER_TEXT : PLAN_VOICE_HELPER_TEXT;
  return `${voice} needs a newer Persi on this PC. ${NO_BACKUP_PC}`;
}

/** Speech Recognition as the helper last reported it lets the recognizer on this Mac hear. */
const appleSpeechAllowed = (speech: LiveAgentPermissionState | undefined) =>
  speech === undefined || speech === "granted" || speech === "notRequired";

function speechRefusalStopText(
  reason: string,
  appleSpeechGranted: boolean,
  machine: "Mac" | "PC" = "Mac",
): string {
  return appleSpeechGranted && machine === "Mac"
    ? `OpenAI speech stopped. ${reason} Turning the mic on again uses this Mac's speech.`
    : `OpenAI speech stopped. ${reason} Voice is off until Settings change.`;
}

/** The plan's speeds, slowest first. */
const PLAN_TIERS = ["standard", "faster", "ultrafast"] as const satisfies LiveAgentPlanTier[];

/** How often a picked model looks whether the running request is over. */
const PICK_WAIT_MS = 250;

/**
 * What the bar's chip shows. On the ChatGPT plan: the models the last check listed and only the
 * speeds the chosen one has, with the speed a turn really runs on (Ultrafast saved for a model
 * without it reads Faster). Any other provider, or a plan not checked yet: the model's name alone.
 */
export function barOptionsOf(
  config: Pick<LiveAgentConfig, "provider" | "model">,
  plan: LiveAgentPlanStatus | null,
): LiveAgentBarOptions | null {
  if (config.model === "") return null;
  const models =
    config.provider === "codex-plan" && plan
      ? plan.models.filter((entry) => !planModelLeftOut(entry.id))
      : [];
  const current = models.find((entry) => entry.id === config.model);
  if (!current || !plan)
    return {
      model: config.model.slice(0, 100),
      models: [],
      speeds: [],
    } satisfies LiveAgentBarOptions;
  const runs = planTierRuns(plan.tier, current);
  const shown = models.slice(0, LIVE_AGENT_MAX_BAR_OPTIONS);
  if (!shown.includes(current)) shown.splice(-1, 1, current);
  return {
    model: current.label.slice(0, 100),
    speed: LIVE_AGENT_PLAN_TIER_TEXT[runs].label,
    models: shown.map((entry) => ({
      id: entry.id,
      label: entry.label.slice(0, 100),
      on: entry === current,
    })),
    speeds: PLAN_TIERS.filter((tier) => planTierRuns(tier, current) === tier).map((tier) => ({
      id: tier,
      label: LIVE_AGENT_PLAN_TIER_TEXT[tier].label,
      on: tier === runs,
    })),
  };
}

/** Speech or typing the helper sends in the moment between its start reply and the loop. */
const MAX_EARLY_EVENTS = 32;

/** How long the first-run checklist may stay open before the session gives up. */
export const CHECKLIST_MAX_MS = 10 * 60_000;

/**
 * How long a start waits for a stopping helper to exit and give back the gate: longer than the
 * release wait plus the drain before SIGKILL, so a slow helper is never cut off just before.
 */
export const PROBE_EXIT_WAIT_MS = AGENT_RELEASE_WAIT_MS + AGENT_EXIT_DRAIN_MS + 800;

const timer = (ms: number, run: () => void) => {
  const handle = setTimeout(run, ms);
  return () => clearTimeout(handle);
};

function refusalFor(
  reason: LiveAgentStatusReason | undefined,
  platform: LiveAgentPlatform = "macos",
): LiveAgentStartRefusal {
  if (reason === "disabled") return "disabled";
  if (reason === "consent_required") return "consent_required";
  // Behind the switch a PC that answers so is not ready yet; it never means macOS only.
  if (reason === "unsupported_os")
    return platform === "windows" ? "not_windows_ready" : "not_macos";
  // A team rule, not missing setup: the person is told the real cause (finding 34).
  if (reason === "rules_hold") return "rules_hold";
  return "not_configured";
}

interface PracticeOwner {
  readonly signal: AbortSignal;
  readonly onReady: () => void;
  readonly inline?: "silent" | "reply";
  readonly onSignal?: (signal: PracticeSignal) => void;
}

interface PermissionAction {
  readonly owner?: PracticeOwner | undefined;
  readonly name: LiveAgentPermissionName;
  readonly elevenLabs?: boolean;
  readonly rehearsal?: string;
  readonly action: "request" | "openPane" | "reveal" | "voiceCheck";
}

interface Live {
  readonly controller: AbortController;
  readonly grants: GrantKeeper;
  /** The renderer may show its first-turn coach only for a running companion. */
  readonly running: PromiseWithResolvers<boolean>;
  grantError?: LiveAgentBridgeError;
  readonly probe: false | "permissions" | "voiceCheck";
  practice?: PracticeOwner;
  /** Concurrent readers share only a passive checklist probe, never a permission action. */
  reading?: Promise<LiveAgentBridgeResult<LiveAgentPermissionReport>>;
  config: LiveAgentConfig | null;
  pipe: LiveAgentPipe | null;
  loop: LiveAgentLoop | null;
  /** The mode the person last chose; the loop never plans in more than this. */
  mode: LiveAgentMode;
  /** The mode of the grant the helper runs with; null before the first start. */
  applied: LiveAgentMode | null;
  /** A mode change is being granted; later changes join it instead of racing it. */
  reconciling: boolean;
  permissions: LiveAgentPermissions | null;
  /** What the helper said it offers in `hello`; capability-gated requests need it. */
  capabilities: readonly LiveAgentCapability[];
  /** Where speech becomes text, decided once at hello; a probe is never a cloud choice. */
  speech: LiveAgentSpeechBackend;
  /**
   * The voice for this session, made with the loop: GPT-Live when `speech` is `openai-live`,
   * ChatGPT voice when it is `chatgpt-voice`, else none.
   */
  voice: LiveVoice | null;
  /**
   * The released lines of voice in order: each line voice took waits for its verdict here,
   * and a line for this Mac speaks only after the lines before it, one voice at a time.
   */
  macVoice: Promise<void>;
  /** Lines still in `macVoice`; 0 when a line for this Mac may speak at once. */
  macQueued: number;
  /** The helper's newest utterance, so the voice relay hears when a new one opens. */
  voiceUtterance: number;
  /**
   * While the voice holds the helper's final, a `mute` that came after it waits here and follows
   * it: the helper sends `mute` right after the final of a single press, and a mute first would
   * retire the utterance, so the held final would start nothing. Null when nothing is held.
   */
  afterFinal: HelperEvent[] | null;
  /** The local model folder sent in hello, where a model that failed to load is marked. */
  speechModel: string | null;
  /** The local model's fallback told between hello and start; the loop shows its note. */
  localFallback: HelperEvent | null;
  /** Ends the start's short wait for the first speech secret. */
  speechWait: (() => void) | null;
  /** The first speech secret while it is on its way: true once the helper took it. */
  firstKey: Promise<boolean> | null;
  /** Ends a listen held for the first secret (true if Speech Recognition became allowed). */
  listenHold: ((allow?: boolean) => void) | null;
  /** Cancels the next speech secret refresh. */
  speechRefresh: (() => void) | null;
  /** A refusal blocks both scheduled and helper-requested renewals until a new session. */
  speechMint: "idle" | "pending" | "refused";
  /** The helper took a speech secret this session: only then can it be listening through OpenAI. */
  speechDelivered: boolean;
  /** First-mint OpenAI speech refusal that landed before the loop attached (M3-07). */
  firstSpeechRefusal: { readonly error: LiveAgentBridgeError; readonly reason: string } | null;
  /** Last grant sent to the helper, so shortcut changes push without a new op. */
  grant: LiveAgentGrant | null;
  /** Last talk shortcut pushed to the helper, canonical or null. */
  talkShortcut: string | null;
  /** Failed speech secrets in a row, for the retry pace. */
  speechFailures: number;
  /** When the helper's last expired or missing secret asked for a new one. */
  speechForcedAt: number | null;
  /** Whether the overlays should show in screen recordings, from the latest saved settings. */
  recordable: boolean;
  /** What the helper was last asked to use; it starts hidden. */
  shared: boolean;
  /** The text window settings from the latest saved config. */
  text: ReturnType<typeof textWindowOf>;
  /** What the helper last applied or reported, as JSON; null before the first. */
  textSent: string | null;
  /**
   * Whether the bar and the bubble show the person's own words, from the latest saved settings.
   * Display only: off, the helper's `state` lines go without them, and what the loop sends, the
   * server gets and the log keeps is unchanged.
   */
  heard: boolean;
  /** What the helper last applied; null before the first. */
  heardSent: boolean | null;
  /** The bar's chip as last sent. A pick counts only when this names it. */
  bar?: LiveAgentBarOptions;
  /** A model picked while a request runs: it starts with the next one. */
  pickedModel?: LiveAgentBarOption;
  /** The person asked to talk in this session, so opening it does not take the keyboard. */
  talked?: boolean;
  /** Words are being heard and their final has not come. */
  hearing?: boolean;
  /** What the person said or typed while the grant is renewed; it runs right after. */
  held?: HelperEvent[];
  /** The grant renewal that runs, settled either way. */
  renewing?: Promise<unknown>;
  /** Wakes the checklist wait on every permissions or mode event. */
  changed: (() => void) | null;
  state: LiveAgentState;
  halted: boolean;
  /**
   * Events between the `start` request and the loop's creation: the helper starts listening and
   * shows its panel just before it answers, so a request can arrive in the same read as the reply.
   */
  early: HelperEvent[] | null;
  /** Scoped to this helper. A refused grant or Stop discards the requested input mode. */
  pendingInput?: boolean;
  pendingShortcut?: boolean;
  /** Settles once the helper exited and the gate is free again, or it never started. */
  readonly exited: PromiseWithResolvers<void>;
  /**
   * What the helper said may still be held (empty when it could not say), kept here in the main
   * process after the helper is gone. Non-null keeps control blocked once the gate is back (H3).
   */
  mayBeHeld: string[] | null;
  /** The helper stopped after its idle limit: the follow-up record outlives this session. */
  keepFollowUp?: boolean;
}

export class LiveAgentSessions {
  readonly #deps: LiveAgentSessionDeps;
  readonly #now: () => number;
  readonly #wallNow: () => number;
  readonly #after: (ms: number, run: () => void) => () => void;
  readonly #cloudSpeech: boolean;
  /** False too once a hello showed that this app's helper was built without the engine. */
  #localSpeech: boolean;
  readonly #liveVoice: boolean;
  readonly #planVoice: boolean;
  /**
   * The helper this desktop runs: `windows` on a Windows host, where the session opens only with
   * `LIVE_AGENT_WINDOWS`, else `macos`. It picks the protocol readers, the hello check and the
   * on-device speech choice; every macOS reading stays as before.
   */
  readonly #platform: LiveAgentPlatform;
  /** What the person's notes call this computer. */
  readonly #machine: "Mac" | "PC";
  #live: Live | null = null;
  /**
   * What recent Persi Jarvis requests opened, for follow-ups. Memory only. It outlives a helper
   * that stopped when idle, so a pause keeps it; every other end of a session clears it.
   */
  readonly #followUp: RecentTargets;
  /** The settings version the follow-ups were kept under over an idle stop; null when none. */
  #followUpVersion: number | null = null;
  // An explicit Stop also withdraws starts waiting for another helper to exit.
  #stops = 0;

  constructor(deps: LiveAgentSessionDeps) {
    this.#deps = deps;
    this.#now = deps.now ?? (() => performance.now());
    // @effect-diagnostics-next-line globalDate:off -- Compared only with a speech secret's expiry.
    this.#wallNow = deps.wallNow ?? (() => Date.now());
    this.#after = deps.after ?? timer;
    this.#cloudSpeech = deps.cloudSpeech ?? LIVE_AGENT_CLOUD_SPEECH;
    this.#localSpeech = deps.localSpeech ?? (LIVE_AGENT_LOCAL_SPEECH && process.arch === "arm64");
    this.#liveVoice = deps.liveVoice ?? LIVE_AGENT_LIVE_VOICE;
    this.#planVoice = (deps.planVoice ?? LIVE_AGENT_PLAN_VOICE) && deps.voiceWindow !== undefined;
    this.#platform = liveAgentPlatformOf(deps.host.platform) === "windows" ? "windows" : "macos";
    this.#machine = this.#platform === "windows" ? "PC" : "Mac";
    this.#followUp = deps.followUp ?? new RecentTargets(this.#now, this.#platform);
  }

  get running(): boolean {
    return this.#live !== null && !this.#live.probe;
  }

  /**
   * A settings save. The server ends every grant on a saved change, so a running session stops
   * now (H6): kept open, its next mode change would name the ended grant as the one it replaces,
   * and a spending cap already used could start again. Without a saved config (the save failed or
   * its answer was lost) the grant may have ended too: the next check asks the server.
   */
  configSaved(config: LiveAgentConfig | null = null): void {
    const live = this.#live;
    // A save between sessions (a consent withdrawn after an idle stop) forgets the follow-ups, and
    // so does one while a settings probe holds the helper. One saved elsewhere changes the
    // version the next start checks.
    if (!live || live.probe) this.#followUp.clear();
    if (!live) return;
    live.grants.recheckSoon();
    if (config === null) return;
    // Open overlays follow the recordings setting at once, in a session or a probe.
    live.recordable = showsInRecordings(config);
    void this.#share(live);
    live.text = textWindowOf(config);
    void this.#text(live);
    live.heard = showsHeard(config);
    void this.#heard(live);
    if (live.probe) return;
    // A display-only save keeps the version, and with it the grant: the session goes on.
    if (live.config !== null && onlyDisplayChanged(live.config, config)) {
      live.config = config;
      return;
    }
    this.#deps.notify(SETTINGS_CHANGED);
    this.stop();
  }

  /** Updates the running helper's talk shortcut when this app loses, suppresses or regains it. */
  syncShortcut(): void {
    const live = this.#live;
    if (!live || live.probe || live.halted || !live.pipe || !live.loop || !live.grant) return;
    if (!live.capabilities.includes("talkShortcut")) return;
    const next = this.#talkShortcut(live);
    if (next === live.talkShortcut) return;
    const grant = live.grant;
    void live.pipe
      .request({
        op: "start",
        ...(next ? { talkShortcut: next } : {}),
        mode: grant.mode,
        speak: live.config?.speak ?? false,
        recipients: grant.recipients,
        share: grant.share,
      })
      .then((reply) => {
        if (!live.halted && reply && !("error" in reply) && reply.started) {
          live.talkShortcut = next;
        }
      })
      .catch(() => null);
  }

  /** The shortcut or the menu while a session runs: bring its panel forward, never a second one. */
  focus(): boolean {
    const live = this.#live;
    if (!live || live.probe || !live.pipe || live.halted) return false;
    live.pipe.notify({ op: "state", state: live.state });
    return true;
  }

  /** Only the final setup action and the talk shortcut request a turn. The initial
   * start resolves after hello, before the grant and native panel are ready. */
  async listen(on = true, fromShortcut = false): Promise<boolean> {
    const live = this.#live;
    if (!live || live.probe || live.halted || !live.pipe) return false;
    if (on) live.talked = true;
    if (!live.loop) {
      // The talk shortcut toggles (M3-07): a second press before attach takes the first back.
      if (on && fromShortcut && live.pendingInput === true && live.pendingShortcut) {
        delete live.pendingInput;
        delete live.pendingShortcut;
        return true;
      }
      live.pendingInput = on;
      live.pendingShortcut = fromShortcut;
      return true;
    }
    if (!live.capabilities.includes("listen")) return false;
    // A talk press stops any reply synchronously; a paid voice session opens only once the helper
    // confirms the microphone is listening (a shortcut toggling the mic off must never open one).
    if (on && live.voice) {
      live.voice.interrupt();
    } else {
      // A second press, or the mic turned off, ends a listen still held for the first secret.
      if (live.listenHold) {
        live.listenHold();
        if (on) return false;
      }
      if (on && !(await this.#firstKeyHeard(live))) return false;
      if (live.halted || !live.pipe) return false;
    }
    const reply = await live.pipe
      .request({
        op: "listen",
        on,
        ...(on && fromShortcut && live.capabilities.includes("talkShortcut")
          ? { shortcut: true as const }
          : {}),
      })
      .catch(() => null);
    const listening = !!reply && !("error" in reply) && reply.listening;
    if (listening && on && live.voice && !live.halted) live.voice.open();
    return listening;
  }

  /** Hold only the listen while the first OpenAI secret mints with Speech Recognition off. */
  async #firstKeyHeard(live: Live): Promise<boolean> {
    if (live.speech !== "openai-realtime" || appleSpeechAllowed(live.permissions?.speech))
      return true;
    if (live.speechMint === "refused") return false;
    const first = live.firstKey;
    if (!first) return true;
    const shown = live.state === "idle";
    if (shown)
      live.pipe?.notify({ op: "state", state: "listening", label: "Starting microphone…" });
    const held = await new Promise<boolean>((resolve) => {
      const settle = (value = false) => {
        if (live.listenHold !== settle) return;
        live.listenHold = null;
        if (shown && !live.halted && this.#live === live && live.state === "idle")
          live.pipe?.notify({ op: "state", state: "idle" });
        resolve(value);
      };
      live.listenHold = settle;
      void first.then(settle, () => settle(false));
    });
    return held && !live.halted && this.#live === live;
  }

  // The pipe cannot focus until attach. Join the real result, including any refusal,
  // while config, the helper or its hello is outstanding.
  #starting: Promise<StartResult> | null = null;
  // The session the last successful start answered for. Kept after it closes, so a caller that
  // joined that start still reads its refusal instead of a bare "unavailable".
  #answered: Live | null = null;

  start(reviewedVersion?: number): Promise<StartResult> {
    if (this.#starting) return this.#starting;
    const starting = this.#start(reviewedVersion).finally(() => {
      if (this.#starting === starting) this.#starting = null;
    });
    this.#starting = starting;
    return starting;
  }

  /**
   * A "Show the bar" click in Persi: the bar takes the keyboard beside the tutorial card,
   * or on the pointer’s display without a card, and replies stay until the next request. The microphone is left as it is, and
   * the front app does not change. False when the helper cannot (an older helper, no session).
   */
  async showInput(card?: InputCard, hold = true): Promise<boolean> {
    const live = this.#live;
    if (!live || live.probe || live.halted || !live.pipe || !live.loop) return false;
    if (!live.capabilities.includes("showInput")) return false;
    const reply = await live.pipe
      .request({
        op: "showInput",
        hold,
        ...(card && live.capabilities.includes("windowTargets") ? { card } : {}),
      })
      .catch(() => null);
    return !!reply && !("error" in reply) && reply.shown;
  }

  /**
   * The menu or the sidebar opened the session, or brought it forward: the text field is open and
   * has the keyboard at once. A session the person talks to keeps the keyboard where it was.
   */
  async openForTyping(): Promise<boolean> {
    if ((await this.panelError()) !== null || this.#live?.talked) return false;
    return this.showInput(undefined, false);
  }

  /**
   * The Settings page's speed or model choice. An idle session goes on with a new grant; during a
   * request a new model ends it, as any settings change does.
   */
  planChoose(choice: unknown): Promise<unknown> {
    const server = this.#deps.server;
    if (!server.planChoose) return Promise.resolve({ ok: false, error: "unavailable" });
    const live = this.#live;
    const wanted = choice as LiveAgentPlanChoice;
    // Two model changes never cross: the later one would end the grant the earlier just took.
    if (live?.renewing && wanted?.model !== undefined)
      return live.renewing.then(() => this.planChoose(wanted));
    if (!live?.loop || live.probe || live.halted) return server.planChoose(wanted);
    // A speed keeps the grant, so it is safe at any time.
    if (wanted?.model !== undefined && (live.loop.busy || live.held))
      return server.planChoose(wanted);
    return this.#choosePlan(live, wanted);
  }

  /** Shortcuts may queue a turn after hello. Setup must also wait for the grant and native panel. */
  async startForPanel(
    listen?: boolean,
    input: boolean | InputCard = false,
    reviewedVersion?: number,
  ): Promise<StartResult> {
    const stops = this.#stops;
    const result = await this.start(reviewedVersion);
    if (!result.ok) return result;
    const live = this.#live ?? this.#answered;
    if (!live || live.probe || this.#stops !== stops) return { ok: false, error: "unavailable" };
    if (live.halted || this.#live !== live)
      return { ok: false, error: live.grantError ?? "unavailable" };
    // A concurrent shortcut can have started a different session. Never turn its mic on.
    if (reviewedVersion !== undefined && live.config?.version !== reviewedVersion)
      return { ok: false, error: "unavailable" };
    if (listen !== undefined) void this.listen(listen);
    const error = await this.panelError();
    if (error !== null) return { ok: false, error };
    if (!input) return result;
    return {
      ok: true,
      value: { ...result.value, input: await this.showInput(input === true ? undefined : input) },
    };
  }

  /**
   * Setup and the sidebar wait for this session's grant and panel. Keep the refusal on the
   * originating session so the next attempt cannot inherit it.
   */
  async panelError(): Promise<LiveAgentBridgeError | null> {
    const live = this.#live ?? this.#answered;
    if (!live || live.probe) return "unavailable";
    if (live.halted || this.#live !== live) return live.grantError ?? "unavailable";
    if ((await live.running.promise) && this.#live === live && !live.halted) return null;
    return live.grantError ?? "unavailable";
  }

  async #start(reviewedVersion?: number): Promise<StartResult> {
    // The person can keep the voice check open for up to 55 s. Only wait for short probes
    // or a helper that is already shutting down, a stopped session's too (M-06): a start in
    // its teardown waits for the gate instead of being told something else holds it.
    const current = this.#live;
    if (current && (current.probe === "permissions" || current.halted)) {
      const stops = this.#stops;
      await this.#exited(current);
      if (this.#stops !== stops) return { ok: false, error: "unavailable" };
    }
    if (this.#live) {
      if (this.#live.probe === "voiceCheck" && !this.#live.halted) {
        return { ok: false, error: "voice_check_open" };
      }
      if (this.focus()) {
        this.#answered = this.#live;
        return { ok: true, value: { state: "focused" } };
      }
      return { ok: false, error: "gate_busy" };
    }
    if (!liveAgentOpensOn(this.#deps.host)) return { ok: false, error: "not_macos" };
    // Taken before the first await, so two starts never both reach the helper.
    const live = this.#newLive(false);
    this.#answered = null;
    const refuse = (error: LiveAgentStartRefusal | LiveAgentBridgeError): StartResult => {
      if (this.#live === live && live.pipe === null) {
        this.#live = null;
        live.exited.resolve();
      }
      return { ok: false, error };
    };
    const config = await this.#deps.server.getConfig(live.controller.signal);
    if (live.halted) return refuse("unavailable");
    if (!config.ok) return refuse(config.error);
    if (reviewedVersion !== undefined && config.value.version !== reviewedVersion) {
      this.#deps.notify(SETTINGS_CHANGED);
      return refuse("unavailable");
    }
    // Follow-ups kept over an idle stop hold only under the settings and consent they were kept
    // under: a change saved anywhere else since (another window, another device) forgets them.
    if (this.#followUpVersion !== config.value.version || !config.value.enabled)
      this.#followUp.clear();
    if (!config.value.enabled) return refuse("disabled");
    const status = await this.#deps.server.status(live.controller.signal);
    if (live.halted) return refuse("unavailable");
    if (!status.ok) return refuse(status.error);
    if (!status.value.ready) return refuse(refusalFor(status.value.reason, this.#platform));
    live.config = config.value;
    live.recordable = showsInRecordings(config.value);
    live.text = textWindowOf(config.value);
    live.heard = showsHeard(config.value);
    // The product always acts; a request to show or point makes the planner point instead.
    live.mode = "act";
    const opened = await this.#open(live);
    if (opened !== null) return refuse(opened);
    const hello = await this.#hello(live);
    if (!hello) {
      this.#stop(live);
      return { ok: false, error: "unavailable" };
    }
    // A session needs the helper to see, act and notice the person take over. The Swift helper
    // always lists all three; a Windows helper lists them only once its modules serve them, so
    // one without them never starts, and the PC is not ready for Persi Jarvis yet.
    if (this.#platform === "windows" && missingBaseCapabilities(live.capabilities).length > 0) {
      this.#stop(live);
      return { ok: false, error: "not_windows_ready" };
    }
    void this.#continue(live).catch(() => {
      if (!live.halted)
        this.#startupFailed(live, `Jarvis couldn't start on this ${this.#machine}. Try again.`);
    });
    this.#answered = live;
    return { ok: true, value: { state: "started" } };
  }

  /** The checklist rows for the settings page; a short probe helper when no session runs. */
  permissions(): Promise<LiveAgentBridgeResult<LiveAgentPermissionReport>> {
    return this.#permissions(null);
  }

  /**
   * A permission row's button in Settings: ask macOS (`request`), open its System Settings pane
   * (`openPane`) or show the running app in Finder (`reveal`). The helper does it, never the page,
   * and nothing is granted automatically. Answers the rows as they are afterwards.
   */
  permissionAction(
    name: unknown,
    action: unknown,
    owner?: PracticeOwner,
  ): Promise<LiveAgentBridgeResult<LiveAgentPermissionReport>> {
    if (
      owner &&
      (name !== "microphone" ||
        (action !== "voiceCheck" && action !== "elevenLabsCheck" && action !== "rehearsalCheck"))
    )
      return Promise.resolve({ ok: false, error: "bad_request" });
    if (action === "rehearsalCheck" && name === "microphone" && this.#deps.rehearsal)
      return this.#permissions({
        owner,
        name,
        action: "voiceCheck",
        rehearsal: this.#deps.rehearsal,
      });
    if (action === "elevenLabsCheck" && name === "microphone" && this.#deps.server.voiceSample)
      return this.#permissions({ owner, name, action: "voiceCheck", elevenLabs: true });
    const known =
      typeof name === "string" &&
      (LIVE_AGENT_PERMISSION_NAMES as readonly string[]).includes(name) &&
      (action === "request" ||
        action === "openPane" ||
        action === "reveal" ||
        (action === "voiceCheck" && name === "microphone")) &&
      (action !== "reveal" || LIVE_AGENT_REVEAL_PERMISSIONS.includes(name as never));
    if (!known) return Promise.resolve({ ok: false, error: "bad_request" });
    return this.#permissions({ name: name as LiveAgentPermissionName, action, owner });
  }

  async #permissions(
    ask: PermissionAction | null,
  ): Promise<LiveAgentBridgeResult<LiveAgentPermissionReport>> {
    if (!liveAgentOpensOn(this.#deps.host)) return { ok: false, error: "not_macos" };
    const current = this.#live;
    // Reopening setup reads permissions before it asks for another voice check.
    // Wait for a dismissed helper, but never take over another window's active practice.
    if (current?.probe && (current.halted || (ask?.action === "voiceCheck" && current.reading))) {
      const stops = this.#stops;
      await this.#exited(current);
      if (this.#stops !== stops) return { ok: false, error: "unavailable" };
      if (this.#live === current) return { ok: false, error: "busy" };
    }
    const running = this.#live;
    if (running) {
      if (ask === null && running.reading) return running.reading;
      // Practice always uses Guide. A second window must not use its checklist for Act.
      if (running.probe === "voiceCheck" || ask?.action === "voiceCheck" || !running.permissions)
        return { ok: false, error: "busy" };
      if (ask === null || !running.pipe || running.probe || running.halted)
        return ask === null
          ? {
              ok: true,
              value: this.#report(running.mode, running.permissions, running.capabilities),
            }
          : { ok: false, error: "busy" };
      const reply = await running.pipe
        .request({ op: "permissions", action: ask.action, name: ask.name })
        .catch(() => null);
      // The helper refused the request (one the mode does not need): say so, never look done.
      if (reply && "error" in reply) return { ok: false, error: "bad_request" };
      if (reply) {
        running.permissions = reply.permissions;
        // A wider mode may have been waiting on exactly this permission (M-06).
        running.changed?.();
      }
      return {
        ok: true,
        value: this.#report(running.mode, running.permissions, running.capabilities),
      };
    }
    const owner = ask?.owner;
    if (owner?.signal.aborted) return { ok: false, error: "unavailable" };
    const live = this.#newLive(ask?.action === "voiceCheck" ? "voiceCheck" : "permissions");
    if (owner) {
      const stop = () => this.#stop(live);
      owner.signal.addEventListener("abort", stop, { once: true });
      try {
        return await this.#probePermissions(live, ask);
      } finally {
        owner.signal.removeEventListener("abort", stop);
      }
    }
    const result = this.#probePermissions(live, ask);
    if (ask === null) live.reading = result;
    return result;
  }

  async #probePermissions(
    live: Live,
    ask: PermissionAction | null,
  ): Promise<LiveAgentBridgeResult<LiveAgentPermissionReport>> {
    // Practice has no screen recipient, planner, grant, or desktop session: it reads only whether
    // its overlays show in screen recordings.
    const config = await this.#deps.server.getConfig(live.controller.signal);
    if (ask?.action !== "voiceCheck") live.mode = config.ok ? config.value.mode : "guide";
    live.recordable = config.ok && showsInRecordings(config.value);
    const opened = await this.#open(live);
    if (opened !== null) {
      if (this.#live === live) this.#live = null;
      return { ok: false, error: opened };
    }
    let hello = await this.#hello(live, config.ok ? config.value : null);
    let refused = false;
    let sample = ask?.rehearsal;
    if (hello && ask?.elevenLabs && !live.halted) {
      let failure: LiveAgentBridgeError = "unavailable";
      // Hold the practice gate before spending. A denied mic or a stopped check
      // must never submit a request or silently switch to the Mac voice.
      // Speech is `notRequired` when the local model, not Apple's recognizer, is in use.
      const speech = live.permissions?.speech;
      if (
        live.permissions?.microphone === "granted" &&
        (speech === "granted" || speech === "notRequired")
      ) {
        const clip = await this.#deps.server
          .voiceSample?.(live.controller.signal)
          .catch(() => null);
        if (clip?.ok) sample = clip.value;
        else if (clip?.error === "rules_hold" || clip?.error === "busy") failure = clip.error;
      }
      if (!sample || live.halted) {
        this.#stop(live);
        await this.#exited(live);
        return { ok: false, error: failure };
      }
    }
    if (hello && !live.halted && live.pipe) {
      if (ask?.owner?.inline) live.practice = ask.owner;
      ask?.owner?.onReady();
    }
    if (hello && ask !== null && live.pipe && !live.halted) {
      const reply = await live.pipe
        .request({
          op: "permissions",
          action: ask.action,
          name: ask.name,
          ...(sample ? { sample } : {}),
          ...(live.practice?.inline ? { inline: live.practice.inline } : {}),
        })
        .catch(() => null);
      if (!reply || ("error" in reply && reply.error === "stopped")) hello = false;
      else if ("error" in reply) refused = true;
      else live.permissions = reply.permissions;
    }
    const interrupted = live.halted;
    this.#stop(live);
    // The probe gives the gate back before it answers, so a start right after it is not refused.
    await this.#exited(live);
    if (refused && !interrupted) return { ok: false, error: "bad_request" };
    return hello && !interrupted && live.permissions
      ? { ok: true, value: this.#report(live.mode, live.permissions, live.capabilities) }
      : { ok: false, error: "unavailable" };
  }

  /** Waits, bounded, until the helper of `live` exited. */
  async #exited(live: Live): Promise<void> {
    await new Promise<void>((resolve) => {
      const cancel = this.#after(PROBE_EXIT_WAIT_MS, resolve);
      void live.exited.promise.then(() => {
        cancel();
        resolve();
      });
    });
  }

  stop(): void {
    this.#stops++;
    // Stop in Persi forgets the follow-ups, also when the helper already stopped for being idle.
    this.#followUp.clear();
    this.#starting = null;
    // A refusal told before Stop is not the answer to anything after it.
    this.#answered = null;
    if (this.#live) this.#stop(this.#live);
  }

  /** A failed request can finish unwinding after its helper has already been replaced. */
  #stop(live: Live): void {
    if (this.#live !== live) return;
    this.#halt(live);
    live.controller.abort();
  }

  #newLive(probe: Live["probe"]): Live {
    const live: Live = {
      controller: new AbortController(),
      grants: new GrantKeeper(this.#deps.server, this.#now),
      running: Promise.withResolvers<boolean>(),
      probe,
      config: null,
      pipe: null,
      loop: null,
      mode: "guide",
      applied: null,
      reconciling: false,
      permissions: null,
      capabilities: [],
      speech: "apple",
      voice: null,
      macVoice: Promise.resolve(),
      macQueued: 0,
      voiceUtterance: 0,
      afterFinal: null,
      speechModel: null,
      localFallback: null,
      speechWait: null,
      firstKey: null,
      listenHold: null,
      speechRefresh: null,
      speechMint: "idle",
      speechDelivered: false,
      firstSpeechRefusal: null,
      grant: null,
      talkShortcut: null,
      speechFailures: 0,
      speechForcedAt: null,
      recordable: false,
      shared: false,
      text: textWindowOf(null),
      heard: true,
      heardSent: null,
      textSent: null,
      changed: null,
      state: "idle",
      halted: false,
      early: null,
      exited: Promise.withResolvers<void>(),
      mayBeHeld: null,
    };
    this.#live = live;
    return live;
  }

  #report(
    mode: LiveAgentMode,
    effective: LiveAgentPermissions,
    capabilities: readonly string[],
  ): LiveAgentPermissionReport {
    // Both reads and actions (including Finder and practice) return through here.
    // The app's grant can explain a mismatch, never authorize a session.
    const permissions = { ...effective };
    // Windows states go through as the helper reports them: there is no grant to relaunch for.
    for (const name of this.#platform === "macos" ? (["screen", "accessibility"] as const) : []) {
      if (["denied", "missing"].includes(effective[name]) && this.#deps.hostGranted?.(name))
        permissions[name] = "relaunch";
    }
    return {
      permissions,
      ...(this.#deps.rehearsal ? { hasRehearsal: true } : {}),
      // This helper keeps Speech Recognition only as OpenAI's backup, never a gate.
      ...(capabilities.includes("speechBackup") ? { speechBackup: true } : {}),
      // The page offers the local model only where this desktop and its helper can both run it.
      ...(this.#localSpeech && capabilities.includes("localSpeech") ? { localSpeech: true } : {}),
      // The name this Mac's System Settings gives the Act list, so the page can point at it.
      ...(this.#platform === "macos" && typeof process.getSystemVersion === "function"
        ? { controlList: screenShareControlListFor(process.getSystemVersion()) }
        : {}),
      required: requiredPermissions(mode, permissions),
      ready: permissionsReady(mode, permissions),
      modes: possibleModes(permissions),
    };
  }

  /** Nothing more runs: the loop is closed and the grant revoked, before the helper is told. */
  #halt(live: Live): void {
    if (live.halted) return;
    live.halted = true;
    live.running.resolve(false);
    delete live.pendingInput;
    delete live.pendingShortcut;
    if (!live.probe && this.#live === live) this.#starting = null;
    // Before the grant goes: the close names its session.
    live.voice?.close();
    live.loop?.close();
    // Stop, Esc twice, a lost grant, a settings or consent change, lock, sleep and quit forget.
    if (!live.probe && !live.keepFollowUp) this.#followUp.clear();
    else if (!live.probe) this.#followUpVersion = live.config?.version ?? null;
    live.speechRefresh?.();
    live.speechRefresh = null;
    live.speechWait?.();
    live.listenHold?.();
    const grant = live.grants.grant;
    live.grants.revoke();
    live.changed?.();
    if (grant) void this.#deps.server.endSession(grant.session).catch(() => undefined);
  }

  /** Null once the helper runs and its socket is attached; otherwise why it did not start. */
  #open(live: Live): Promise<LiveAgentStartRefusal | LiveAgentBridgeError | null> {
    const open = this.#deps.open ?? openAgentOverlay;
    return new Promise((resolve) => {
      let settled = false;
      const settle = (value: LiveAgentStartRefusal | LiveAgentBridgeError | null) => {
        if (settled) return;
        settled = true;
        resolve(value);
      };
      void open(this.#deps.host, {
        signal: live.controller.signal,
        attach: (socket: NodeStream.Duplex) => {
          // The platform picks the pipe's readers: a Windows hello carries `platform: "windows"`,
          // which the macOS reader refuses.
          const options: LiveAgentPipeOptions = {
            platform: this.#platform,
            onEvent: (event) => this.#event(live, event),
            onReleaseFailure: (held) => {
              if (live.probe) return;
              this.#mayBeHeld(live, held);
              this.#warnRelease(live, live.pipe?.heldButtons);
              if (!live.halted) this.#stop(live);
            },
            onLate: () => live.loop?.helperLate(),
            onClose: (reason, { actOpen, buttons }) => {
              if (reason === "timeout") live.loop?.helperLate();
              // The helper went away mid-act (a crash, a kill): it may not have let go of a key.
              // A stop this Mac started counts too (round 3, H3): halting proves no release.
              if (actOpen && reason !== "closed" && !live.probe) {
                this.#mayBeHeld(live, []);
                this.#warnRelease(live, buttons);
              } else if (!live.probe && !live.halted && reason === "timeout") {
                this.#deps.notify(
                  `Jarvis stopped because the ${this.#machine} helper didn't respond. Start it again.`,
                );
              }
              this.#stop(live);
            },
          };
          live.pipe = new LiveAgentPipe(socket, options);
          settle(null);
        },
        release: () => this.#release(live),
        // Child close can precede socket EOF. The gate reads this before closed().
        mayBeHeld: () => live.mayBeHeld ?? (!live.probe && live.pipe?.actOpen ? [] : null),
        probe: live.probe !== false,
        refused: (reason) => {
          live.exited.resolve();
          settle(reason);
        },
        closed: () => {
          if (!live.probe && live.pipe?.actOpen) this.#warnRelease(live, live.pipe.heldButtons);
          live.pipe?.close();
          if (this.#live === live) this.#live = null;
          live.exited.resolve();
          settle("unavailable");
        },
        notify: (...notice) => {
          if (!live.probe) this.#deps.notify(...notice);
        },
      }).catch(() => {
        live.exited.resolve();
        settle("unavailable");
      });
    });
  }

  /** Lock, sleep, quit, a stop request: stop work, then ask the helper to let go of input. */
  readonly #warned = new WeakSet<Live>();

  #warnRelease(live: Live, buttons: readonly MouseButton[] = []): void {
    if (this.#warned.has(live)) return;
    this.#warned.add(live);
    this.#deps.notify(heldButtonsText(buttons) ?? RELEASE_FAILED);
  }

  async #release(live: Live): Promise<void> {
    const generation = live.loop?.generation ?? 0;
    this.#halt(live);
    const pipe = live.pipe;
    if (!pipe || pipe.closed || pipe.releasedOnStop) return;
    // The gate reads pipe.actOpen until child close. The pipe reports a failed
    // release or unexpected EOF synchronously, even if this wait outlives the
    // child. A separate provisional lock could outlive a proven helper Stop.
    await pipe.request({ op: "cancel", generation }).catch(() => null);
  }

  /** Preserve every reported failure, including keys named by a later stop event. */
  #mayBeHeld(live: Live, held: readonly string[]): void {
    live.mayBeHeld = [...new Set([...(live.mayBeHeld ?? []), ...held])];
  }

  /**
   * Whether GPT-Live voice can run for this session: the build offers it and the helper said
   * `liveVoice`. A probe never streams audio, and before hello only the build decides.
   */
  #liveFor(live: Live): boolean {
    return this.#liveVoice && !live.probe && live.capabilities.includes("liveVoice");
  }

  /** Whether ChatGPT voice can run for this session: the same helper capability carries it. */
  #planFor(live: Live): boolean {
    return this.#planVoice && !live.probe && live.capabilities.includes("liveVoice");
  }

  /** `saved` is the config a settings probe read; a session uses its own. */
  async #hello(live: Live, saved: LiveAgentConfig | null = null): Promise<boolean> {
    const pipe = live.pipe;
    if (!pipe) return false;
    // Setup and its voice check stay on this Mac, so no audio leaves it: they hear through the
    // local model when it is chosen (and Speech Recognition is then not needed), never OpenAI.
    // Windows has no recognizer of its own for Persi, so its on-device choice is the local model.
    live.speech = live.probe
      ? speechBackendOf(saved, false, this.#localSpeech, false, false, this.#platform)
      : live.config === null
        ? this.#platform === "windows"
          ? speechBackendOf(null, false, false, false, false, "windows")
          : "apple"
        : speechBackendOf(
            live.config,
            this.#cloudSpeech,
            this.#localSpeech,
            this.#liveVoice,
            this.#planVoice,
            this.#platform,
          );
    // Sent even when the folder is missing: the helper then answers `model_missing`.
    live.speechModel =
      live.speech === "parakeet-v3"
        ? ((await Promise.resolve()
            .then(() => this.#deps.speechModelFolder?.())
            .catch(() => null)) ?? null)
        : null;
    const reply = await pipe
      .request({
        op: "hello",
        version: LIVE_AGENT_PROTOCOL_VERSION,
        mode: live.mode,
        // ChatGPT voice uses the helper's GPT-Live audio mode as it is: microphone frames out,
        // reply audio in, and its half duplex. Only the desktop knows which voice serves.
        ...(live.speech === "apple"
          ? {}
          : {
              speechBackend:
                live.speech === "chatgpt-voice" ? LIVE_AGENT_LIVE_VOICE_BACKEND : live.speech,
            }),
        ...(live.speechModel === null ? {} : { speechModel: live.speechModel }),
      })
      .catch(() => null);
    if (!reply || "error" in reply || !isCompatibleHello(reply, this.#platform) || live.halted)
      return false;
    live.permissions = reply.permissions;
    live.capabilities = reply.capabilities;
    // Only hello names the capabilities, so the first one may have asked for the local model. The
    // helper then says `not_built` itself; no later hello asks again.
    if (this.#platform === "macos" && !reply.capabilities.includes("localSpeech")) {
      this.#localSpeech = false;
      if (live.speech === "parakeet-v3") live.speech = "apple";
    }
    // GPT-Live needs the helper to stream and play audio: without it no audio leaves this Mac.
    if (live.speech === "openai-live" && !reply.capabilities.includes("liveVoice")) {
      live.speech = "apple";
      this.#deps.notify(voiceHelperText("GPT-Live", this.#machine));
    }
    if (live.speech === "chatgpt-voice" && !reply.capabilities.includes("liveVoice")) {
      live.speech = "apple";
      this.#deps.notify(voiceHelperText("ChatGPT voice", this.#machine));
    }
    // Before anything shows: the helper's overlays start hidden from recordings.
    await this.#share(live);
    await this.#text(live);
    await this.#heard(live);
    return !live.halted;
  }

  /** Mint the first OpenAI speech secret and schedule renewals; never holds up start. */
  #speechKeys(live: Live): Promise<boolean> {
    if (live.capabilities.includes("cloudSpeech")) return this.#speechKey(live, true);
    live.speechMint = "refused";
    this.#deps.notify(
      speechUnavailableText("helper", appleSpeechAllowed(live.permissions?.speech), this.#machine),
    );
    return Promise.resolve(false);
  }

  /** True when the helper took a new secret. */
  async #speechKey(live: Live, first: boolean): Promise<boolean> {
    if (live.speechMint !== "idle") return false;
    live.speechMint = "pending";
    live.speechRefresh?.();
    live.speechRefresh = null;
    let sent: LiveAgentBridgeError | number | "over";
    try {
      sent = await this.#sendSpeechKey(live);
    } finally {
      live.speechMint = "idle";
    }
    if (sent === "over") return false;
    const error = typeof sent === "number" ? null : sent;
    if (error === null) live.speechDelivered = true;
    const appleGranted = this.#appleSpeechGranted(live);
    const refusal =
      error !== null &&
      error !== "speech_unavailable" &&
      error !== "unavailable" &&
      error !== "timeout" &&
      error !== "busy" &&
      error !== "internal";
    if (first && error !== null) {
      this.#deps.notify(
        speechUnavailableText(error, appleSpeechAllowed(live.permissions?.speech), this.#machine),
      );
      if (live.capabilities.includes("speechBackup"))
        void live.pipe?.request({ op: "speechKey", unavailable: true }).catch(() => null);
    }
    // Changing a key or consent ends the grant. Retry only transport and service failures.
    if (refusal) {
      live.speechMint = "refused";
      const reason = SPEECH_REFUSALS[error] ?? "Check Settings before your next session.";
      if (first) {
        // Show the refusal on the pill too; keep the mic on only when Speech Recognition is granted.
        if (live.loop) {
          this.#applyFirstSpeechRefusal(live, error, reason);
        } else {
          live.firstSpeechRefusal = { error, reason };
        }
      } else {
        this.#deps.notify(
          `${reason} Jarvis won't request OpenAI speech access again this session.`,
        );
        // A mic that stays on never moves to Apple speech quietly: it forgets the refused secret,
        // turns off and says why. A helper that never took a secret stayed on this Mac all along.
        if (live.speechDelivered) {
          void this.#micStop(
            live,
            speechRefusalStopText(reason, appleGranted, this.#machine),
            true,
          );
        }
      }
      return false;
    }
    // Renew at 45 min (or 75% of remaining TTL, >= 60 s); retry transient failures on the backoff ladder.
    const wait =
      typeof sent === "number"
        ? Math.min(
            SPEECH_KEY_REFRESH_MS,
            Math.max(60_000, Math.floor((sent - this.#wallNow()) * 0.75)),
          )
        : (SPEECH_KEY_RETRY_MS[live.speechFailures] ?? SPEECH_KEY_REFRESH_MS);
    live.speechFailures = error === null ? 0 : live.speechFailures + 1;
    live.speechRefresh = this.#after(wait, () => {
      live.speechRefresh = null;
      if (!live.halted && this.#live === live) void this.#speechKey(live, false);
    });
    return error === null;
  }

  #appleSpeechGranted(live: Live): boolean {
    return live.permissions?.speech === "granted";
  }

  #applyFirstSpeechRefusal(live: Live, error: LiveAgentBridgeError, reason: string): void {
    if (live.halted || !live.pipe || !live.capabilities.includes("micStop")) return;
    if (this.#appleSpeechGranted(live)) {
      if (live.state === "idle") {
        live.pipe.notify({
          op: "state",
          state: "idle",
          label: speechUnavailableText(error, true, this.#machine).slice(0, 120),
        });
      }
    } else {
      void this.#micStop(live, speechRefusalStopText(reason, false, this.#machine), true);
    }
  }

  /** Turns the helper's mic off with the reason the pill shows. Older helpers keep listening. */
  async #micStop(live: Live, reason: string, forgetKey = false): Promise<void> {
    if (live.halted || !live.pipe || !live.capabilities.includes("micStop")) return;
    await live.pipe
      .request({
        op: "listen",
        on: false,
        reason: reason.slice(0, 160),
        ...(forgetKey ? { forgetKey: true as const } : {}),
      })
      .catch(() => null);
  }

  /** When the helper took a new secret, its expiry; "over" when the session ended meanwhile. */
  async #sendSpeechKey(live: Live): Promise<LiveAgentBridgeError | number | "over"> {
    const server = this.#deps.server;
    const answer = server.speechSecret
      ? await server.speechSecret(live.controller.signal).catch(() => null)
      : null;
    // A secret asked for by an ended session is dropped, never handed to a later helper.
    if (live.halted || this.#live !== live) return "over";
    if (!answer?.ok) return answer?.error ?? "unavailable";
    if (!live.pipe) return "unavailable";
    const { secret, model, expiresAtMs } = answer.value;
    const reply = await live.pipe.request({ op: "speechKey", secret, model }).catch(() => null);
    if (live.halted || this.#live !== live) return "over";
    return !reply || "error" in reply ? "unavailable" : expiresAtMs;
  }

  /** The helper's secret expired or never came: ask for a new one now, at most once a minute. */
  #speechKeyLost(
    live: Live,
    reason: LiveAgentSpeechFallbackReason | LiveAgentSpeechKeyLostReason,
  ): void {
    if (reason !== "expired" && reason !== "no_key") return;
    if (
      live.probe ||
      live.speech !== "openai-realtime" ||
      !live.capabilities.includes("cloudSpeech")
    )
      return;
    if (live.speechMint !== "idle") return;
    const now = this.#now();
    if (live.speechForcedAt !== null && now - live.speechForcedAt < SPEECH_KEY_FORCED_EVERY_MS)
      return;
    live.speechForcedAt = now;
    void this.#speechKey(live, false);
  }

  /**
   * Asks the helper to show or hide its overlay windows in screen recordings and sharing, when the
   * latest setting differs from what it uses. Never touches what the helper captures.
   */
  async #share(live: Live): Promise<void> {
    const pipe = live.pipe;
    if (!pipe || live.halted || !live.capabilities.includes("recordable")) return;
    const on = live.recordable;
    if (live.shared === on) return;
    live.shared = on;
    const reply = await pipe.request({ op: "recordable", on }).catch(() => null);
    // Not applied: the next change or start asks again.
    if ((!reply || "error" in reply || reply.on !== on) && live.shared === on) live.shared = !on;
  }

  /**
   * Gives the helper the text window settings when they differ from what it last applied or
   * reported. Display only: the frame stays on the Mac, and the session goes on.
   */
  async #text(live: Live): Promise<void> {
    const pipe = live.pipe;
    // Only a session shows the window: a settings probe or voice check never resets its frame.
    if (!pipe || live.halted || live.probe || !live.capabilities.includes("textWindow")) return;
    const wanted = live.text;
    const sent = JSON.stringify(wanted);
    if (live.textSent === sent) return;
    live.textSent = sent;
    const reply = await pipe.request({ op: "textWindow", ...wanted }).catch(() => null);
    // Not applied: the next change or start asks again.
    if ((!reply || "error" in reply || reply.visible !== wanted.visible) && live.textSent === sent)
      live.textSent = null;
  }

  /**
   * Tells the helper whether to show the person's own words when that differs from what it last
   * applied. Display only, like the text window; a helper without `heard` shows them.
   */
  async #heard(live: Live): Promise<void> {
    const pipe = live.pipe;
    if (!pipe || live.halted || live.probe || !live.capabilities.includes("heard")) return;
    const visible = live.heard;
    if (live.heardSent === visible) return;
    live.heardSent = visible;
    const reply = await pipe.request({ op: "heard", visible }).catch(() => null);
    // Not applied: the next change or start asks again.
    if ((!reply || "error" in reply || reply.visible !== visible) && live.heardSent === visible)
      live.heardSent = null;
  }

  /**
   * Gives the bar its model and speed (capability `barOptions`). Display only, and sent again after
   * every change, so the chip never keeps a pick that was not saved.
   */
  async #options(live: Live, known: LiveAgentPlanStatus | null = null): Promise<void> {
    if (live.halted || live.probe || !live.capabilities.includes("barOptions")) return;
    const asked = live.config;
    let plan = known;
    if (!plan && asked?.provider === "codex-plan")
      plan = planStatusOf(await this.#deps.server.planStatus?.(false).catch(() => null));
    const { pipe, config } = live;
    // Another model was chosen while the answer was on its way: that change sends its own.
    if (live.halted || !pipe || !config || config.model !== asked?.model) return;
    const bar = barOptionsOf(config, plan);
    if (!bar) return;
    live.bar = bar;
    await pipe.request({ op: "options", ...bar }).catch(() => null);
  }

  /** A pick in the bar's menu. Only a line of the list the bar shows, and not the current one. */
  #pick(live: Live, kind: "model" | "speed", choice: string): void {
    const picked = (kind === "model" ? live.bar?.models : live.bar?.speeds)?.find(
      (entry) => entry.id === choice,
    );
    if (!picked || !live.loop || !this.#deps.server.planChoose) return;
    if (kind === "speed") {
      if (!picked.on) void this.#choosePlan(live, { tier: picked.id as LiveAgentPlanTier }, picked);
      return;
    }
    const waiting = live.pickedModel !== undefined;
    // The current model again takes back a pick that has not started yet.
    if (picked.on) delete live.pickedModel;
    else live.pickedModel = picked;
    if (!waiting && !picked.on) void this.#pickModel(live);
  }

  /** The request that runs finishes on its model; the next one starts on the picked model. */
  async #pickModel(live: Live): Promise<void> {
    const busy = () => live.loop?.busy === true || live.hearing === true || live.held !== undefined;
    if (busy() && live.pickedModel)
      live.loop?.speechNote(`${live.pickedModel.label} starts with your next request.`);
    while (!live.halted && live.pickedModel && busy())
      await new Promise<void>((resolve) => void this.#after(PICK_WAIT_MS, resolve));
    const picked = live.pickedModel;
    delete live.pickedModel;
    if (!live.halted && picked) await this.#choosePlan(live, { model: picked.id }, picked);
  }

  /**
   * Saves a plan choice for the running session. A speed keeps the grant. A model ends it on the
   * server while the consent stays (the screen still goes to ChatGPT), so a new grant follows at
   * once and nobody is sent to Settings.
   */
  async #choosePlan(
    live: Live,
    choice: LiveAgentPlanChoice,
    picked?: LiveAgentBarOption,
  ): Promise<unknown> {
    const save = async () => {
      const answer: unknown = await this.#deps.server.planChoose?.(choice).catch(() => null);
      const plan = planStatusOf(answer);
      const saved =
        plan !== null &&
        (choice.model === undefined || plan.model === choice.model) &&
        (choice.tier === undefined || plan.tier === choice.tier);
      if (!saved && picked && !live.halted)
        live.loop?.speechNote(`${picked.label} could not be chosen. Check Settings.`);
      return { answer, plan };
    };
    const { answer, plan } =
      choice.model === undefined ? await save() : await this.#regrant(live, save);
    if (!live.halted) await this.#options(live, plan);
    return answer ?? { ok: false, error: "unavailable" };
  }

  /**
   * Runs a change that ends this session's grant on the server, then takes the next one. Checks
   * wait for it, and what the person says or types meanwhile runs right after.
   */
  async #regrant<T>(live: Live, change: () => Promise<T>): Promise<T> {
    const held: HelperEvent[] = (live.held = []);
    const renew = async () => {
      const result = await change();
      if (live.halted) return result;
      const config = await this.#deps.server.getConfig(live.controller.signal).catch(() => null);
      // Nothing was saved: the grant that holds still names these settings.
      if (live.halted || (config?.ok && config.value.version === live.config?.version))
        return result;
      // The old grant is over, so the new one replaces none.
      const grant = await this.#newGrant(live, live.applied ?? live.mode, false);
      if (grant) live.grant = grant;
      else if (!live.halted) this.#stop(live);
      return result;
    };
    const renewed = live.grants.during(renew());
    live.renewing = renewed.catch(() => undefined);
    try {
      return await renewed;
    } finally {
      delete live.held;
      delete live.renewing;
      for (const event of held) if (!live.halted) this.#event(live, event);
    }
  }

  /** Keeps an event for after a grant renewal. Newer words of one utterance replace older ones. */
  #hold(held: HelperEvent[], event: HelperEvent): void {
    const last = held.at(-1);
    if (last?.event === "partial" && event.event === "partial") held.pop();
    if (held.length < MAX_EARLY_EVENTS) held.push(event);
  }

  #event(live: Live, event: HelperEvent): void {
    // Round 3, H3: a stop that says a key may still be down is recorded even after this Mac
    // started the stop; it is the one report that names what is held.
    if (event.event === "stop" && event.released === false && !live.probe) {
      this.#mayBeHeld(live, event.held ?? []);
      this.#warnRelease(live, live.pipe?.heldButtons);
    }
    if (live.halted) return;
    // The loop shows the note; Settings learns from the marker that the model itself failed.
    if (event.event === "speechFallback" && event.reason === "model_failed" && live.speechModel)
      void markLocalSpeechLoadFailed(live.speechModel);
    // The loop still shows its note; the session only renews the secret.
    if (event.event === "speechFallback") this.#speechKeyLost(live, event.reason);
    switch (event.event) {
      case "speechKeyLost":
        // Only the session acts on it: the words of the turn, if any, come with their own events.
        this.#speechKeyLost(live, event.reason);
        return;
      case "practice":
        if (
          this.#live === live &&
          live.probe === "voiceCheck" &&
          live.practice &&
          !live.practice.signal.aborted
        )
          live.practice.onSignal?.(event.signal);
        return;
      case "stop":
        // Only the idle limit is a pause: the person may speak again within the record's time.
        if (event.reason === "idle_timeout") live.keepFollowUp = true;
        this.#stop(live);
        return;
      case "permissions":
        live.permissions = event.permissions;
        live.changed?.();
        if (live.listenHold && appleSpeechAllowed(event.permissions.speech)) live.listenHold(true);
        if (live.loop && live.applied && !permissionsReady(live.applied, event.permissions))
          this.#stop(live);
        else if (live.loop && live.mode !== live.applied) void this.#reconcile(live);
        return;
      case "mode":
        // The product always acts: an older panel's mode choice changes nothing.
        return;
      case "textWindow":
        // The helper already shows what the person chose, so the save that follows sends nothing.
        live.text = { ...live.text, visible: event.visible };
        live.textSent = JSON.stringify(live.text);
        void this.#deps.saveDisplay?.({ textWindow: event.visible })?.catch(() => undefined);
        return;
      case "choose":
        this.#pick(live, event.kind, event.choice);
        return;
      case "openSettings":
        // Only after the bar was given its options, like a pick.
        if (live.bar) void this.#deps.openSettings?.().catch(() => undefined);
        return;
      case "voiceIn":
        live.voice?.input(event.pcm);
        return;
      case "voicePlaying":
        live.voice?.playing(event.on);
        return;
      default:
        if (event.event === "partial") live.hearing = event.text.trim() !== "";
        else if (["final", "typed", "mute"].includes(event.event)) live.hearing = false;
        if (live.held) return this.#hold(live.held, event);
        if (live.listenHold && ["typed", "mute", "takeover", "final"].includes(event.event))
          live.listenHold();
        if (live.loop && live.voice) this.#voiceEvent(live, live.loop, live.voice, event);
        else if (live.loop) live.loop.handle(event);
        else if (live.early && live.early.length < MAX_EARLY_EVENTS) live.early.push(event);
        else if (event.event === "speechFallback" && event.from === LIVE_AGENT_LOCAL_SPEECH_BACKEND)
          live.localFallback = event;
    }
  }

  /**
   * GPT-Live voice sees the helper's speech first: a new utterance may open a session, and its
   * final waits for GPT-Live's settled words. Everything still reaches the loop in order.
   */
  #voiceEvent(live: Live, loop: LiveAgentLoop, voice: LiveVoice, event: HelperEvent): void {
    switch (event.event) {
      case "partial":
        if (event.utterance > live.voiceUtterance) {
          live.voiceUtterance = event.utterance;
          voice.utteranceOpened(event.utterance);
        }
        loop.handle(event);
        return;
      case "final": {
        live.voiceUtterance = Math.max(live.voiceUtterance, event.utterance);
        const later: HelperEvent[] = [];
        live.afterFinal = later;
        // The case narrows `event` to the final, which the shared type keeps as one union member.
        voice.final(event as FinalEvent, (ready) => {
          if (live.afterFinal === later) live.afterFinal = null;
          for (const next of [ready, ...later.splice(0)])
            if (!live.halted && live.loop === loop) loop.handle(next);
        });
        return;
      }
      case "typed":
        voice.typed();
        loop.handle(event);
        return;
      default:
        if (event.event === "mute" && live.afterFinal !== null) live.afterFinal.push(event);
        else loop.handle(event);
    }
  }

  /**
   * Waits until every permission `mode` needs is granted: "ready", or "changed" when the person
   * picked another mode meanwhile, or "over" on stop or time out.
   */
  async #ready(live: Live, mode: LiveAgentMode): Promise<"ready" | "changed" | "over"> {
    const deadline = this.#now() + CHECKLIST_MAX_MS;
    while (!live.halted) {
      if (live.mode !== mode) return "changed";
      if (live.permissions && permissionsReady(mode, live.permissions)) return "ready";
      const left = deadline - this.#now();
      if (left <= 0) return "over";
      await new Promise<void>((resolve) => {
        const cancel = this.#after(left, resolve);
        const previous = live.changed;
        live.changed = () => {
          cancel();
          live.changed = null;
          previous?.();
          resolve();
        };
      });
    }
    return "over";
  }

  /** The grant for the mode, checked against the consent on file. Null stops the session. */
  #grant(live: Live, mode: LiveAgentMode): Promise<LiveAgentGrant | null> {
    // Checks wait while the server swaps grants: it ends the old one as it issues the new one.
    return live.grants.during(this.#newGrant(live, mode));
  }

  /** `replaces` false: the grant before it was ended by a saved change, so it names none. */
  async #newGrant(
    live: Live,
    mode: LiveAgentMode,
    replaces = true,
  ): Promise<LiveAgentGrant | null> {
    const previous = replaces ? live.grants.grant?.session : undefined;
    // A PC grant must say windows: the server checks it for its whole life with the PC's rules
    // (a one-app PC share read as a Mac share is revoked at the first check).
    const grant =
      this.#platform === "windows"
        ? await this.#deps.server.startSession(mode, live.controller.signal, previous, "windows")
        : await this.#deps.server.startSession(mode, live.controller.signal, previous);
    // A grant issued but never kept is ended at once, so no live session is left behind (M-07).
    const drop = () => {
      if (grant.ok) void this.#deps.server.endSession(grant.value.session).catch(() => undefined);
      return null;
    };
    if (live.halted) return drop();
    if (!grant.ok) {
      const recovery =
        live.config?.provider === "anthropic" ? claudeFailureText(grant.error) : null;
      if (recovery) live.grantError = grant.error;
      this.#deps.notify(
        grant.error === "consent_required"
          ? "Confirm who receives the screen in Settings first."
          : (recovery ?? `This ${this.#machine}'s Persi service did not allow the session.`),
      );
      return null;
    }
    // A grant for another mode than asked would start the helper wider than the person chose,
    // and a mode change would never settle: it is never used.
    if (grant.value.mode !== mode) {
      this.#deps.notify(`This ${this.#machine}'s Persi service did not allow the session.`);
      return drop();
    }
    let config = live.config;
    // Refuse a new scope even if the server also changed the settings version while starting.
    if (
      (config && !sameLiveAgentShare(config.share, grant.value.share, this.#platform)) ||
      (live.grants.grant &&
        !sameLiveAgentShare(live.grants.grant.share, grant.value.share, this.#platform))
    ) {
      this.#deps.notify(SETTINGS_CHANGED);
      return drop();
    }
    if (config === null || grant.value.configVersion !== config.version) {
      const fresh = await this.#deps.server.getConfig(live.controller.signal).catch(() => null);
      if (live.halted) return drop();
      if (!fresh?.ok || fresh.value.version !== grant.value.configVersion) {
        this.#deps.notify(
          "Jarvis couldn't verify the current settings. Check Settings and try again.",
        );
        return drop();
      }
      config = fresh.value;
      live.config = config;
      // Where speech becomes text was fixed at hello: a grant for another choice is not this one.
      if (
        !live.probe &&
        speechBackendOf(
          config,
          this.#cloudSpeech,
          this.#localSpeech,
          this.#liveFor(live),
          this.#planFor(live),
          this.#platform,
        ) !== live.speech
      ) {
        this.#deps.notify(SETTINGS_CHANGED);
        return drop();
      }
    }
    if (!sameLiveAgentShare(config.share, grant.value.share, this.#platform)) {
      this.#deps.notify(SETTINGS_CHANGED);
      return drop();
    }
    if (!consentCovers(config, grant.value.recipients, [], this.#platform)) {
      this.#deps.notify("Confirm who receives the screen in Settings first.");
      return drop();
    }
    // OpenAI speech sends the microphone too: the consent on file must name who hears it.
    const audio = live.probe
      ? []
      : speechAudioRecipients(
          config,
          this.#cloudSpeech,
          this.#liveFor(live),
          this.#planFor(live),
          this.#platform,
        );
    if (!consentCovers(config, grant.value.recipients, audio, this.#platform)) {
      this.#deps.notify(
        audio.includes(LIVE_AGENT_LIVE_AUDIO_RECIPIENT)
          ? "Confirm in Settings that OpenAI GPT-Live receives your voice first."
          : audio.includes(LIVE_AGENT_PLAN_VOICE_AUDIO_RECIPIENT)
            ? "Confirm in Settings that OpenAI ChatGPT voice receives your voice first."
            : "Confirm in Settings that OpenAI receives your voice first.",
      );
      return drop();
    }
    live.grants.set(grant.value);
    return grant.value;
  }

  #startupFailed(live: Live, message: string): void {
    if (live.halted || live.probe || this.#live !== live) return;
    this.#stop(live);
    this.#deps.notify(message);
  }

  async #continue(live: Live): Promise<void> {
    const pipe = live.pipe;
    if (!pipe) return;
    if (!live.permissions || !permissionsReady(live.mode, live.permissions)) {
      // The helper shows its first-run checklist only when asked; a settings probe never asks.
      const checked = await pipe.request({ op: "permissions", action: "check" }).catch(() => null);
      if (live.halted) return;
      if (!checked || "error" in checked) {
        if (checked?.error === "stopped" || checked?.error === "cancelled") return this.#stop(live);
        return this.#startupFailed(
          live,
          `Jarvis couldn't check this ${this.#machine}'s permissions. Check Settings and try again.`,
        );
      }
      live.permissions = checked.permissions;
    }
    for (;;) {
      const ready = await this.#ready(live, live.mode);
      if (ready === "over")
        return this.#startupFailed(
          live,
          "Permission setup timed out. Finish setup in Settings and start Jarvis again.",
        );
      if (ready === "ready") break;
    }
    const grant = await this.#grant(live, live.mode);
    if (!grant) return this.#stop(live);
    const config = live.config!;
    // The secret is asked for while the helper starts. The loop then waits for it at most
    // SPEECH_KEY_WAIT_MS from here, so a refusal is known before anything listens; without
    // Speech Recognition only listen holds longer.
    let keyed: Promise<void> | null = null;
    if (live.speech === "openai-realtime") {
      const ready = this.#speechKeys(live);
      live.firstKey = ready;
      void ready.then(() => {
        if (live.firstKey === ready) live.firstKey = null;
      });
      keyed = new Promise<void>((resolve) => {
        let cancel = () => {};
        const done = () => {
          if (live.speechWait !== done) return;
          live.speechWait = null;
          cancel();
          resolve();
        };
        live.speechWait = done;
        cancel = this.#after(SPEECH_KEY_WAIT_MS, done);
        void ready.then(done);
      });
    }
    live.early = live.localFallback ? [live.localFallback] : [];
    const started = await this.#startHelper(live, pipe, grant);
    if (live.halted) return;
    if (!started) return this.#stop(live);
    await keyed;
    if (live.halted) return;
    // The person may have picked another mode while the grant was on its way: the helper keeps
    // the narrower one, and so does the loop until a grant for the choice arrives.
    live.applied = grant.mode;
    const server = this.#deps.server;
    // GPT-Live adds only its voice: with replies not spoken it would cost money and time and give
    // nothing back, so the words from this Mac go straight to the loop.
    if (live.speech === "openai-live" && config.speak && server.voice && server.voiceSend) {
      const { voice, voiceSend } = server;
      live.voice = new VoiceRelay({
        server: { voice: voice.bind(server), voiceSend: voiceSend.bind(server) },
        session: () => live.grants.grant?.session ?? null,
        helper: (request) => pipe.request(request),
        now: this.#now,
        after: this.#after,
        fallback: (reason) => live.loop?.speechNote(voiceFallbackText(reason)),
        note: (text) => live.loop?.speechNote(text),
      });
    }
    const voiceWindow = this.#deps.voiceWindow;
    if (
      live.speech === "chatgpt-voice" &&
      server.planVoice &&
      server.planVoiceSend &&
      voiceWindow
    ) {
      const { planVoice, planVoiceSend } = server;
      live.voice = new PlanVoiceRelay({
        server: { planVoice: planVoice.bind(server), planVoiceSend: planVoiceSend.bind(server) },
        window: voiceWindow,
        session: () => live.grants.grant?.session ?? null,
        helper: (request) => pipe.request(request),
        now: this.#now,
        after: this.#after,
        fallback: (reason) => live.loop?.speechNote(planVoiceFallbackText(reason)),
        note: (text) => live.loop?.speechNote(text),
      });
    }
    live.loop = new LiveAgentLoop(
      {
        helper: {
          get actOpen() {
            return pipe.actOpen;
          },
          // A released line the voice speaks is only shown here: one voice at a time. A line the
          // server did not take, or that the voice then did not say, is spoken on this Mac with
          // its exact words, in order, so it is never lost, unless Stop came meanwhile (nothing
          // speaks after Stop) or the person spoke again before its turn in this Mac's voice
          // came. Only a `result` line goes to the voice: a refusal, a failure, a blocked step or
          // "nothing changed" (`exact`), or a line with no kind, is spoken here word for word.
          request: async (body, said) => {
            const voice = live.voice;
            if (body.op !== "say" || !body.speak || !voice) return pipe.request(body);
            const queue = (speak: () => Promise<unknown> | undefined) => {
              live.macQueued += 1;
              live.macVoice = live.macVoice
                .then(() => (live.halted ? undefined : speak()))
                .then(
                  () => undefined,
                  () => undefined,
                )
                .finally(() => {
                  live.macQueued -= 1;
                });
            };
            // This Mac speaks a line after the lines before it, so the two voices never overlap.
            const onMac = (passed: () => boolean) => {
              if (live.macQueued === 0)
                return pipe.request(passed() ? { ...body, speak: false } : body);
              const shown = pipe.request({ ...body, speak: false });
              queue(() => (passed() ? undefined : pipe.request(body)));
              return shown;
            };
            if (said?.kind !== "result") return onMac(voice.macLine());
            const line = voice.say(body.text);
            const taken = await line.taken;
            if (!taken && !live.halted) return onMac(line.passed);
            const shown = pipe.request({ ...body, speak: false });
            if (taken)
              queue(async () => {
                if ((await line.heard) === false && !live.halted && !line.passed())
                  await pipe.request(body);
              });
            return shown;
          },
          // "Show what Persi Jarvis heard" off: the bubble gets the state without the person's
          // words. The loop still has them, and so do the planner and the log.
          notify: (body) => {
            live.state = body.state;
            if (live.heard || body.transcript === undefined) return pipe.notify(body);
            const { transcript: _heard, ...shown } = body;
            return pipe.notify(shown);
          },
        },
        ...(this.#deps.openSettings ? { openSettings: this.#deps.openSettings } : {}),
        ...(this.#deps.appControl ? { appControl: this.#deps.appControl } : {}),
        // Asked for in words: the same path as a pick in the bar, so a new model renews the grant
        // before anything is said and the bar shows what was saved.
        ...(this.#deps.server.planChoose
          ? { planChoose: (choice: LiveAgentPlanChoice) => this.#choosePlan(live, choice) }
          : {}),
        installedApp: installedMacApp,
        // The helper's platform, checked at hello: the PC's safety rules, chords, names and paths.
        // A Mac loop gets none, so every Mac reading stays as it was.
        ...(this.#platform === "windows" ? { platform: this.#platform } : {}),
        capabilities: live.capabilities,
        server: this.#deps.server,
        grants: live.grants,
        speak: config.speak,
        confirmSeconds: confirmSecondsOf(config),
        now: this.#now,
        after: this.#after,
        ...(this.#deps.idleMs ? { idleMs: this.#deps.idleMs } : {}),
        record: this.#deps.record,
        followUp: this.#followUp,
        lost: () => {
          if (this.#live === live) {
            this.#deps.notify("The session ended because its permission from Persi ended.");
            this.#stop(live);
          }
        },
        modeChanged: (mode) => this.#modeChanged(live, mode),
        requestId: () => `req-${NodeCrypto.randomBytes(16).toString("hex")}`,
        // "Open main.py": fixed paths inside the project of the editor in front, never more.
        files: { reader: nodeFileReader(NodeFSP), home: NodeOS.homedir() },
        // After a local model falls back, the helper reports Speech Recognition as it really is.
        appleSpeech: () => {
          const speech = live.permissions?.speech;
          return speech === undefined || speech === "granted" || speech === "notRequired";
        },
      },
      narrowerMode(grant.mode, live.mode),
      undefined,
      live.mode,
    );
    const early = live.early;
    live.early = null;
    for (const event of early) live.loop.handle(event);
    live.running.resolve(true);
    const noSpeech =
      live.speech === "openai-realtime" &&
      !appleSpeechAllowed(live.permissions?.speech) &&
      (live.speechMint === "refused" || live.speechFailures > 0);
    const firstRefusal = live.firstSpeechRefusal;
    live.firstSpeechRefusal = null;
    const blockFirstMic =
      firstRefusal !== null &&
      live.capabilities.includes("micStop") &&
      !this.#appleSpeechGranted(live);
    // Never rearm behind someone who already submitted a request or touched the mic.
    if (
      this.#live === live &&
      !blockFirstMic &&
      live.pendingInput !== undefined &&
      !(live.pendingInput && noSpeech) &&
      !early.some(({ event }) => event === "typed" || event === "mute" || event === "final")
    )
      void this.listen(live.pendingInput, live.pendingShortcut);
    delete live.pendingInput;
    delete live.pendingShortcut;
    if (this.#live === live && firstRefusal !== null) {
      this.#applyFirstSpeechRefusal(live, firstRefusal.error, firstRefusal.reason);
    }
    if (live.mode !== live.applied) void this.#reconcile(live);
    void this.#options(live);
  }

  #talkShortcut(live: Live): string | null {
    const held = this.#deps.talkShortcut ? this.#deps.talkShortcut() : live.config?.shortcut;
    const talkShortcut =
      live.capabilities.includes("talkShortcut") && live.config && held
        ? canonicalAccelerator(held, this.#platform === "windows" ? "win32" : "darwin")
        : null;
    return talkShortcut && /^(?:[A-Za-z0-9]+\+)+[A-Za-z0-9]+$/.test(talkShortcut)
      ? talkShortcut
      : null;
  }

  /** `start` with the grant's mode and recipients; a running helper takes it as a mode change. */
  async #startHelper(live: Live, pipe: LiveAgentPipe, grant: LiveAgentGrant): Promise<boolean> {
    const talkShortcut = this.#talkShortcut(live);
    const started = await pipe
      .request({
        op: "start",
        ...(talkShortcut ? { talkShortcut } : {}),
        mode: grant.mode,
        speak: live.config?.speak ?? false,
        recipients: grant.recipients,
        share: grant.share,
      })
      .catch(() => null);
    if (live.halted) return false;
    if (started && !("error" in started) && started.started) {
      live.grant = grant;
      live.talkShortcut = talkShortcut;
      return true;
    }
    const error = started && "error" in started ? started.error : null;
    if (!live.probe && error !== "stopped" && error !== "cancelled")
      this.#deps.notify(
        error === "no_permission"
          ? this.#platform === "windows"
            ? START_NO_PERMISSION_PC
            : START_NO_PERMISSION
          : `Jarvis couldn't start the ${this.#machine} helper. Try again.`,
      );
    return false;
  }

  /** The person picked a mode in the panel: acting less applies at once, more needs a grant. */
  #modeChanged(live: Live, mode: LiveAgentMode): void {
    live.mode = mode;
    if (live.applied) live.loop?.setMode(narrowerMode(live.applied, mode));
    live.changed?.();
    void this.#reconcile(live);
  }

  /**
   * Brings the grant and the helper to the person's latest choice, one change at a time. The
   * current grant keeps working meanwhile in the narrower of the two modes, so a request made
   * while Act waits for a permission still runs in Guide. Each round takes the latest choice, a
   * grant is only ever replaced by a newer start, and the helper widens only on a new `start`.
   */
  async #reconcile(live: Live): Promise<void> {
    if (live.reconciling) return;
    live.reconciling = true;
    try {
      while (!live.halted && live.loop && live.pipe && live.applied && live.mode !== live.applied) {
        const want = live.mode;
        live.loop.setMode(narrowerMode(live.applied, want));
        const ready = await this.#ready(live, want);
        if (live.halted) return;
        if (ready === "changed") continue;
        if (ready === "over") {
          // Stay in the mode that works; a later choice or permission tries again.
          this.#deps.notify(
            `That mode needs permissions this ${this.#machine} has not given Persi yet.`,
          );
          return;
        }
        const grant = await this.#grant(live, want);
        if (live.halted) return;
        if (!grant) return this.#stop(live);
        if (!(await this.#startHelper(live, live.pipe, grant))) {
          if (live.halted) return;
          return this.#stop(live);
        }
        live.applied = grant.mode;
        live.loop.setMode(narrowerMode(grant.mode, live.mode));
      }
    } finally {
      live.reconciling = false;
    }
  }
}

/** Appends finished requests to a private JSONL file: numbers and verbs, never content. */
export function timingLog(file: string): (row: TimingRow) => void {
  let queue: Promise<void> = Promise.resolve();
  return (row) => {
    // Wall time locates a row beside OS diagnostics. Durations use only the monotonic clock.
    // @effect-diagnostics-next-line globalDate:off -- Private, local receipt timestamp.
    const finishedAtMs = Date.now();
    const line = `${JSON.stringify({ v: 1, finishedAtMs, ...row })}\n`;
    queue = queue
      .then(async () => {
        await NodeFSP.mkdir(NodePath.dirname(file), { recursive: true, mode: 0o700 });
        await NodeFSP.appendFile(file, line, { mode: 0o600 });
        await NodeFSP.chmod(file, 0o600);
      })
      .catch(() => undefined);
  };
}
