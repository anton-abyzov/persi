/**
 * Jarvis 2 deterministic safety gate, 0 ms instant Mac command parser, ephemeral unfamiliar-app
 * layout cache, shared server-to-desktop plan response contract, and native Swift helper JSONL
 * wire contract.
 */
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import {
  isPersiNavigationDenied,
  persiDestinationById,
  resolvePersiPlacePhrase,
} from "./persiKnowledge.ts";

const Jarvis2ActionKindSchema = Schema.Literals([
  "open_app",
  "focus_app",
  "look",
  "click",
  "type_text",
  "hotkey",
  "scroll",
  "overlay_annotate",
  "send_message",
  "delete_file",
  "purchase_or_pay",
  "submit_auth",
  "change_system_setting",
  "run_shell",
  "navigate_persi",
  "move_pointer",
  "drag",
  "draw",
  "open_url",
  "open_path",
]);
export type Jarvis2ActionKind = typeof Jarvis2ActionKindSchema.Type;

const Jarvis2ProposedActionSchema = Schema.Struct({
  id: Schema.String,
  kind: Jarvis2ActionKindSchema,
  targetApp: Schema.optional(Schema.String),
  label: Schema.optional(Schema.String),
  text: Schema.optional(Schema.String),
  hotkey: Schema.optional(Schema.String),
  x: Schema.optional(Schema.Number),
  y: Schema.optional(Schema.Number),
  deltaX: Schema.optional(Schema.Number),
  deltaY: Schema.optional(Schema.Number),
  irreversibleHint: Schema.optional(Schema.Boolean),
  /** navigate_persi only: an id from `PERSI_DESTINATIONS`, never a path. */
  destination: Schema.optional(Schema.String),
  /** drag: where the button is released. */
  toX: Schema.optional(Schema.Number),
  toY: Schema.optional(Schema.Number),
  /** draw: one polyline, at most `JARVIS2_MAX_DRAW_POINTS` points. */
  points: Schema.optional(
    Schema.Array(Schema.Struct({ x: Schema.Number, y: Schema.Number })).check(
      Schema.isMaxLength(200), // JARVIS2_MAX_DRAW_POINTS, declared below
    ),
  ),
  /** open_url: an http, https or mailto address, opened in its default app. */
  url: Schema.optional(Schema.String),
  /** open_path: an absolute path inside the user's home, opened in its default app. */
  path: Schema.optional(Schema.String),
});
export type Jarvis2ProposedAction = typeof Jarvis2ProposedActionSchema.Type;

/** Every field a proposed action may carry, read from the schema so a new field is never missed. */
export const JARVIS2_PROPOSED_ACTION_FIELDS = Object.keys(
  Jarvis2ProposedActionSchema.fields,
) as readonly (keyof Jarvis2ProposedAction)[];

const Jarvis2SafetyVerdictSchema = Schema.Union([
  Schema.Struct({ decision: Schema.Literal("harmless_immediate"), reason: Schema.String }),
  Schema.Struct({
    decision: Schema.Literal("confirm_physical_click"),
    reason: Schema.String,
    voiceApprovalAllowed: Schema.Literal(false),
  }),
  Schema.Struct({ decision: Schema.Literal("blocked"), reason: Schema.String }),
]);
export type Jarvis2SafetyVerdict = typeof Jarvis2SafetyVerdictSchema.Type;

const Jarvis2CheckedActionSchema = Schema.Struct({
  action: Jarvis2ProposedActionSchema,
  safety: Jarvis2SafetyVerdictSchema,
});

const Jarvis2ServerPlanResponseSchema = Schema.Struct({
  ok: Schema.Boolean,
  error: Schema.optional(Schema.String),
  refusedReason: Schema.optional(Schema.String),
  replyText: Schema.optional(Schema.String),
  actions: Schema.optional(Schema.Array(Jarvis2CheckedActionSchema)),
  // Multi-step loop: `done: false` asks for another look-act-look step. A plan without `done`
  // (older servers and planners) is a single-step plan and ends the turn after its actions.
  done: Schema.optional(Schema.Boolean),
  progressNote: Schema.optional(Schema.String),
});
export type Jarvis2ServerPlanResponse = typeof Jarvis2ServerPlanResponseSchema.Type;

const decodeServerPlanResponseOption = Schema.decodeUnknownOption(Jarvis2ServerPlanResponseSchema);

export function decodeJarvis2ServerPlanResponse(raw: unknown): Jarvis2ServerPlanResponse | null {
  const decoded = decodeServerPlanResponseOption(raw);
  return Option.isSome(decoded) ? decoded.value : null;
}

export interface Jarvis2ActionSafetyContext {
  readonly frontmostApp?: string | undefined;
  readonly frontmostBundleId?: string | undefined;
  readonly elementUnderPointerChecked?: boolean | undefined;
  readonly elementUnderPointerRole?: string | undefined;
  readonly elementUnderPointerTitle?: string | undefined;
  readonly elementUnderPointerOwnerApp?: string | undefined;
  readonly elementUnderPointerOwnerBundleId?: string | undefined;
  readonly elementUnderPointerLabel?: string | undefined;
  /** drag and draw: the element under the point where the stroke ends. */
  readonly gestureEndChecked?: boolean | undefined;
  readonly gestureEndRole?: string | undefined;
  readonly gestureEndTitle?: string | undefined;
  readonly gestureEndOwnerApp?: string | undefined;
  readonly gestureEndOwnerBundleId?: string | undefined;
  /** open_path: the user's home folder; paths outside it are blocked, and so is any path without it. */
  readonly homeDirectory?: string | undefined;
}

const SELF_APP_PATTERNS = [
  "persi",
  "specwithcode",
  "specweave",
  "com.specweave.studio",
  "com.persi.",
  "electron",
] as const;

const TERMINAL_APP_PATTERNS = [
  "terminal",
  "iterm",
  "warp",
  "alacritty",
  "kitty",
  "wezterm",
  "ghostty",
  "hyper",
  "com.apple.terminal",
  "com.googlecode.iterm2",
  "dev.warp.warp",
  "org.alacritty",
  "net.kovidgoyal.kitty",
  "com.mitchellh.ghostty",
] as const;

const PROTECTED_APP_PATTERNS = [
  "system settings",
  "system preferences",
  "keychain",
  "1password",
  "bitwarden",
  "passwords",
  "securityagent",
  "com.apple.securityagent",
  "coreservicesuiagent",
  "com.apple.coreservices.uiagent",
  "usernotificationcenter",
  "com.apple.usernotificationcenter",
  "coreautha",
  "com.apple.localauthentication.uicore",
  "universalaccessauthwarn",
  "com.apple.universalaccessauthwarn",
  "com.apple.installer",
  "com.apple.systempreferences",
  "com.apple.keychainaccess",
  "com.apple.passwords",
] as const;

/**
 * Named native macOS apps where Accessibility navigation roles (AXTab, AXRow, AXCell, etc.)
 * represent local app chrome rather than untrusted web page controls. Any app outside this
 * allowlist (including all browsers and Electron web wrappers) must match the strict click
 * label allowlist or require physical click approval.
 */
const SAFE_NATIVE_NAV_BUNDLE_IDS = new Set<string>([
  "com.apple.finder",
  "com.apple.notes",
  "com.apple.textedit",
  "com.apple.preview",
  "com.apple.calculator",
  "com.apple.ical",
  "com.apple.reminders",
  "com.apple.addressbook",
  "com.apple.music",
  "com.apple.photos",
  "com.apple.iwork.keynote",
  "com.apple.iwork.pages",
  "com.apple.iwork.numbers",
  "com.apple.freeform",
  "com.apple.activitymonitor",
  "com.apple.console",
  "com.apple.ibooksx",
  "com.apple.maps",
  "com.apple.weather",
  "com.apple.stocks",
  "com.apple.clock",
  "com.apple.podcasts",
  "com.apple.voicememos",
  "com.apple.dt.xcode",
  "org.blenderfoundation.blender",
  "com.apple.garageband10",
]);

const COMMS_APP_PATTERNS = [
  "messages",
  "mail",
  "slack",
  "discord",
  "telegram",
  "whatsapp",
  "signal",
  "facetime",
  "com.apple.mobilesms",
  "com.apple.mail",
  "com.tinyspeck.slackmacgap",
  "com.hnc.discord",
  "ru.keepcoder.telegram",
  "net.whatsapp.whatsapp",
] as const;

const IRREVERSIBLE_KINDS = new Set<Jarvis2ActionKind>([
  "send_message",
  "delete_file",
  "purchase_or_pay",
  "submit_auth",
  "change_system_setting",
  "run_shell",
]);

