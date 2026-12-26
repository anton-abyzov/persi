/**
 * Jarvis 2 deterministic safety gate, 0 ms instant Mac command parser, ephemeral unfamiliar-app
 * layout cache, and native Swift helper JSONL wire contract.
 */
import * as Schema from "effect/Schema";

export type Jarvis2ActionKind =
  | "open_app"
  | "focus_app"
  | "look"
  | "click"
  | "type_text"
  | "hotkey"
  | "scroll"
  | "overlay_annotate"
  | "send_message"
  | "delete_file"
  | "purchase_or_pay"
  | "submit_auth"
  | "change_system_setting"
  | "run_shell";

export interface Jarvis2ProposedAction {
  readonly id: string;
  readonly kind: Jarvis2ActionKind;
  readonly targetApp?: string;
  readonly label?: string;
  readonly text?: string;
  readonly x?: number;
  readonly y?: number;
  readonly irreversibleHint?: boolean;
}

export type Jarvis2SafetyVerdict =
  | { readonly decision: "harmless_immediate"; readonly reason: string }
  | {
      readonly decision: "confirm_physical_click";
      readonly reason: string;
      readonly voiceApprovalAllowed: false;
    }
  | { readonly decision: "blocked"; readonly reason: string };

const PROTECTED_APP_PATTERNS = [
  "system settings",
  "system preferences",
  "keychain",
  "1password",
  "bitwarden",
  "passwords",
  "securityagent",
] as const;

const IRREVERSIBLE_KINDS = new Set<Jarvis2ActionKind>([
  "send_message",
  "delete_file",
  "purchase_or_pay",
  "submit_auth",
  "change_system_setting",
]);

const RISKY_LABEL_PATTERN =
  /\b(send|post|publish|delete|erase|remove permanently|empty trash|pay|purchase|checkout|buy now|sign in|log in|authorize|grant access|allow|sudo|rm -rf)\b/i;

const FORBIDDEN_PERSI_STATE_PATTERN = /statev2\.sqlite|serversecretstore|keychain|x-specwithcode-desktop-proof/i;

export function classifyJarvis2Action(action: Jarvis2ProposedAction): Jarvis2SafetyVerdict {
  const appLower = (action.targetApp ?? "").trim().toLowerCase();
  const combinedText = `${action.label ?? ""} ${action.text ?? ""}`.trim();

  if (FORBIDDEN_PERSI_STATE_PATTERN.test(combinedText)) {
    return {
      decision: "blocked",
      reason: "Actions targeting Persi live database or secret stores are blocked.",
    };
  }

  if (PROTECTED_APP_PATTERNS.some((pattern) => appLower.includes(pattern))) {
    return {
      decision: "confirm_physical_click",
      reason: `Protected system or credential app (${action.targetApp ?? appLower}) requires physical click approval.`,
      voiceApprovalAllowed: false,
    };
  }

  if (IRREVERSIBLE_KINDS.has(action.kind) || action.irreversibleHint === true) {
    return {
      decision: "confirm_physical_click",
      reason: `Irreversible action (${action.kind}) requires physical click approval, never voice-only.`,
      voiceApprovalAllowed: false,
    };
  }

  if (action.kind === "run_shell") {
    return {
      decision: "confirm_physical_click",
      reason: "Shell command execution requires physical click approval.",
      voiceApprovalAllowed: false,
    };
  }

  if (
    (action.kind === "click" || action.kind === "type_text" || action.kind === "hotkey") &&
    RISKY_LABEL_PATTERN.test(combinedText)
  ) {
    return {
      decision: "confirm_physical_click",
      reason: "Control label or text indicates a high-impact or irreversible step; physical click required.",
      voiceApprovalAllowed: false,
    };
  }

  return {
    decision: "harmless_immediate",
    reason: `Deterministic harmless Mac step (${action.kind}); executes without extra LLM risk check.`,
  };
}

export type Jarvis2InstantCommand =
  | { readonly kind: "stop"; readonly matched: string }
  | { readonly kind: "open_app"; readonly appName: string; readonly canonicalApp: string }
  | { readonly kind: "ignore_filler" }
  | { readonly kind: "needs_planner"; readonly transcript: string };

const FILLER_PATTERN = /^(uh+|um+|hmm+|er+|ah+|okay|ok|well|like)[.!?, ]*$/i;
const PURE_STOP_PATTERN =
  /^(stop|cancel|halt|abort|never\s*mind|stop\s+jarvis|jarvis\s+stop|stop\s+now|wait\s+stop)[.!?, ]*$/i;
const OPEN_APP_PATTERN =
  /^(?:please\s+)?(?:open|launch|start|switch\s+to|focus)\s+([a-z0-9][a-z0-9 .+-]{0,48}?)[.!?, ]*$/i;

const MAC_APP_ALIASES: Readonly<Record<string, string>> = {
  chrome: "Google Chrome",
  "google chrome": "Google Chrome",
  safari: "Safari",
  finder: "Finder",
  notes: "Notes",
  calculator: "Calculator",
  calc: "Calculator",
  textedit: "TextEdit",
  "text edit": "TextEdit",
  keynote: "Keynote",
  numbers: "Numbers",
  pages: "Pages",
  calendar: "Calendar",
  mail: "Mail",
  messages: "Messages",
  spotify: "Spotify",
  blender: "Blender",
  garageband: "GarageBand",
  "garage band": "GarageBand",
  terminal: "Terminal",
  slack: "Slack",
  xcode: "Xcode",
  preview: "Preview",
  maps: "Maps",
  music: "Music",
};

function resolveCanonicalMacApp(rawName: string): string {
  const cleaned = rawName.trim().replace(/\s+/g, " ");
  const alias = MAC_APP_ALIASES[cleaned.toLowerCase()];
  if (alias !== undefined) return alias;
  return cleaned
    .split(" ")
    .map((word) => (word.length > 0 ? word[0]!.toUpperCase() + word.slice(1) : word))
    .join(" ");
}

/**
 * 0 ms deterministic command router. Runs on partial or final transcripts before calling any
 * planner model. Avoids misfiring on requests like "stop the music" when idle, and avoids
 * intercepting multi-clause requests like "open Blender and add a cube" (which need visual planning).
 */
export function parseInstantMacCommand(
  rawTranscript: string,
  options: { readonly isPartial: boolean; readonly turnActive: boolean },
): Jarvis2InstantCommand {
  const transcript = rawTranscript.trim().replace(/\s+/g, " ");
  if (transcript.length === 0 || FILLER_PATTERN.test(transcript)) {
    return { kind: "ignore_filler" };
  }

  if (PURE_STOP_PATTERN.test(transcript)) {
    return { kind: "stop", matched: transcript };
  }

  // Only route single-intent commands on final transcripts; partials never cancel or trigger open.
  if (options.isPartial) {
    return { kind: "ignore_filler" };
  }

  // Multi-step requests ("Open Blender and add a cube") go to the visual planner.
  if (/\b(and|then|to|with|in|for|add|click|type|search|play|create|make|find)\b/i.test(transcript.replace(/^switch\s+to\s+/i, ""))) {
    return { kind: "needs_planner", transcript };
  }

  const openMatch = OPEN_APP_PATTERN.exec(transcript);
  if (openMatch !== null) {
    const rawApp = openMatch[1]?.trim() ?? "";
    if (rawApp.length > 0 && rawApp.split(" ").length <= 4) {
      return {
        kind: "open_app",
        appName: rawApp,
        canonicalApp: resolveCanonicalMacApp(rawApp),
      };
    }
  }

  // "stop the music" while idle is a user task, not an emergency halt.
  if (!options.turnActive && /^stop\s+/i.test(transcript)) {
    return { kind: "needs_planner", transcript };
  }

  return { kind: "needs_planner", transcript };
}

export type Jarvis2LayoutZoneKind =
  | "menu_bar"
  | "toolbar"
  | "sidebar"
  | "canvas"
  | "inspector"
  | "modal"
  | "status_bar";