const RISKY_LABEL_PATTERN =
  /\b(send|post|publish|reply|forward|delete|erase|remove|trash|empty\s+trash|move\s+to\s+trash|pay|purchase|checkout|buy|order|place\s+order|submit|confirm|transfer|wire|sign\s*in|log\s*in|sign\s*out|log\s*out|authorize|grant|allow|approve|install|uninstall|reset|format|quit|shut\s*down|restart|sudo|rm\s+-rf|merge|deploy|discard|unsubscribe|don['’]t\s+save|dont\s+save)\b/i;

const RISKY_SHELL_PATTERN = /\|\s*(?:sh|bash|zsh)\b|;\s*rm\b|&&\s*rm\b|`[^`]+`|\$\([^)]+\)/i;

const FORBIDDEN_PERSI_STATE_PATTERN =
  /statev2\.sqlite|serversecretstore|keychain|x-specwithcode-desktop-proof/i;

const DISALLOWED_APP_PATH_PATTERN = /[/\\\0~]|\.\./;

const SAFE_NAVIGATION_HOTKEYS = new Set<string>([
  "cmd+c",
  "cmd+f",
  "cmd+l",
  "cmd+t",
  "cmd+r",
  "cmd+[",
  "cmd+]",
  "cmd+0",
  "cmd+=",
  "cmd+-",
  "escape",
  "esc",
  "tab",
  "up",
  "down",
  "left",
  "right",
  "pageup",
  "pagedown",
]);

/**
 * Chords that are navigation only in a web browser. Elsewhere they act: in Xcode cmd+r builds and
 * runs code, cmd+[ and cmd+] shift lines in code editors, and in Finder cmd+l makes an alias (a new
 * file). Outside a known browser they need a physical click.
 *
 * The rest of SAFE_NAVIGATION_HOTKEYS stays app-independent: cmd+c only copies, cmd+f opens find,
 * cmd+t opens a tab or the Fonts panel, cmd+0, cmd+= and cmd+- change zoom or a panel, escape
 * cancels, and tab, arrows and page keys move focus or the caret.
 */
const BROWSER_ONLY_HOTKEYS = new Set<string>(["cmd+r", "cmd+[", "cmd+]", "cmd+l"]);

/** Exact lowercase bundle ids of known web browsers (frontmostBundleId decides when present). */
const WEB_BROWSER_BUNDLE_IDS = new Set<string>([
  "com.apple.safari",
  "com.apple.safaritechnologypreview",
  "com.google.chrome",
  "com.google.chrome.beta",
  "com.google.chrome.dev",
  "com.google.chrome.canary",
  "org.chromium.chromium",
  "org.mozilla.firefox",
  "org.mozilla.firefoxdeveloperedition",
  "org.mozilla.nightly",
  "company.thebrowser.browser",
  "com.microsoft.edgemac",
  "com.microsoft.edgemac.beta",
  "com.microsoft.edgemac.dev",
  "com.microsoft.edgemac.canary",
  "com.brave.browser",
  "com.brave.browser.beta",
  "com.brave.browser.nightly",
  "com.operasoftware.opera",
  "com.operasoftware.operagx",
  "com.vivaldi.vivaldi",
  "com.kagi.kagimacos",
  "com.duckduckgo.macos.browser",
]);

/** Exact lowercase app names of known web browsers, used only when no bundle id is known. */
const WEB_BROWSER_APP_NAMES = new Set<string>([
  "safari",
  "safari technology preview",
  "google chrome",
  "google chrome beta",
  "google chrome dev",
  "google chrome canary",
  "chrome",
  "chromium",
  "firefox",
  "firefox developer edition",
  "firefox nightly",
  "arc",
  "microsoft edge",
  "microsoft edge beta",
  "microsoft edge dev",
  "microsoft edge canary",
  "edge",
  "brave browser",
  "brave browser beta",
  "brave browser nightly",
  "brave",
  "opera",
  "opera gx",
  "vivaldi",
  "orion",
  "duckduckgo",
]);

/**
 * True only when the app that receives the chord is a known web browser: the frontmost bundle id
 * decides when known, otherwise the frontmost app name. A declared target app that is not a
 * browser also fails, and an unknown frontmost app is never a browser.
 */
function isFrontmostWebBrowser(
  frontBundleLower: string,
  frontAppLower: string,
  targetAppLower: string,
): boolean {
  if (targetAppLower.length > 0 && !WEB_BROWSER_APP_NAMES.has(targetAppLower)) return false;
  if (frontBundleLower.length > 0) return WEB_BROWSER_BUNDLE_IDS.has(frontBundleLower);
  return frontAppLower.length > 0 && WEB_BROWSER_APP_NAMES.has(frontAppLower);
}

/**
 * Typed control characters can submit, execute or reorder text: C0 (Return, Tab, Escape, NUL),
 * DEL, C1 (including NEL U+0085) and the Unicode line and paragraph separators.
 */
const TYPE_TEXT_CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;

const BARE_AX_ROLE_PATTERN = /^AX[A-Z][A-Za-z0-9]*$/;

const SAFE_FOCUS_ONLY_ROLES = new Set<string>([
  "AXTextField",
  "AXTextArea",
  "AXSearchField",
  "AXScrollBar",
  "AXDisclosureTriangle",
]);

const SAFE_NAVIGATION_ROLES = new Set<string>([
  "AXTab",
  "AXOutlineRow",
  "AXRow",
  "AXCell",
  "AXMenuBarItem",
]);

const SAFE_BUTTON_LABELS = new Set<string>([
  "add cube",
  "new tab",
  "new note",
  "new window",
  "new folder",
  "show sidebar",
  "hide sidebar",
  "show details",
  "hide details",
  "show toolbar",
  "hide toolbar",
  "show inspector",
  "hide inspector",
  "show preview",
  "hide preview",
  "close",
  "cancel",
  "back",
  "next",
  "previous",
  "prev",
  "refresh",
  "reload",
  "search",
  "filter",
  "sort",
  "view",
  "zoom",
  "zoom in",
  "zoom out",
  "expand",
  "collapse",
  "play",
  "pause",
  "mute",
  "unmute",
  "undo",
  "redo",
  "copy",
  "details",
  "info",
  "help",
  "home",
  "inbox",
  "drafts",
  "today",
  "calendar",
  "notes",
  "finder",
  "menu",
  "tab",
  "clear",
  "ac",
  "c",
]);

const SAFE_CALCULATOR_KEY_PATTERN = /^(?:\d+|[+\-*/=.])$/;

function isSafeAllowlistedClickLabel(label: string): boolean {
  const normalized = label.trim().replace(/\s+/g, " ").toLowerCase();
  return SAFE_BUTTON_LABELS.has(normalized) || SAFE_CALCULATOR_KEY_PATTERN.test(normalized);
}

function normalizeHotkeyChord(raw: string): string {
  const parts = raw
    .toLowerCase()
    .split("+")
    .map((p) => p.trim())
    .filter(Boolean);
  const mods: string[] = [];
  let key = "";
  for (const part of parts) {
    if (part === "command" || part === "meta" || part === "cmd") {
      if (!mods.includes("cmd")) mods.push("cmd");
    } else if (part === "control" || part === "ctrl") {
      if (!mods.includes("ctrl")) mods.push("ctrl");
    } else if (part === "option" || part === "opt" || part === "alt") {
      if (!mods.includes("alt")) mods.push("alt");
    } else if (part === "shift") {
      if (!mods.includes("shift")) mods.push("shift");
    } else {
      key = part;
    }
  }
  mods.sort();
  return key ? [...mods, key].join("+") : mods.join("+");
}

function matchesAnyApp(candidates: readonly string[], patterns: readonly string[]): boolean {
  return candidates.some(
    (value) => value.length > 0 && patterns.some((pattern) => value.includes(pattern)),
  );
}

/** Bounds shared by the planner parser, the helper request schema and the Swift helper. */
export const JARVIS2_MAX_DRAW_POINTS = 200;
export const JARVIS2_MAX_GESTURE_COORD = 16_384;
/** Largest scroll per axis, in helper pixels; well above the 6000 px "scroll to top" step. */
export const JARVIS2_MAX_SCROLL_DELTA = 10_000;
export const JARVIS2_MAX_OPEN_URL_LENGTH = 2_048;
export const JARVIS2_MAX_OPEN_PATH_LENGTH = 1_024;

interface Jarvis2GesturePoint {
  readonly x: number;
  readonly y: number;
}

function isScrollDelta(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isFinite(value) &&
    Math.abs(value) <= JARVIS2_MAX_SCROLL_DELTA
  );
}

function isGestureCoord(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isFinite(value) &&
    Math.abs(value) <= JARVIS2_MAX_GESTURE_COORD
  );
}

/**
 * Where a gesture starts and ends, or null when it is not a gesture or its geometry is missing
 * or out of bounds. move_pointer has no separate end.
 */
export function jarvis2GestureEndpoints(action: Jarvis2ProposedAction): {
  readonly start: Jarvis2GesturePoint;
  readonly end: Jarvis2GesturePoint | null;
} | null {
  if (action.kind === "move_pointer") {
    if (!isGestureCoord(action.x) || !isGestureCoord(action.y)) return null;
    return { start: { x: action.x, y: action.y }, end: null };
  }
  if (action.kind === "drag") {
    if (
      !isGestureCoord(action.x) ||
      !isGestureCoord(action.y) ||
      !isGestureCoord(action.toX) ||
      !isGestureCoord(action.toY)
    ) {
      return null;
    }
    return { start: { x: action.x, y: action.y }, end: { x: action.toX, y: action.toY } };
  }
  if (action.kind === "draw") {
    const points = action.points;
    if (
      points === undefined ||
      points.length < 2 ||
      points.length > JARVIS2_MAX_DRAW_POINTS ||
      !points.every((p) => isGestureCoord(p.x) && isGestureCoord(p.y))
    ) {
      return null;
    }
    const first = points[0]!;
    const last = points[points.length - 1]!;
    return { start: { x: first.x, y: first.y }, end: { x: last.x, y: last.y } };
  }
  return null;
}

const DOCK_PATTERNS = ["dock", "com.apple.dock"] as const;
const TRASH_TITLE_PATTERN = /\b(?:trash|bin|wastebasket)\b/i;

/**
 * move_pointer, drag and draw. Persi, protected apps and terminals at either end were already
 * handled by the caller; this needs both ends verified by the helper, keeps every stroke inside
 * one app, and asks for a physical click for the Dock, the Trash, messaging apps and risky labels.
 */
function classifyJarvis2Gesture(
  action: Jarvis2ProposedAction,
  context: Jarvis2ActionSafetyContext | undefined,
  effectiveApps: readonly string[],
): Jarvis2SafetyVerdict {
  const endpoints = jarvis2GestureEndpoints(action);
  if (endpoints === null) {
    return {
      decision: "blocked",
      reason: `Gesture (${action.kind}) coordinates are missing or out of range.`,
    };
  }
  const startApp = (
    context?.elementUnderPointerOwnerBundleId ||
    context?.elementUnderPointerOwnerApp ||
    ""
  )
    .trim()
    .toLowerCase();
  const endApp = (context?.gestureEndOwnerBundleId || context?.gestureEndOwnerApp || "")
    .trim()
    .toLowerCase();
  const hasEnd = endpoints.end !== null;
  if (
    context?.elementUnderPointerChecked !== true ||
    startApp.length === 0 ||
    (hasEnd && (context?.gestureEndChecked !== true || endApp.length === 0))
  ) {
    return {
      decision: "confirm_physical_click",
      reason: `The app under the ${action.kind} ${hasEnd ? "start and end points" : "target point"} could not be verified; physical click required.`,
      voiceApprovalAllowed: false,
    };
  }
  const ownerApps = [
    (context?.elementUnderPointerOwnerApp ?? "").trim().toLowerCase(),
    (context?.elementUnderPointerOwnerBundleId ?? "").trim().toLowerCase(),
    (context?.gestureEndOwnerApp ?? "").trim().toLowerCase(),
    (context?.gestureEndOwnerBundleId ?? "").trim().toLowerCase(),
  ];
  const titles = [
    context?.elementUnderPointerTitle ?? "",
    context?.elementUnderPointerLabel ?? "",
    context?.gestureEndTitle ?? "",
    action.label ?? "",
  ];
  if (ownerApps.some((app) => DOCK_PATTERNS.some((pattern) => app === pattern))) {
    return {
      decision: "confirm_physical_click",
      reason: `A ${action.kind} that starts or ends on the Dock requires physical click approval.`,
      voiceApprovalAllowed: false,
    };
  }
  if (action.kind !== "move_pointer" && titles.some((t) => TRASH_TITLE_PATTERN.test(t))) {
    return {
      decision: "confirm_physical_click",
      reason: `A ${action.kind} onto the Trash requires physical click approval.`,
      voiceApprovalAllowed: false,
    };
  }
  if (action.kind === "move_pointer") {
    return {
      decision: "harmless_immediate",
      reason: "Deterministic harmless Mac step (move_pointer) over a verified app.",
    };
  }
  if (matchesAnyApp(effectiveApps, COMMS_APP_PATTERNS)) {
    return {
      decision: "confirm_physical_click",
      reason: `A ${action.kind} inside a messaging or mail app requires physical click approval.`,
      voiceApprovalAllowed: false,
    };
  }
  if (startApp !== endApp) {
    return {
      decision: "confirm_physical_click",
      reason: `A ${action.kind} from one app into another can move or share content; physical click required.`,
      voiceApprovalAllowed: false,
    };
  }
  if (titles.some((t) => RISKY_LABEL_PATTERN.test(t))) {
    return {
      decision: "confirm_physical_click",
      reason: `The ${action.kind} target indicates a high-impact step; physical click required.`,
      voiceApprovalAllowed: false,
    };
  }
  return {
    decision: "harmless_immediate",
    reason: `Deterministic harmless Mac step (${action.kind}) inside one verified app.`,
  };
}

const UNSAFE_OPEN_TARGET_CHAR_PATTERN = /[\u0000-\u0020\u007f-\u00a0\u2028\u2029\\]|\p{Cf}/u;
const PERSI_LINK_SCHEME_PATTERN = /^(?:persi|studio|specwithcode|specweave)/i;
const BLOCKED_URL_HOSTS = new Set<string>([
  "localhost",
  "0.0.0.0",
  "[::]",
  "[::1]",
  "metadata",
  "metadata.google.internal",
  "instance-data",
]);

/** Public wildcard DNS names that resolve to the address written in the name, often 127.0.0.1. */
const REBINDING_DNS_SUFFIXES = [
  "nip.io",
  "sslip.io",
  "xip.io",
  "traefik.me",
  "lvh.me",
  "localtest.me",
  "vcap.me",
  "lacolhost.com",
] as const;

function isLoopbackOrPrivateIpv4(octets: readonly number[]): boolean {
  const [a = -1, b = -1] = octets;
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168)
  );
}

/**
 * True when a host name (not itself an IPv4 literal) carries a loopback, private, link-local or
 * carrier-grade NAT IPv4 address in dotted or dashed form, such as `127-0-0-1.example` or
 * `app.10.0.0.1.example`: wildcard DNS services resolve such names to that address.
 */
function hostEmbedsPrivateIpv4(host: string): boolean {
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) return false;
  const tokens = host.split(/[.-]/);
  for (let i = 0; i + 4 <= tokens.length; i += 1) {
    const quad = tokens.slice(i, i + 4);
    if (!quad.every((t) => /^\d{1,3}$/.test(t) && Number(t) <= 255)) continue;
    if (isLoopbackOrPrivateIpv4(quad.map(Number))) return true;
  }
  return false;
}

function isBlockedUrlHost(host: string): boolean {
  if (BLOCKED_URL_HOSTS.has(host) || host.endsWith(".localhost")) return true;
  if (host.startsWith("localhost.")) return true;
  if (REBINDING_DNS_SUFFIXES.some((suffix) => host === suffix || host.endsWith(`.${suffix}`))) {
    return true;
  }
  if (hostEmbedsPrivateIpv4(host)) return true;
  if (/^(?:127|0)\.\d+\.\d+\.\d+$/.test(host) || /^169\.254\.\d+\.\d+$/.test(host)) {
    return true;
  }
  // IPv4-mapped or -compatible IPv6 literals can reach the loopback address.
  if (host.startsWith("[") && /^\[(?:::ffff:|::)[0-9a-f.:]*\]$/.test(host)) return true;
  return host.startsWith("[fe8") || host.startsWith("[fe9") || host.startsWith("[fea") || host.startsWith("[feb");
}

function isPrivateOrLocalUrlHost(host: string): boolean {
  if (host.startsWith("[")) return true;
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) return true;
  if (!host.includes(".")) return true;
  return host.endsWith(".local") || host.endsWith(".internal") || host.endsWith(".home.arpa");
}

/**
 * open_url: public http and https pages open at once; mailto, and a query or fragment outside the
 * search-page allowlist, need a physical click; Persi deep
 * links, file, javascript, data and every other scheme, credentials in the address, loopback,
 * link-local and cloud metadata hosts are blocked. LAN and IP-literal hosts need a physical click.
 * Names under wildcard rebinding DNS services (nip.io, sslip.io, lvh.me and the like),
 * `localhost.*`, and names that embed a loopback or private IPv4 address are blocked too. This is a
 * name check only: any other public name can still resolve to a private address, so the native
 * helper also resolves DNS and refuses private answers before it opens the address.
 */
export function classifyJarvis2OpenUrl(raw: string | undefined): Jarvis2SafetyVerdict {
  const value = raw ?? "";
  if (
    value.length === 0 ||
    value.length > JARVIS2_MAX_OPEN_URL_LENGTH ||
    UNSAFE_OPEN_TARGET_CHAR_PATTERN.test(value)
  ) {
    return { decision: "blocked", reason: "The address is empty, too long or has unsafe characters." };
  }
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(value)?.[1]?.toLowerCase();
  if (scheme === undefined) {
    return { decision: "blocked", reason: "The address has no scheme." };
  }
  if (PERSI_LINK_SCHEME_PATTERN.test(scheme)) {
    return { decision: "blocked", reason: "Persi links are blocked; Jarvis never acts inside Persi." };
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return { decision: "blocked", reason: "The address could not be read." };
  }
  if (parsed.protocol !== `${scheme}:`) {
    return { decision: "blocked", reason: "The address scheme is ambiguous." };
  }
  if (scheme === "mailto") {
    return {
      decision: "confirm_physical_click",
      reason: "Opening a mail draft requires physical click approval.",
      voiceApprovalAllowed: false,
    };
  }
  if (scheme !== "http" && scheme !== "https") {
    return {
      decision: "blocked",
      reason: `Only web addresses open from Jarvis; ${scheme}: links are blocked.`,
    };
  }
  if (parsed.username.length > 0 || parsed.password.length > 0) {
    return { decision: "blocked", reason: "Addresses with a user name or password are blocked." };
  }
  const host = parsed.hostname.toLowerCase().replace(/\.$/, "");
  if (host.length === 0 || isBlockedUrlHost(host)) {
    return {
      decision: "blocked",
      reason: "Local, loopback and metadata addresses are blocked; they can reach Persi's own server.",
    };
  }
  if (isPrivateOrLocalUrlHost(host)) {
    return {
      decision: "confirm_physical_click",
      reason: `A local network address (${host}) requires physical click approval.`,
      voiceApprovalAllowed: false,
    };
  }
  if ((parsed.search.length > 1 || parsed.hash.length > 1) && !isQueryAllowlistedSearchPage(host, parsed.pathname)) {
    // A query or fragment can carry what is on screen to any site under prompt injection.
    return {
      decision: "confirm_physical_click",
      reason: `An address with a query or fragment on ${host} requires physical click approval.`,
      voiceApprovalAllowed: false,
    };
  }
  return {
    decision: "harmless_immediate",
    reason: `Opens a public web page (${host}) in the default browser.`,
  };
}

/**
 * Search pages whose queries open at once: the query goes to the search engine only. Exact paths,
 * so redirectors on the same host (google.com/url?q=...) still need a click.
 */
const QUERY_ALLOWLISTED_SEARCH_PAGES = new Map<string, readonly string[]>([
  ["google.com", ["/search"]],
  ["www.google.com", ["/search"]],
  ["duckduckgo.com", ["/"]],
  ["bing.com", ["/search"]],
  ["www.bing.com", ["/search"]],
  ["youtube.com", ["/results"]],
  ["www.youtube.com", ["/results"]],
]);

function isQueryAllowlistedSearchPage(host: string, pathname: string): boolean {
  return QUERY_ALLOWLISTED_SEARCH_PAGES.get(host)?.includes(pathname) === true;
}

/** True for a LAN or IP-literal web address: the only open_url a physical click unlocks locally. */
export function isJarvis2LocalNetworkOpenUrl(raw: string | undefined): boolean {
  try {
    const parsed = new URL(raw ?? "");
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    const host = parsed.hostname.toLowerCase().replace(/\.$/, "");
    return host.length > 0 && isPrivateOrLocalUrlHost(host);
  } catch {
    return false;
  }
}

/** Never opened from open_path: apps, installers, scripts, links and other things that run. */
const BLOCKED_OPEN_PATH_EXTENSIONS = new Set<string>([
  "app",
  "appex",
  "action",
  "applescript",
  "bash",
  "bat",
  "bundle",
  "cmd",
  "command",
  "configprofile",
  "csh",
  "dmg",
  "exe",
  "fileloc",
  "fish",
  "framework",
  "inetloc",
  "jar",
  "kext",
  "ksh",
  "mobileconfig",
  "mpkg",
  "msi",
  "osax",
  "pkg",
  "pl",
  "plugin",
  "prefpane",
  "py",
  "pyw",
  "qlgenerator",
  "rb",
  "saver",
  "scpt",
  "scptd",
  "service",
  "sh",
  "shortcut",
  "systemextension",
  "tcsh",
  "terminal",
  "tool",
  "url",
  "vbs",
  "webloc",
  "workflow",
  "xpc",
  "zsh",
]);

const CREDENTIAL_SEGMENT_PATTERN =
  /^(?:keychains?|credentials?|secrets?|tokens?|passwords?|private[-_ ]?keys?)$|keychain|^id_(?:rsa|dsa|ecdsa|ed25519)|\.(?:pem|p12|pfx|kdbx|gpg|pgp|ovpn)$/i;

function isNormalizedAbsolutePath(path: string): boolean {
  if (!path.startsWith("/") || path === "/") return false;
  return path
    .slice(1)
    .split("/")
    .every((segment) => segment.length > 0 && segment !== "." && segment !== "..");
}

/**
 * open_path, a lexical check the Swift helper repeats after resolving links: an absolute,
 * normalized path inside the user's home (or home itself), never a hidden folder or file
 * (`.ssh`, `.specwithcode`, `.specweave-studio`, `.aws`, `.env`), never `~/Library` (Keychains,
 * Application Support/Persi, other apps' data), never a credential-named file and never anything
 * that runs. The file opens in its default app.
 */
export function classifyJarvis2OpenPath(
  raw: string | undefined,
  homeDirectory: string | undefined,
): Jarvis2SafetyVerdict {
  const path = raw ?? "";
  if (
    path.length === 0 ||
    path.length > JARVIS2_MAX_OPEN_PATH_LENGTH ||
    UNSAFE_OPEN_TARGET_CHAR_PATTERN.test(path.replaceAll(" ", "_"))
  ) {
    return { decision: "blocked", reason: "The path is empty, too long or has unsafe characters." };
  }
  if (!isNormalizedAbsolutePath(path)) {
    return {
      decision: "blocked",
      reason: "Only absolute, normalized paths open (no ~, ., .. or empty parts).",
    };
  }
  const home = (homeDirectory ?? "").replace(/\/+$/, "");
  if (home.length === 0 || !isNormalizedAbsolutePath(home)) {
    return { decision: "blocked", reason: "The home folder is unknown, so no path can open." };
  }
  if (path !== home && !path.startsWith(`${home}/`)) {
    return { decision: "blocked", reason: "Only paths inside your home folder open." };
  }
  const inside = path === home ? [] : path.slice(home.length + 1).split("/");
  if (inside.some((segment) => segment.startsWith("."))) {
    return {
      decision: "blocked",
      reason: "Hidden folders and files (Persi state, keys, credentials) never open.",
    };
  }
  if (inside[0]?.toLowerCase() === "library") {
    return {
      decision: "blocked",
      reason: "The Library folder (Keychains, Persi and other app data) never opens.",
    };
  }
  if (inside.some((segment) => CREDENTIAL_SEGMENT_PATTERN.test(segment))) {
    return { decision: "blocked", reason: "Keychains, keys and credential files never open." };
  }
  for (const segment of inside) {
    const dot = segment.lastIndexOf(".");
    const ext = dot > 0 ? segment.slice(dot + 1).toLowerCase() : "";
    if (BLOCKED_OPEN_PATH_EXTENSIONS.has(ext)) {
      return {
        decision: "blocked",
        reason: `Apps, installers and scripts (.${ext}) never open from a path; open apps by name.`,
      };
    }
  }
  return {
    decision: "harmless_immediate",
    reason: "Opens a file or folder inside your home folder in its default app.",
  };
}

/**
 * Exact macOS bundle-id allowlist check for native navigation controls.
 * Never consults planner-supplied `targetApp`: if the clicked element's owner bundle id
 * is known, it alone decides; otherwise the frontmost app's bundle id decides; if neither
 * is known, fails closed (returns false -> requires physical click).
 */
function isSafeNativeNavClickTarget(context?: Jarvis2ActionSafetyContext): boolean {
  const ownerBundleLower = (context?.elementUnderPointerOwnerBundleId ?? "").trim().toLowerCase();
  if (ownerBundleLower.length > 0) {
    return SAFE_NATIVE_NAV_BUNDLE_IDS.has(ownerBundleLower);
  }
  const ownerAppLower = (context?.elementUnderPointerOwnerApp ?? "").trim().toLowerCase();
  if (ownerAppLower.length > 0) {
    return false;
  }
  const frontBundleLower = (context?.frontmostBundleId ?? "").trim().toLowerCase();
  return frontBundleLower.length > 0 && SAFE_NATIVE_NAV_BUNDLE_IDS.has(frontBundleLower);
}

/**
 * Strict allowlist safety gate.
 *
 * Uses both the action's declared `targetApp` AND the real OS `frontmostApp` / `frontmostBundleId`
 * and `elementUnderPointerLabel` when available. Refuses Persi self-control, blocks path escapes,
 * and requires a physical click for terminals, protected apps, non-navigation hotkeys, newlines,
 * unlabelled clicks, risky labels, and any unknown step.
 */
export function classifyJarvis2Action(
  action: Jarvis2ProposedAction,
  context?: Jarvis2ActionSafetyContext,
): Jarvis2SafetyVerdict {
  const targetAppLower = (action.targetApp ?? "").trim().toLowerCase();
  const frontAppLower = (context?.frontmostApp ?? "").trim().toLowerCase();
  const frontBundleLower = (context?.frontmostBundleId ?? "").trim().toLowerCase();
  const ownerAppLower = (context?.elementUnderPointerOwnerApp ?? "").trim().toLowerCase();
  const ownerBundleLower = (context?.elementUnderPointerOwnerBundleId ?? "").trim().toLowerCase();
  const endOwnerAppLower = (context?.gestureEndOwnerApp ?? "").trim().toLowerCase();
  const endOwnerBundleLower = (context?.gestureEndOwnerBundleId ?? "").trim().toLowerCase();
  // open_url and open_path hand a target to its default app, like open_app: they never act in
  // the frontmost window. A gesture also counts the app under its end point.
  const effectiveApps =
    action.kind === "open_app" ||
    action.kind === "focus_app" ||
    action.kind === "open_url" ||
    action.kind === "open_path"
      ? [targetAppLower]
      : [
          targetAppLower,
          frontAppLower,
          frontBundleLower,
          ownerAppLower,
          ownerBundleLower,
          endOwnerAppLower,
          endOwnerBundleLower,
        ];

  const combinedText = [
    action.label ?? "",
    action.text ?? "",
    action.hotkey ?? "",
    context?.elementUnderPointerTitle ?? "",
    context?.elementUnderPointerLabel ?? "",
    context?.gestureEndTitle ?? "",
    action.path ?? "",
  ]
    .join(" ")
    .trim();

  if (FORBIDDEN_PERSI_STATE_PATTERN.test(combinedText)) {
    return {
      decision: "blocked",
      reason: "Actions targeting Persi live database or secret stores are blocked.",
    };
  }

  // navigate_persi is the one way to move within Persi: an exact allowlisted destination id,
  // nothing else in the payload. It is decided here and never falls through, so every other
  // action kind aimed at Persi still meets the self-control block below.
  if (action.kind === "navigate_persi") {
    return classifyJarvis2PersiNavigation(action);
  }

  if (matchesAnyApp(effectiveApps, SELF_APP_PATTERNS)) {
    return {
      decision: "blocked",
      reason: "Actions targeting Persi's own windows or approval controls are blocked.",
    };
  }

  if (
    (action.kind === "open_app" || action.kind === "focus_app") &&
    action.targetApp !== undefined &&
    DISALLOWED_APP_PATH_PATTERN.test(action.targetApp)
  ) {
    return {
      decision: "blocked",
      reason: "App name contains disallowed path characters.",
    };
  }

  if (matchesAnyApp(effectiveApps, PROTECTED_APP_PATTERNS)) {
    return {
      decision: "confirm_physical_click",
      reason: `Protected system or credential app (${context?.elementUnderPointerOwnerApp || context?.frontmostApp || action.targetApp || "protected"}) requires physical click approval.`,
      voiceApprovalAllowed: false,
    };
  }

  if (matchesAnyApp(effectiveApps, TERMINAL_APP_PATTERNS)) {
    return {
      decision: "confirm_physical_click",
      reason: "Terminal and shell apps require physical click approval.",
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

  switch (action.kind) {
    case "open_app":
    case "focus_app": {
      if (!action.targetApp || action.targetApp.trim().length === 0) {
        return {
          decision: "confirm_physical_click",
          reason: "Missing target app name; physical click required.",
          voiceApprovalAllowed: false,
        };
      }
      return {
        decision: "harmless_immediate",
        reason: `Deterministic harmless Mac step (${action.kind}); executes without extra LLM risk check.`,
      };
    }

    case "scroll": {
      if (!isScrollDelta(action.deltaX ?? 0) || !isScrollDelta(action.deltaY ?? 0)) {
        return { decision: "blocked", reason: "Scroll amount is missing or out of range." };
      }
      // A scroll lands on whatever is under the pointer: when that was looked up but its owner
      // could not be read (no element, or the helper failed), fail closed like a gesture does.
      if (
        context?.elementUnderPointerChecked === true &&
        ownerAppLower.length === 0 &&
        ownerBundleLower.length === 0
      ) {
        return {
          decision: "confirm_physical_click",
          reason:
            "The app under the pointer could not be verified for this scroll; physical click required.",
          voiceApprovalAllowed: false,
        };
      }
      return {
        decision: "harmless_immediate",
        reason: "Deterministic harmless Mac step (scroll); executes without extra LLM risk check.",
      };
    }

    case "hotkey": {
      const normalized = normalizeHotkeyChord(action.hotkey ?? "");
      if (!normalized || !SAFE_NAVIGATION_HOTKEYS.has(normalized)) {
        return {
          decision: "confirm_physical_click",
          reason: `Hotkey (${action.hotkey || "unknown"}) is outside the safe navigation allowlist; physical click required.`,
          voiceApprovalAllowed: false,
        };
      }
      if (
        BROWSER_ONLY_HOTKEYS.has(normalized) &&
        !isFrontmostWebBrowser(frontBundleLower, frontAppLower, targetAppLower)
      ) {
        return {
          decision: "confirm_physical_click",
          reason: `Hotkey (${normalized}) is browser navigation only in a web browser; in other apps it can build, run or edit, so physical click required.`,
          voiceApprovalAllowed: false,
        };
      }
      return {
        decision: "harmless_immediate",
        reason: `Allowlisted navigation hotkey (${normalized}).`,
      };
    }

    case "type_text": {
      const text = action.text ?? "";
      if (TYPE_TEXT_CONTROL_CHAR_PATTERN.test(text)) {
        return {
          decision: "confirm_physical_click",
          reason:
            "Text containing control characters (Return, newline, Tab, Escape or line separators) can submit or execute commands; physical click required.",
          voiceApprovalAllowed: false,
        };
      }
      if (matchesAnyApp(effectiveApps, COMMS_APP_PATTERNS)) {
        return {
          decision: "confirm_physical_click",
          reason: "Typing inside a messaging or mail app requires physical click approval.",
          voiceApprovalAllowed: false,
        };
      }
      if (RISKY_LABEL_PATTERN.test(text) || RISKY_SHELL_PATTERN.test(text)) {
        return {
          decision: "confirm_physical_click",
          reason: "Text matches a high-impact or shell pattern; physical click required.",
          voiceApprovalAllowed: false,
        };
      }
      return {
        decision: "harmless_immediate",
        reason: "Deterministic harmless Mac step (type_text); no newline or risky pattern.",
      };
    }

    case "click": {
      if (
        (action.x !== undefined || action.y !== undefined) &&
        (!isGestureCoord(action.x) || !isGestureCoord(action.y))
      ) {
        return { decision: "blocked", reason: "Click coordinates are out of range." };
      }
      const declaredLabel = (action.label ?? "").trim();
      const role = (context?.elementUnderPointerRole ?? "").trim();
      const rawPointerTitle = (context?.elementUnderPointerTitle ?? "").trim();
      const rawPointerLabel = (context?.elementUnderPointerLabel ?? "").trim();
      const cleanPointerTitle =
        rawPointerTitle.length > 0 && !BARE_AX_ROLE_PATTERN.test(rawPointerTitle)
          ? rawPointerTitle
          : rawPointerLabel.length > 0 && !BARE_AX_ROLE_PATTERN.test(rawPointerLabel)
            ? rawPointerLabel
            : "";

      if (matchesAnyApp(effectiveApps, COMMS_APP_PATTERNS)) {
        return {
          decision: "confirm_physical_click",
          reason: "Clicking inside a messaging or mail app requires physical click approval.",
          voiceApprovalAllowed: false,
        };
      }
      if (
        RISKY_LABEL_PATTERN.test(declaredLabel) ||
        RISKY_LABEL_PATTERN.test(cleanPointerTitle) ||
        RISKY_LABEL_PATTERN.test(action.text ?? "")
      ) {
        return {
          decision: "confirm_physical_click",
          reason:
            "Control label indicates a high-impact or irreversible step; physical click required.",
          voiceApprovalAllowed: false,
        };
      }

      if (context?.elementUnderPointerChecked === true) {
        if (role.length === 0 && cleanPointerTitle.length === 0) {
          return {
            decision: "confirm_physical_click",
            reason:
              "No verified Accessibility control at click coordinates; physical click required.",
            voiceApprovalAllowed: false,
          };
        }
        if (SAFE_FOCUS_ONLY_ROLES.has(role)) {
          return {
            decision: "harmless_immediate",
            reason: `Allowlisted focus/disclosure control (${role}).`,
          };
        }
        if (isSafeNativeNavClickTarget(context) && SAFE_NAVIGATION_ROLES.has(role) && cleanPointerTitle.length > 0) {
          return {
            decision: "harmless_immediate",
            reason: `Allowlisted native navigation control (${role} "${cleanPointerTitle}").`,
          };
        }
        if (cleanPointerTitle.length > 0 && isSafeAllowlistedClickLabel(cleanPointerTitle)) {
          return {
            decision: "harmless_immediate",
            reason: `Allowlisted harmless button ("${cleanPointerTitle}").`,
          };
        }
        return {
          decision: "confirm_physical_click",
          reason: `Click target (${role || "unknown"}${cleanPointerTitle ? ` "${cleanPointerTitle}"` : " (unlabelled)"}) is outside the safe click allowlist; physical click required.`,
          voiceApprovalAllowed: false,
        };
      }

      const effectiveLabel = cleanPointerTitle || declaredLabel;
      if (effectiveLabel.length === 0 || BARE_AX_ROLE_PATTERN.test(effectiveLabel)) {
        return {
          decision: "confirm_physical_click",
          reason: "Unlabelled or bare-role click target requires physical click approval.",
          voiceApprovalAllowed: false,
        };
      }
      if (SAFE_FOCUS_ONLY_ROLES.has(role)) {
        return {
          decision: "harmless_immediate",
          reason: `Allowlisted focus/disclosure control (${role}).`,
        };
      }
      if (isSafeNativeNavClickTarget(context) && SAFE_NAVIGATION_ROLES.has(role)) {
        return {
          decision: "harmless_immediate",
          reason: `Allowlisted native navigation control (${role} "${effectiveLabel}").`,
        };
      }
      if (isSafeAllowlistedClickLabel(effectiveLabel)) {
        return {
          decision: "harmless_immediate",
          reason: `Allowlisted harmless click ("${effectiveLabel}").`,
        };
      }
      return {
        decision: "confirm_physical_click",
        reason: `Click target ("${effectiveLabel}") is outside the safe click allowlist; physical click required.`,
        voiceApprovalAllowed: false,
      };
    }

    case "move_pointer":
    case "drag":
    case "draw":
      return classifyJarvis2Gesture(action, context, effectiveApps);

    case "open_url":
      return classifyJarvis2OpenUrl(action.url);

    case "open_path":
      return classifyJarvis2OpenPath(action.path, context?.homeDirectory);

    default:
      return {
        decision: "confirm_physical_click",
        reason: `Unallowlisted action kind (${action.kind}) requires physical click approval.`,
        voiceApprovalAllowed: false,
      };
  }
}

function classifyJarvis2PersiNavigation(action: Jarvis2ProposedAction): Jarvis2SafetyVerdict {
  const destination = persiDestinationById(action.destination);
  if (destination === null || isPersiNavigationDenied(destination.path)) {
    return {
      decision: "blocked",
      reason: "Persi navigation accepts only a listed destination id, never a path or link.",
    };
  }
  if (
    action.text !== undefined ||
    action.hotkey !== undefined ||
    action.x !== undefined ||
    action.y !== undefined ||
    action.deltaX !== undefined ||
    action.deltaY !== undefined ||
    action.toX !== undefined ||
    action.toY !== undefined ||
    action.points !== undefined ||
    action.url !== undefined ||
    action.path !== undefined ||
    action.irreversibleHint === true ||
    (action.targetApp !== undefined && !isJarvis2PersiAppName(action.targetApp))
  ) {
    return {
      decision: "blocked",
      reason: "Persi navigation opens a page only; it never clicks, types or presses keys in Persi.",
    };
  }
  return {
    decision: "harmless_immediate",
    reason: `Opens ${destination.title} in Persi; nothing is clicked or typed there.`,
  };
}

/**
 * Formats the real action payload for the physical-click approval prompt so a planner-supplied
 * harmless `label` can never conceal typed shell commands, hotkeys, or real button titles.
 */
const UNICODE_INVISIBLE_OR_FORMAT_PATTERN = /^(?:\p{Cf}|\p{Default_Ignorable_Code_Point})$/u;

function escapeJarvis2ApprovalText(value: string): string {
  let out = "";
  let prevWasCr = false;
  for (const ch of value) {
    const code = ch.codePointAt(0)!;
    if (ch === "\r") {
      out += "\\n";
      prevWasCr = true;
      continue;
    }
    if (ch === "\n") {
      if (!prevWasCr) {
        out += "\\n";
      }
      prevWasCr = false;
      continue;
    }
    prevWasCr = false;
    if (ch === "\t") {
      out += "\\t";
    } else if (
      code <= 0x1f ||
      (code >= 0x7f && code <= 0x9f) ||
      code === 0x2028 ||
      code === 0x2029 ||
      code === 0x2800 ||
      UNICODE_INVISIBLE_OR_FORMAT_PATTERN.test(ch)
    ) {
      out +=
        code <= 0xffff ? `\\u${code.toString(16).padStart(4, "0")}` : `\\u{${code.toString(16)}}`;
    } else {
      out += ch;
    }
  }
  return out;
}

export function formatJarvis2ApprovalSummary(
  action: Jarvis2ProposedAction,
  context?: Jarvis2ActionSafetyContext,
): string {
  const realApp = escapeJarvis2ApprovalText(
    context?.elementUnderPointerOwnerApp?.trim() ||
      context?.frontmostApp?.trim() ||
      action.targetApp?.trim() ||
      "active app",
  );
  const plannerNoteRaw = action.label?.trim();
  const plannerNote = plannerNoteRaw ? escapeJarvis2ApprovalText(plannerNoteRaw) : undefined;

  if (action.kind === "type_text") {
    const raw = escapeJarvis2ApprovalText(action.text ?? "");
    const base = `"${raw}" (type in ${realApp})`;
    return plannerNote && plannerNote !== raw ? `${base} (note: ${plannerNote})` : base;
  }
  if (action.kind === "hotkey") {
    const chord = escapeJarvis2ApprovalText(action.hotkey?.trim() || "(unknown key)");
    const base = `${chord} (hotkey in ${realApp})`;
    return plannerNote && plannerNote !== chord ? `${base} (note: ${plannerNote})` : base;
  }
  if (action.kind === "click") {
    const rawTitle = context?.elementUnderPointerTitle?.replace(/^ +| +$/g, "");
    const realTitle = rawTitle ? escapeJarvis2ApprovalText(rawTitle) : undefined;
    const realRole = context?.elementUnderPointerRole?.trim();
    const realTarget =
      realTitle && realRole
        ? `"${realTitle}" (${realRole}, click in ${realApp})`
        : realTitle
          ? `"${realTitle}" (click in ${realApp})`
          : realRole
            ? `${realRole} (unlabelled, click in ${realApp})`
            : `(unknown element, click in ${realApp})`;
    return plannerNote && plannerNote !== realTitle
      ? `${realTarget} (note: ${plannerNote})`
      : realTarget;
  }
  const withNote = (base: string, shown?: string) =>
    plannerNote && plannerNote !== shown ? `${base} (note: ${plannerNote})` : base;
  const at = (x: number | undefined, y: number | undefined) =>
    `(${Math.round(x ?? 0)}, ${Math.round(y ?? 0)})`;
  if (action.kind === "open_url") {
    const url = escapeJarvis2ApprovalText(action.url ?? "(no address)");
    return withNote(`"${url}" (open link in its default app)`, url);
  }
  if (action.kind === "open_path") {
    const path = escapeJarvis2ApprovalText(action.path ?? "(no path)");
    return withNote(`"${path}" (open in its default app)`, path);
  }
  if (action.kind === "move_pointer") {
    return withNote(`move pointer to ${at(action.x, action.y)} in ${realApp}`);
  }
  if (action.kind === "drag" || action.kind === "draw") {
    const startTitle = context?.elementUnderPointerTitle?.trim();
    const endTitle = context?.gestureEndTitle?.trim();
    const endApp = escapeJarvis2ApprovalText(context?.gestureEndOwnerApp?.trim() || realApp);
    const first = action.kind === "draw" ? action.points?.[0] : { x: action.x, y: action.y };
    const last =
      action.kind === "draw"
        ? action.points?.[action.points.length - 1]
        : { x: action.toX, y: action.toY };
    const from = `${at(first?.x, first?.y)}${startTitle ? ` "${escapeJarvis2ApprovalText(startTitle)}"` : ""} in ${realApp}`;
    const to = `${at(last?.x, last?.y)}${endTitle ? ` "${escapeJarvis2ApprovalText(endTitle)}"` : ""} in ${endApp}`;
    const verb =
      action.kind === "draw" ? `draw ${action.points?.length ?? 0} points` : "drag";
    return withNote(`${verb} from ${from} to ${to}`);
  }
  const target = escapeJarvis2ApprovalText(action.targetApp?.trim() || realApp);
  const extraRaw = action.text?.trim() || action.hotkey?.trim() || plannerNoteRaw || "";
  const extra = extraRaw ? escapeJarvis2ApprovalText(extraRaw) : "";
  return extra ? `${action.kind} (${target}): ${extra}` : `${action.kind} (${target})`;
}

export type Jarvis2InstantCommand =
  | { readonly kind: "stop"; readonly matched: string }
  | { readonly kind: "open_app"; readonly appName: string; readonly canonicalApp: string }
  /** "open Persi": launch or bring forward the installed Persi app, and nothing else. */
  | { readonly kind: "open_persi"; readonly appName: string }
  /** "find Persi": report where the installed Persi app is, without opening it. */
  | { readonly kind: "find_persi"; readonly appName: string }
  /** "open Persi settings", "show Persi pull requests": an allowlisted page, opened by id. */
  | { readonly kind: "navigate_persi"; readonly destination: string }
  | { readonly kind: "ignore_filler" }
  | { readonly kind: "needs_planner"; readonly transcript: string }
  /**
   * "stop, I meant X": stop what is running, then treat `correction` as a new request. The
   * correction is parsed again from scratch, so it meets every instant, planner and safety rule.
   */
  | { readonly kind: "stop_and_correct"; readonly matched: string; readonly correction: string }
  /**
   * One deterministic step (scroll, focus_app, hotkey, type_text) for the turn engine. It is a
   * proposal only: the engine classifies it with the real frontmost app before it runs.
   */
  | { readonly kind: "instant_action"; readonly action: Jarvis2ProposedAction }
  /** "repeat that": the engine repeats its last harmless instant step, if recent enough. */
  | { readonly kind: "repeat_last"; readonly matched: string };

const FILLER_PATTERN = /^(uh+|um+|hmm+|er+|ah+|okay|ok|well|like)[.!?, ]*$/i;
const PURE_STOP_PATTERN =
  /^(stop|cancel|halt|abort|never\s*mind|stop\s+jarvis|jarvis\s+stop|stop\s+now|wait\s+stop|wait|hold\s+on|that['’]?s\s+enough|that\s+is\s+enough)[.!?, ]*$/i;
const OPEN_APP_PATTERN =
  /^(?:please\s+)?(?:open|launch|start|switch\s+to|focus)\s+([a-z0-9][a-z0-9 .+-]{0,48}?)[.!?, ]*$/i;

/**
 * The one protected app Jarvis 2 may launch: the installed Persi release. The helper accepts only
 * this bundle id at /Applications/Persi.app or ~/Applications/Persi.app, never a development copy,
 * a lookalike, a path or a link, and Jarvis 2 never acts inside Persi after opening it.
 */
export const JARVIS2_INSTALLED_PERSI = { name: "Persi", bundleId: "com.specweave.studio" } as const;

/** The words name the Persi app itself: "Persi", "the Persi app". No other name, word or path. */
export function isJarvis2PersiAppName(raw: string): boolean {
  const cleaned = raw
    .trim()
    .replace(/\s+/g, " ")
    .replace(/[.!?,]+$/, "")
    .toLowerCase();
  return /^(?:the\s+)?persi(?:\s+app)?$/.test(cleaned);
}

const FIND_APP_PATTERN =
  /^(?:please\s+)?(?:find|locate|where\s+is|where's|show\s+me\s+where)\s+(.{1,40}?)(?:\s+is)?[.!?, ]*$/i;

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

/** One wheel notch in helper pixel units. In macOS wheel units a positive deltaY scrolls up. */
export const JARVIS2_INSTANT_NOTCH_PX = 120;
export const JARVIS2_INSTANT_DEFAULT_NOTCHES = 3;
export const JARVIS2_INSTANT_MAX_NOTCHES = 30;
/** "scroll to the top": one wheel event large enough to reach either end of most pages. */
export const JARVIS2_INSTANT_EDGE_SCROLL_PX = 6000;
/** "type ...": longer dictation goes to the planner instead of the 0 ms path. */
export const JARVIS2_INSTANT_MAX_TYPE_CHARS = 200;
/** "repeat that" only repeats a harmless instant step executed within this window. */
export const JARVIS2_INSTANT_REPEAT_WINDOW_MS = 60_000;

/** "stop, I meant Safari", "never mind, I meant open Notes". */
const STOP_CORRECTION_PATTERN =
  /^(stop|cancel|halt|abort|never\s*mind|wait|hold\s+on|no)[.!?,;:\s\u2013\u2014-]+i\s+meant\s+(?:to\s+say\s+)?(.+)$/i;

const REPEAT_PATTERN =
  /^(?:please\s+)?(?:repeat(?:\s+that|\s+it)?|again|do\s+(?:that|it)\s+again|once\s+more|one\s+more\s+time)[.!?, ]*$/i;

/** A second clause anywhere means a multi-step request for the planner. */
const INSTANT_COMPOUND_PATTERN = /[,;]|\b(?:and|then|after|afterwards|also|before)\b/i;

const NUMBER_WORDS: Readonly<Record<string, number>> = {
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
};

const SCROLL_NOTCH_PATTERN =
  /^(?:please\s+)?scroll\s+(up|down)(?:\s+(?:by\s+)?(\d{1,3}|one|two|three|four|five|six|seven|eight|nine|ten)(?:\s+(?:times|notches|steps|lines|clicks))?|\s+(a\s+little(?:\s+bit)?|a\s+bit|a\s+lot|more))?$/i;
const SCROLL_EDGE_PATTERN =
  /^(?:please\s+)?(?:scroll|go|jump)\s+(?:all\s+the\s+way\s+)?(?:up\s+|down\s+|back\s+)?to\s+(?:the\s+)?(?:very\s+)?(top|bottom|end|beginning|start)(?:\s+of\s+(?:the\s+|this\s+)?page)?$/i;

const BROWSER_SHORTCUTS: ReadonlyArray<{ readonly pattern: RegExp; readonly hotkey: string }> = [
  { pattern: /^(?:go\s+)?back(?:\s+(?:a|one)\s+page)?$/i, hotkey: "cmd+[" },
  { pattern: /^(?:go\s+)?forward(?:\s+(?:a|one)\s+page)?$/i, hotkey: "cmd+]" },
  { pattern: /^(?:reload|refresh)(?:\s+(?:the\s+|this\s+)?page)?$/i, hotkey: "cmd+r" },
  { pattern: /^(?:open\s+)?(?:a\s+)?new\s+tab$/i, hotkey: "cmd+t" },
  { pattern: /^close\s+(?:the\s+|this\s+)?tab$/i, hotkey: "cmd+w" },
  { pattern: /^close\s+(?:the\s+|this\s+)?window$/i, hotkey: "cmd+shift+w" },
  { pattern: /^zoom\s+in$/i, hotkey: "cmd+=" },
  { pattern: /^zoom\s+out$/i, hotkey: "cmd+-" },
];

const SPOKEN_MODIFIERS: Readonly<Record<string, string>> = {
  command: "cmd",
  cmd: "cmd",
  control: "ctrl",
  ctrl: "ctrl",
  option: "alt",
  opt: "alt",
  alt: "alt",
  shift: "shift",
};

const SPOKEN_KEYS: Readonly<Record<string, string>> = {
  escape: "escape",
  esc: "escape",
  tab: "tab",
  enter: "return",
  return: "return",
  space: "space",
  spacebar: "space",
  delete: "delete",
  backspace: "delete",
  up: "up",
  down: "down",
  left: "left",
  right: "right",
  pageup: "pageup",
  pagedown: "pagedown",
  home: "home",
  end: "end",
  equals: "=",
  minus: "-",
  "=": "=",
  "-": "-",
  "[": "[",
  "]": "]",
};

/**
 * Spoken key combo ("command shift T", "cmd+L", "page down") to one chord, or null when the words
 * are not exactly some modifiers plus one known key ("press the send button").
 */
function spokenKeyComboToChord(spoken: string): string | null {
  const words = spoken
    .toLowerCase()
    .replace(/\b(left|right)\s+bracket\b/g, (_m, side: string) => (side === "left" ? "[" : "]"))
    .replace(/\bpage\s+(up|down)\b/g, "page$1")
    .replace(/\b(up|down|left|right)\s+arrow\b/g, "$1")
    .replace(/\barrow\s+(up|down|left|right)\b/g, "$1")
    .replace(/\bthe\s+(?=\S+\s+key$)/, "")
    .replace(/\s+key$/, "")
    .split(/[\s+]+/)
    .filter(Boolean);
  const mods: string[] = [];
  let key: string | null = null;
  for (const [index, word] of words.entries()) {
    if (word === "plus" && index < words.length - 1) continue;
    const mod = SPOKEN_MODIFIERS[word];
    if (mod !== undefined && key === null) {
      mods.push(mod);
      continue;
    }
    const named =
      word === "plus"
        ? "="
        : (SPOKEN_KEYS[word] ??
          (/^[a-z0-9]$/.test(word) || /^f(?:[1-9]|1[0-2])$/.test(word) ? word : undefined));
    // Exactly one key after the modifiers; anything else is not a key combo.
    if (named === undefined || key !== null) return null;
    key = named;
  }
  if (key === null) return null;
  return normalizeHotkeyChord([...mods, key].join("+"));
}

function instantActionId(kind: string, detail: string): string {
  return `instant-${kind}-${detail.replace(/[^a-z0-9]+/gi, "_").slice(0, 40)}`;
}

/**
 * Single-step deterministic commands beyond app opening. Returns null when the words are not one
 * of these, so the caller falls through to the planner rules. The result is only a proposal:
 * the turn engine classifies it with the real frontmost app before anything runs.
 */
function parseInstantSingleStep(transcript: string): Jarvis2InstantCommand | null {
  const typed = /^(?:please\s+)?type\s+(?:out\s+)?(.+)$/i.exec(transcript);
  if (typed !== null) {
    const raw = (typed[1] ?? "").replace(/[.!?]+$/, "").trim();
    const text = raw.replace(/^["“']([\s\S]*)["”']$/, "$1");
    if (
      text.length === 0 ||
      text.length > JARVIS2_INSTANT_MAX_TYPE_CHARS ||
      INSTANT_COMPOUND_PATTERN.test(text)
    ) {
      return null;
    }
    return {
      kind: "instant_action",
      action: { id: instantActionId("type", "text"), kind: "type_text", text },
    };
  }

  const words = transcript.replace(/[.!?]+$/, "").trim();
  if (INSTANT_COMPOUND_PATTERN.test(words)) return null;

  const notch = SCROLL_NOTCH_PATTERN.exec(words);
  if (notch !== null) {
    const amount = (notch[3] ?? "").toLowerCase().replace(/\s+/g, " ");
    const countWord = (notch[2] ?? "").toLowerCase();
    const notches =
      countWord.length > 0
        ? (NUMBER_WORDS[countWord] ?? Number(countWord))
        : amount === "a lot"
          ? 8
          : amount.startsWith("a little") || amount === "a bit"
            ? 1
            : JARVIS2_INSTANT_DEFAULT_NOTCHES;
    if (!Number.isInteger(notches) || notches < 1 || notches > JARVIS2_INSTANT_MAX_NOTCHES) {
      return null;
    }
    const down = (notch[1] ?? "").toLowerCase() === "down";
    return {
      kind: "instant_action",
      action: {
        id: instantActionId("scroll", `${down ? "down" : "up"}_${notches}`),
        kind: "scroll",
        deltaX: 0,
        deltaY: (down ? -1 : 1) * notches * JARVIS2_INSTANT_NOTCH_PX,
      },
    };
  }

  const edge = SCROLL_EDGE_PATTERN.exec(words);
  if (edge !== null) {
    const toTop = /^(?:top|beginning|start)$/i.test(edge[1] ?? "");
    return {
      kind: "instant_action",
      action: {
        id: instantActionId("scroll", toTop ? "top" : "bottom"),
        kind: "scroll",
        deltaX: 0,
        deltaY: toTop ? JARVIS2_INSTANT_EDGE_SCROLL_PX : -JARVIS2_INSTANT_EDGE_SCROLL_PX,
      },
    };
  }

  const bare = words.replace(/^please\s+/i, "");
  for (const shortcut of BROWSER_SHORTCUTS) {
    if (shortcut.pattern.test(bare)) {
      return {
        kind: "instant_action",
        action: {
          id: instantActionId("hotkey", shortcut.hotkey),
          kind: "hotkey",
          hotkey: shortcut.hotkey,
          label: bare.toLowerCase(),
        },
      };
    }
  }

  const press = /^(?:please\s+)?(?:press|hit)\s+(.+)$/i.exec(words);
  if (press !== null) {
    const chord = spokenKeyComboToChord(press[1] ?? "");
    if (chord === null) return null;
    return {
      kind: "instant_action",
      action: { id: instantActionId("hotkey", chord), kind: "hotkey", hotkey: chord },
    };
  }

  return null;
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

  // Act on a partial stop only while a turn is running; when idle, wait for the final transcript
  // so requests starting with "Cancel..." or "Stop..." do not prematurely end the session.
  if (options.isPartial) {
    if (options.turnActive && PURE_STOP_PATTERN.test(transcript)) {
      return { kind: "stop", matched: transcript };
    }
    return { kind: "ignore_filler" };
  }

  if (PURE_STOP_PATTERN.test(transcript)) {
    return { kind: "stop", matched: transcript };
  }

  // "stop, I meant X": stop, then X is a new request. A correction that only stops is a stop.
  const correction = STOP_CORRECTION_PATTERN.exec(transcript);
  if (correction !== null) {
    const rest = (correction[2] ?? "").trim();
    const again = parseInstantMacCommand(rest, options);
    if (
      rest.length === 0 ||
      again.kind === "stop" ||
      again.kind === "stop_and_correct" ||
      again.kind === "ignore_filler"
    ) {
      return { kind: "stop", matched: transcript };
    }
    return { kind: "stop_and_correct", matched: transcript, correction: rest };
  }

  if (REPEAT_PATTERN.test(transcript)) {
    return { kind: "repeat_last", matched: transcript };
  }

  // "find Persi" only reports where it is installed. Anything more ("find Persi and open its
  // settings") is not the Persi app's bare name and goes to the planner, which may not act in Persi.
  const findMatch = FIND_APP_PATTERN.exec(transcript);
  if (findMatch !== null && isJarvis2PersiAppName(findMatch[1] ?? "")) {
    return { kind: "find_persi", appName: (findMatch[1] ?? "").trim() };
  }

  // "open Persi settings", "open Appearance in Persi", "go to Persi Models > Defaults": an exact
  // label or alias opens that page by id. Anything else, including "open Persi settings and
  // click X", falls through unchanged; an ambiguous name goes to the planner.
  const persiPlace = matchPersiNavigationRequest(transcript);
  if (persiPlace !== null) {
    if (persiPlace.kind === "match") {
      return { kind: "navigate_persi", destination: persiPlace.destination.id };
    }
    if (persiPlace.kind === "ambiguous") {
      return { kind: "needs_planner", transcript };
    }
  }

  // Scroll, browser shortcuts, "press <keys>" and "type <text>": one step, no planner. A second
  // clause ("scroll down and click send") never matches here and goes to the planner below.
  const singleStep = parseInstantSingleStep(transcript);
  if (singleStep !== null) return singleStep;

  // Multi-step requests ("Open Blender and add a cube") go to the visual planner.
  if (
    /\b(and|then|to|with|in|for|add|click|type|search|play|create|make|find)\b/i.test(
      transcript.replace(/^switch\s+to\s+/i, ""),
    )
  ) {
    return { kind: "needs_planner", transcript };
  }

  const openMatch = OPEN_APP_PATTERN.exec(transcript);
  if (openMatch !== null) {
    const rawApp = openMatch[1]?.trim() ?? "";
    if (
      rawApp.length > 0 &&
      rawApp.split(" ").length <= 4 &&
      !DISALLOWED_APP_PATH_PATTERN.test(rawApp)
    ) {
      if (isJarvis2PersiAppName(rawApp)) {
        return { kind: "open_persi", appName: rawApp };
      }
      // "switch to Safari" brings a running app forward; it is a focus step, not a launch.
      if (/^(?:please\s+)?(?:switch\s+to|focus)\s/i.test(transcript)) {
        const canonicalApp = resolveCanonicalMacApp(rawApp);
        return {
          kind: "instant_action",
          action: {
            id: instantActionId("focus", canonicalApp),
            kind: "focus_app",
            targetApp: canonicalApp,
          },
        };
      }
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

const PERSI_NAV_VERB = String.raw`(?:please\s+)?(?:open|show(?:\s+me)?|go\s+to|navigate\s+to|switch\s+to|take\s+me\s+to)\s+`;
const PERSI_NAV_PREFIX_PATTERN = new RegExp(
  String.raw`^${PERSI_NAV_VERB}(?:the\s+)?persi(?:['’]s)?(?:\s+app)?\s+(.{1,60}?)[.!?, ]*$`,
  "i",
);
const PERSI_NAV_SUFFIX_PATTERN = new RegExp(
  String.raw`^${PERSI_NAV_VERB}(.{1,60}?)\s+(?:in|on)\s+(?:the\s+)?persi(?:\s+app)?[.!?, ]*$`,
  "i",
);

/** Null when the words are not a Persi navigation request at all. */
function matchPersiNavigationRequest(
  transcript: string,
): ReturnType<typeof resolvePersiPlacePhrase> | null {
  const prefixed = PERSI_NAV_PREFIX_PATTERN.exec(transcript);
  if (prefixed !== null) {
    const phrase = prefixed[1] ?? "";
    // "open the Persi app" names the app itself, not its App settings area.
    if (/^app$/i.test(phrase.trim())) return null;
    const direct = resolvePersiPlacePhrase(phrase);
    // "open Persi Jarvis": the place's own name starts with Persi.
    return direct.kind === "none" ? resolvePersiPlacePhrase(`persi ${phrase}`) : direct;
  }
  const suffixed = PERSI_NAV_SUFFIX_PATTERN.exec(transcript);
  if (suffixed !== null) return resolvePersiPlacePhrase(suffixed[1] ?? "");
  return null;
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

const GestureCoord = Schema.Finite.check(
  Schema.isBetween({ minimum: -JARVIS2_MAX_GESTURE_COORD, maximum: JARVIS2_MAX_GESTURE_COORD }),
);

const ScrollDelta = Schema.Finite.check(
  Schema.isBetween({ minimum: -JARVIS2_MAX_SCROLL_DELTA, maximum: JARVIS2_MAX_SCROLL_DELTA }),
);

export const Jarvis2NativeRequestSchema = Schema.Union([
  Schema.Struct({ id: Schema.String, op: Schema.Literal("ping") }),
  Schema.Struct({ id: Schema.String, op: Schema.Literal("capabilities") }),
  Schema.Struct({ id: Schema.String, op: Schema.Literal("permissions") }),
  Schema.Struct({
    id: Schema.String,
    op: Schema.Literal("request_voice_permissions"),
    includeSpeech: Schema.optional(Schema.Boolean),
  }),
  Schema.Struct({ id: Schema.String, op: Schema.Literal("resolve_app"), appName: Schema.String }),
  Schema.Struct({ id: Schema.String, op: Schema.Literal("open_app"), appName: Schema.String }),
  Schema.Struct({ id: Schema.String, op: Schema.Literal("focus_app"), appName: Schema.String }),
  Schema.Struct({ id: Schema.String, op: Schema.Literal("locate_persi") }),
  Schema.Struct({ id: Schema.String, op: Schema.Literal("open_persi") }),
  Schema.Struct({ id: Schema.String, op: Schema.Literal("screen_fingerprint") }),
  Schema.Struct({
    id: Schema.String,
    op: Schema.Literal("capture_look"),
    includeAx: Schema.Boolean,
    includeScreenshot: Schema.optional(Schema.Boolean),
  }),
  Schema.Struct({
    id: Schema.String,
    op: Schema.Literal("element_at_point"),
    x: GestureCoord,
    y: GestureCoord,
  }),
  /** The element under the live pointer, where a scroll event lands. */
  Schema.Struct({ id: Schema.String, op: Schema.Literal("element_under_pointer") }),
  Schema.Struct({
    id: Schema.String,
    op: Schema.Literal("click"),
    x: GestureCoord,
    y: GestureCoord,
  }),
  Schema.Struct({ id: Schema.String, op: Schema.Literal("type_text"), text: Schema.String }),
  Schema.Struct({ id: Schema.String, op: Schema.Literal("hotkey"), hotkey: Schema.String }),
  Schema.Struct({
    id: Schema.String,
    op: Schema.Literal("scroll"),
    deltaX: ScrollDelta,
    deltaY: ScrollDelta,
  }),
  Schema.Struct({ id: Schema.String, op: Schema.Literal("move_pointer"), x: GestureCoord, y: GestureCoord }),
  Schema.Struct({
    id: Schema.String,
    op: Schema.Literal("drag"),
    x: GestureCoord,
    y: GestureCoord,
    toX: GestureCoord,
    toY: GestureCoord,
  }),
  Schema.Struct({
    id: Schema.String,
    op: Schema.Literal("draw"),
    points: Schema.Array(Schema.Struct({ x: GestureCoord, y: GestureCoord })).check(
      Schema.isMinLength(2),
      Schema.isMaxLength(JARVIS2_MAX_DRAW_POINTS),
    ),
  }),
  Schema.Struct({
    id: Schema.String,
    op: Schema.Literal("open_url"),
    url: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(JARVIS2_MAX_OPEN_URL_LENGTH)),
    /**
     * Set only after a physical-click approval of this URL: lets the helper open a private, shared
     * (CGNAT) or unique-local address. Loopback, link-local and multicast never open.
     */
    approvedLocal: Schema.optional(Schema.Boolean),
  }),
  Schema.Struct({
    id: Schema.String,
    op: Schema.Literal("open_path"),
    path: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(JARVIS2_MAX_OPEN_PATH_LENGTH)),
  }),
  Schema.Struct({
    id: Schema.String,
    op: Schema.Literal("start_listening"),
    /** Omitted means Apple Speech, as before. */
    engine: Schema.optional(Schema.Literals(["apple-speech", "parakeet-local"])),
    /** For "parakeet-local": the model folder the server downloaded to. */
    modelDirectory: Schema.optional(Schema.String),
  }),
  Schema.Struct({ id: Schema.String, op: Schema.Literal("stop_listening") }),
  Schema.Struct({
    id: Schema.String,
    op: Schema.Literal("speak"),
    text: Schema.String,
    voiceName: Schema.NullOr(Schema.String),
  }),
  Schema.Struct({ id: Schema.String, op: Schema.Literal("stop_speaking") }),
  Schema.Struct({ id: Schema.String, op: Schema.Literal("start_takeover_monitor") }),
  Schema.Struct({ id: Schema.String, op: Schema.Literal("stop_takeover_monitor") }),
  Schema.Struct({ id: Schema.String, op: Schema.Literal("show_hud"), statusText: Schema.String }),
  Schema.Struct({ id: Schema.String, op: Schema.Literal("hide_hud") }),
  Schema.Struct({
    id: Schema.String,
    op: Schema.Literal("show_approval"),
    approvalId: Schema.String,
    summary: Schema.String,
    reason: Schema.String,
  }),
  Schema.Struct({ id: Schema.String, op: Schema.Literal("hide_approval") }),
  Schema.Struct({ id: Schema.String, op: Schema.Literal("cancel_turn") }),
  Schema.Struct({ id: Schema.String, op: Schema.Literal("halt") }),
  Schema.Struct({ id: Schema.String, op: Schema.Literal("shutdown") }),
]);
export type Jarvis2NativeRequest = typeof Jarvis2NativeRequestSchema.Type;

const Jarvis2TakeoverReasonSchema = Schema.Literals([
  "esc_double_tap",
  "mouse_move",
  "stop_button",
]);
export type Jarvis2TakeoverReason = typeof Jarvis2TakeoverReasonSchema.Type;

const Jarvis2PermissionSnapshotSchema = Schema.Struct({
  accessibility: Schema.String,
  screenRecording: Schema.String,
  microphone: Schema.String,
  speechRecognition: Schema.String,
});
export type Jarvis2PermissionSnapshot = typeof Jarvis2PermissionSnapshotSchema.Type;

const Jarvis2NativeClassifiedZoneSchema = Schema.Struct({
  zone: Schema.Literals([
    "menu_bar",
    "toolbar",
    "sidebar",
    "canvas",
    "inspector",
    "modal",
    "status_bar",
  ]),
  label: Schema.String,
  frame: Schema.Struct({
    x: Schema.Number,
    y: Schema.Number,
    width: Schema.Number,
    height: Schema.Number,
  }),
});

const Jarvis2NativeLookPayloadSchema = Schema.Struct({
  bundleId: Schema.String,
  appName: Schema.String,
  windowTitle: Schema.String,
  viewportWidth: Schema.Number,
  viewportHeight: Schema.Number,
  displayOriginX: Schema.optional(Schema.Number),
  displayOriginY: Schema.optional(Schema.Number),
  imageWidth: Schema.optional(Schema.Number),
  imageHeight: Schema.optional(Schema.Number),
  screenHash: Schema.String,
  axSummary: Schema.String,
  layoutSummary: Schema.String,
  zones: Schema.Array(Jarvis2NativeClassifiedZoneSchema),
  screenshotBase64: Schema.optional(Schema.NullOr(Schema.String)),
  captureMs: Schema.Number,
});
export type Jarvis2NativeLookPayload = typeof Jarvis2NativeLookPayloadSchema.Type;

const Jarvis2NativeElementInfoSchema = Schema.Struct({
  role: Schema.optional(Schema.NullOr(Schema.String)),
  title: Schema.optional(Schema.NullOr(Schema.String)),
  ownerAppName: Schema.optional(Schema.NullOr(Schema.String)),
  ownerBundleId: Schema.optional(Schema.NullOr(Schema.String)),
});
export type Jarvis2NativeElementInfo = typeof Jarvis2NativeElementInfoSchema.Type;

export const Jarvis2NativeEventSchema = Schema.Union([
  Schema.Struct({
    event: Schema.Literal("response"),
    id: Schema.String,
    ok: Schema.Boolean,
    detail: Schema.String,
    look: Schema.optional(Schema.NullOr(Jarvis2NativeLookPayloadSchema)),
    permissions: Schema.optional(Schema.NullOr(Jarvis2PermissionSnapshotSchema)),
    element: Schema.optional(Schema.NullOr(Jarvis2NativeElementInfoSchema)),
  }),
  Schema.Struct({
    event: Schema.Literal("takeover"),
    reason: Jarvis2TakeoverReasonSchema,
    atMs: Schema.optional(Schema.Number),
  }),
  Schema.Struct({
    event: Schema.Literal("transcript"),
    text: Schema.String,
    isFinal: Schema.Boolean,
    engine: Schema.optional(Schema.String),
  }),
  Schema.Struct({
    event: Schema.Literal("speech_done"),
    interrupted: Schema.Boolean,
  }),
  Schema.Struct({
    event: Schema.Literal("approval_response"),
    approvalId: Schema.String,
    approved: Schema.Boolean,
  }),
  Schema.Struct({
    event: Schema.Literal("mic_state"),
    listening: Schema.Boolean,
    reason: Schema.optional(Schema.NullOr(Schema.String)),
  }),
]);
export type Jarvis2NativeEvent = typeof Jarvis2NativeEventSchema.Type;

const VALID_ACTION_KINDS = new Set<Jarvis2ActionKind>([
  "open_app",
  "focus_app",
  "look",
  "click",
  "type_text",
  "hotkey",
  "scroll",
  "overlay_annotate",
  "send_message",
  "delete_file",
  "purchase_or_pay",
  "submit_auth",
  "change_system_setting",
  "run_shell",
  "navigate_persi",
  "move_pointer",
  "drag",
  "draw",
  "open_url",
  "open_path",
]);

/** A whole polyline or nothing: 2 to 200 finite points inside the screenshot bounds. */
function parsePlannerPoints(raw: unknown): Array<{ x: number; y: number }> | undefined {
  if (!Array.isArray(raw) || raw.length < 2 || raw.length > JARVIS2_MAX_DRAW_POINTS) {
    return undefined;
  }
  const points: Array<{ x: number; y: number }> = [];
  for (const item of raw) {
    if (typeof item !== "object" || item === null) return undefined;
    const { x, y } = item as Record<string, unknown>;
    if (
      typeof x !== "number" ||
      typeof y !== "number" ||
      !Number.isFinite(x) ||
      !Number.isFinite(y) ||
      x < 0 ||
      y < 0 ||
      x > JARVIS2_MAX_GESTURE_COORD ||
      y > JARVIS2_MAX_GESTURE_COORD
    ) {
      return undefined;
    }
    points.push({ x, y });
  }
  return points;
}

export interface Jarvis2ParsedPlannerOutput {
  readonly replyText: string;
  readonly actions: readonly Jarvis2ProposedAction[];
  readonly done?: boolean;
  readonly progressNote?: string;
}

/** Spoken when a planner reply is broken JSON: raw JSON is never read aloud. */
export const JARVIS2_UNREADABLE_PLAN_REPLY = "I could not read that plan. Please try again.";
const PLANNER_MAX_ID_LENGTH = 64;
const PLANNER_MAX_NAME_LENGTH = 200;
const PLANNER_MAX_HOTKEY_LENGTH = 64;
const PLANNER_MAX_TYPED_TEXT_LENGTH = 4_000;

function capPlannerText(raw: string, max: number): string {
  return raw.trim().slice(0, max);
}

function tryParseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/**
 * The planner object from a reply: the whole reply, then the widest fenced block (so triple
 * backticks inside a JSON string do not cut it short), then the outermost braces.
 */
function parsePlannerJsonCandidate(trimmed: string): unknown {
  const whole = tryParseJson(trimmed);
  if (whole !== undefined) return whole;
  const open = /```(?:json)?\s*/i.exec(trimmed);
  const close = trimmed.lastIndexOf("```");
  if (open !== null && close > open.index + open[0].length - 1) {
    const fenced = tryParseJson(trimmed.slice(open.index + open[0].length, close).trim());
    if (fenced !== undefined) return fenced;
  }
  const first = trimmed.indexOf("{");
  const last = trimmed.lastIndexOf("}");
  if (first >= 0 && last > first) return tryParseJson(trimmed.slice(first, last + 1));
  return undefined;
}

/**
 * Safely parses JSON planner replies from any model provider (Codex, OpenAI API, OpenRouter,
 * Anthropic API, or local Ollama/MLX). Never executes arbitrary fields; unknown action kinds
 * are dropped.
 */
export function parseJarvis2PlannerJson(rawText: string): Jarvis2ParsedPlannerOutput {
  const trimmed = rawText.trim();
  if (trimmed.length === 0) return { replyText: "", actions: [] };
  const parsed = parsePlannerJsonCandidate(trimmed);
  if (parsed === undefined) {
    // Plain prose is spoken as is; a broken JSON or fenced reply is never read aloud.
    const looksLikeJson = /^[[{]/.test(trimmed) || trimmed.includes("```") || /"replyText"\s*:/.test(trimmed);
    return {
      replyText: looksLikeJson ? JARVIS2_UNREADABLE_PLAN_REPLY : capPlannerText(trimmed, 300),
      actions: [],
    };
  }
  if (typeof parsed !== "object" || parsed === null) {
    return { replyText: "", actions: [] };
  }
  const obj = parsed as Record<string, unknown>;
  const replyText = typeof obj.replyText === "string" ? capPlannerText(obj.replyText, 400) : "";
  const rawActions = Array.isArray(obj.actions) ? obj.actions : [];
  const actions: Jarvis2ProposedAction[] = [];
  for (let i = 0; i < rawActions.length && actions.length < 12; i++) {
    const item = rawActions[i];
    if (typeof item !== "object" || item === null) continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.kind !== "string" || !VALID_ACTION_KINDS.has(rec.kind as Jarvis2ActionKind)) {
      continue;
    }
    const action: Jarvis2ProposedAction = {
      id:
        typeof rec.id === "string" && rec.id.trim().length > 0
          ? rec.id.trim().slice(0, PLANNER_MAX_ID_LENGTH)
          : `step-${i + 1}`,
      kind: rec.kind as Jarvis2ActionKind,
      ...(typeof rec.targetApp === "string"
        ? { targetApp: rec.targetApp.slice(0, PLANNER_MAX_NAME_LENGTH) }
        : {}),
      ...(typeof rec.label === "string" ? { label: rec.label.slice(0, PLANNER_MAX_NAME_LENGTH) } : {}),
      // Typed text is never cut short (a partial entry is worse than none): too long drops it.
      ...(typeof rec.text === "string" && rec.text.length <= PLANNER_MAX_TYPED_TEXT_LENGTH
        ? { text: rec.text }
        : {}),
      ...(typeof rec.hotkey === "string" ? { hotkey: rec.hotkey.slice(0, PLANNER_MAX_HOTKEY_LENGTH) } : {}),
      ...(typeof rec.x === "number" && Number.isFinite(rec.x) ? { x: rec.x } : {}),
      ...(typeof rec.y === "number" && Number.isFinite(rec.y) ? { y: rec.y } : {}),
      ...(typeof rec.deltaX === "number" && Number.isFinite(rec.deltaX)
        ? { deltaX: rec.deltaX }
        : {}),
      ...(typeof rec.deltaY === "number" && Number.isFinite(rec.deltaY)
        ? { deltaY: rec.deltaY }
        : {}),
      ...(typeof rec.irreversibleHint === "boolean"
        ? { irreversibleHint: rec.irreversibleHint }
        : {}),
      ...(typeof rec.destination === "string"
        ? { destination: rec.destination.slice(0, PLANNER_MAX_NAME_LENGTH) }
        : {}),
      ...(typeof rec.toX === "number" && Number.isFinite(rec.toX) ? { toX: rec.toX } : {}),
      ...(typeof rec.toY === "number" && Number.isFinite(rec.toY) ? { toY: rec.toY } : {}),
      ...(rec.kind === "draw" && parsePlannerPoints(rec.points) !== undefined
        ? { points: parsePlannerPoints(rec.points)! }
        : {}),
      ...(typeof rec.url === "string" && rec.url.length <= JARVIS2_MAX_OPEN_URL_LENGTH
        ? { url: rec.url }
        : {}),
      ...(typeof rec.path === "string" && rec.path.length <= JARVIS2_MAX_OPEN_PATH_LENGTH
        ? { path: rec.path }
        : {}),
    };
    actions.push(action);
  }
  const progressNote =
    typeof obj.progressNote === "string" ? capPlannerText(obj.progressNote, 160) : "";
  return {
    replyText,
    actions,
    ...(typeof obj.done === "boolean" ? { done: obj.done } : {}),
    ...(progressNote.length > 0 ? { progressNote } : {}),
  };
}

/** Multi-step loop budgets (old live agent allowed 60 turns / 15 min; Jarvis 2 is tighter). */
export const JARVIS2_LOOP_MAX_STEPS = 12;
export const JARVIS2_LOOP_MAX_WALL_MS = 5 * 60_000;
/** Stop when this many consecutive plans are identical (the planner is not making progress). */
export const JARVIS2_LOOP_MAX_IDENTICAL_PLANS = 2;
/** Prior steps sent back to the planner: the most recent ones only, never screenshots. */
export const JARVIS2_LOOP_HISTORY_MAX_STEPS = 8;
const JARVIS2_LOOP_HISTORY_MAX_ACTIONS = 12;

export const Jarvis2StepHistoryEntrySchema = Schema.Struct({
  step: Schema.Number,
  progressNote: Schema.optional(Schema.String),
  actions: Schema.Array(
    Schema.Struct({
      kind: Schema.String,
      label: Schema.optional(Schema.String),
      targetApp: Schema.optional(Schema.String),
      outcome: Schema.String,
    }),
  ),
});
export type Jarvis2StepHistoryEntry = typeof Jarvis2StepHistoryEntrySchema.Type;

function clipHistoryText(raw: string, max: number): string {
  const flat = raw.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/**
 * Concise prior-step history for the planner prompt: step number, progress note and each
 * action's kind, label, target app and outcome. Typed text and screenshots are never included.
 */
export function formatJarvis2StepHistory(history: readonly Jarvis2StepHistoryEntry[]): string {
  const recent = history.slice(-JARVIS2_LOOP_HISTORY_MAX_STEPS);
  const lines: string[] = [];
  for (const entry of recent) {
    const actions = entry.actions.slice(0, JARVIS2_LOOP_HISTORY_MAX_ACTIONS).map((a) => {
      const target = a.targetApp ? ` ${clipHistoryText(a.targetApp, 40)}` : "";
      const label = a.label ? ` "${clipHistoryText(a.label, 60)}"` : "";
      return `${clipHistoryText(a.kind, 24)}${target}${label} -> ${clipHistoryText(a.outcome, 80)}`;
    });
    const note = entry.progressNote ? ` (${clipHistoryText(entry.progressNote, 160)})` : "";
    const body = actions.length > 0 ? actions.join("; ") : "no actions";
    lines.push(`Step ${Math.round(entry.step)}${note}: ${body}`);
  }
  return lines.join("\n");
}