export interface Jarvis2LayoutRegion {
  readonly zone: Jarvis2LayoutZoneKind;
  readonly label: string;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface Jarvis2LayoutOrientation {
  readonly bundleId: string;
  readonly appName: string;
  readonly windowTitle: string;
  readonly viewportWidth: number;
  readonly viewportHeight: number;
  readonly regions: readonly Jarvis2LayoutRegion[];
  readonly summary: string;
  readonly capturedAtMs: number;
}

interface LayoutCacheEntry {
  readonly orientation: Jarvis2LayoutOrientation;
  readonly expiresAtMs: number;
}

/**
 * Ephemeral session-only cache of unfamiliar macOS app visual layout orientations.
 * Never persisted to disk; speeds up multi-step turns inside unfamiliar programs (e.g. Blender).
 */
export class Jarvis2LayoutCache {
  private readonly entries = new Map<string, LayoutCacheEntry>();
  private readonly ttlMs: number;
  private readonly maxEntries: number;

  constructor(options?: { readonly ttlMs?: number; readonly maxEntries?: number }) {
    this.ttlMs = options?.ttlMs ?? 120_000;
    this.maxEntries = options?.maxEntries ?? 24;
  }

  private keyFor(bundleId: string, windowTitle: string, width: number, height: number): string {
    const wBucket = Math.round(width / 64) * 64;
    const hBucket = Math.round(height / 64) * 64;
    return `${bundleId.toLowerCase()}::${windowTitle.trim().toLowerCase()}::${wBucket}x${hBucket}`;
  }

  get(
    bundleId: string,
    windowTitle: string,
    width: number,
    height: number,
    nowMs: number,
  ): Jarvis2LayoutOrientation | null {
    const key = this.keyFor(bundleId, windowTitle, width, height);
    const entry = this.entries.get(key);
    if (entry === undefined) return null;
    if (nowMs >= entry.expiresAtMs) {
      this.entries.delete(key);
      return null;
    }
    return entry.orientation;
  }

  put(orientation: Jarvis2LayoutOrientation, nowMs: number): void {
    const key = this.keyFor(
      orientation.bundleId,
      orientation.windowTitle,
      orientation.viewportWidth,
      orientation.viewportHeight,
    );
    if (this.entries.size >= this.maxEntries && !this.entries.has(key)) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey !== undefined) {
        this.entries.delete(oldestKey);
      }
    }
    this.entries.set(key, {
      orientation,
      expiresAtMs: nowMs + this.ttlMs,
    });
  }

  clear(): void {
    this.entries.clear();
  }

  get size(): number {
    return this.entries.size;
  }
}

export const Jarvis2NativeRequestSchema = Schema.Union([
  Schema.Struct({ id: Schema.String, op: Schema.Literal("ping") }),
  Schema.Struct({ id: Schema.String, op: Schema.Literal("capabilities") }),
  Schema.Struct({ id: Schema.String, op: Schema.Literal("resolve_app"), appName: Schema.String }),
  Schema.Struct({ id: Schema.String, op: Schema.Literal("open_app"), appName: Schema.String }),
  Schema.Struct({
    id: Schema.String,
    op: Schema.Literal("capture_look"),
    includeAx: Schema.Boolean,
  }),
  Schema.Struct({
    id: Schema.String,
    op: Schema.Literal("speak"),
    text: Schema.String,
    voiceName: Schema.NullOr(Schema.String),
  }),
  Schema.Struct({ id: Schema.String, op: Schema.Literal("stop_speaking") }),
  Schema.Struct({ id: Schema.String, op: Schema.Literal("shutdown") }),
]);
export type Jarvis2NativeRequest = typeof Jarvis2NativeRequestSchema.Type;

export const Jarvis2TakeoverReasonSchema = Schema.Literals([
  "esc_double_tap",
  "mouse_move",
  "stop_button",
]);
export type Jarvis2TakeoverReason = typeof Jarvis2TakeoverReasonSchema.Type;

export const Jarvis2NativeEventSchema = Schema.Union([
  Schema.Struct({
    event: Schema.Literal("response"),
    id: Schema.String,
    ok: Schema.Boolean,
    detail: Schema.String,
  }),
  Schema.Struct({
    event: Schema.Literal("takeover"),
    reason: Jarvis2TakeoverReasonSchema,
    atMs: Schema.Number,
  }),
  Schema.Struct({
    event: Schema.Literal("transcript"),
    text: Schema.String,
    isFinal: Schema.Boolean,
    engine: Schema.String,
  }),
]);
export type Jarvis2NativeEvent = typeof Jarvis2NativeEventSchema.Type;
