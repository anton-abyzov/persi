/**
 * Jarvis 2 deterministic safety gate, 0 ms instant Mac command parser, ephemeral unfamiliar-app
 * layout cache, shared server-to-desktop plan response contract, and native Swift helper JSONL
 * wire contract.
 */
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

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
const SAFE_NATIVE_NAV_APP_PATTERNS = [
  "finder",
  "notes",
  "textedit",
  "preview",
  "calculator",
  "calendar",
  "reminders",
  "contacts",
  "music",
  "photos",
  "keynote",
  "pages",
  "numbers",
  "freeform",
  "activity monitor",
  "console",
  "books",
  "maps",
  "weather",
  "stocks",
  "clock",
  "podcasts",
  "voice memos",
  "xcode",
  "blender",
  "garageband",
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
] as const;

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
export const JARVIS2_MAX_OPEN_URL_LENGTH = 2_048;
export const JARVIS2_MAX_OPEN_PATH_LENGTH = 1_024;

interface Jarvis2GesturePoint {
  readonly x: number;
  readonly y: number;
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

function isBlockedUrlHost(host: string): boolean {
  if (BLOCKED_URL_HOSTS.has(host) || host.endsWith(".localhost")) return true;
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
 * open_url: public http and https pages open at once; mailto needs a physical click; Persi deep
 * links, file, javascript, data and every other scheme, credentials in the address, loopback,
 * link-local and cloud metadata hosts are blocked. LAN and IP-literal hosts need a physical click.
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
  return {
    decision: "harmless_immediate",
    reason: `Opens a public web page (${host}) in the default browser.`,
  };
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

    case "scroll":
      return {
        decision: "harmless_immediate",
        reason: "Deterministic harmless Mac step (scroll); executes without extra LLM risk check.",
      };

    case "hotkey": {
      const normalized = normalizeHotkeyChord(action.hotkey ?? "");
      if (!normalized || !SAFE_NAVIGATION_HOTKEYS.has(normalized)) {
        return {
          decision: "confirm_physical_click",
          reason: `Hotkey (${action.hotkey || "unknown"}) is outside the safe navigation allowlist; physical click required.`,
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
      if (/[\r\n]/.test(text)) {
        return {
          decision: "confirm_physical_click",
          reason:
            "Text containing Return/newline can submit or execute commands; physical click required.",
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
        const isSafeNativeNavApp = matchesAnyApp(effectiveApps, SAFE_NATIVE_NAV_APP_PATTERNS);
        if (isSafeNativeNavApp && SAFE_NAVIGATION_ROLES.has(role) && cleanPointerTitle.length > 0) {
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
      if (
        matchesAnyApp(effectiveApps, SAFE_NATIVE_NAV_APP_PATTERNS) &&
        SAFE_NAVIGATION_ROLES.has(role)
      ) {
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

/**
 * Formats the real action payload for the physical-click approval prompt so a planner-supplied
 * harmless `label` can never conceal typed shell commands, hotkeys, or real button titles.
 */
const UNICODE_FORMAT_CHAR_PATTERN = /^\p{Cf}$/u;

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
      UNICODE_FORMAT_CHAR_PATTERN.test(ch)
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
  | { readonly kind: "ignore_filler" }
  | { readonly kind: "needs_planner"; readonly transcript: string };

const FILLER_PATTERN = /^(uh+|um+|hmm+|er+|ah+|okay|ok|well|like)[.!?, ]*$/i;
const PURE_STOP_PATTERN =
  /^(stop|cancel|halt|abort|never\s*mind|stop\s+jarvis|jarvis\s+stop|stop\s+now|wait\s+stop)[.!?, ]*$/i;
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

  // "find Persi" only reports where it is installed. Anything more ("find Persi and open its
  // settings") is not the Persi app's bare name and goes to the planner, which may not act in Persi.
  const findMatch = FIND_APP_PATTERN.exec(transcript);
  if (findMatch !== null && isJarvis2PersiAppName(findMatch[1] ?? "")) {
    return { kind: "find_persi", appName: (findMatch[1] ?? "").trim() };
  }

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

const GestureCoord = Schema.Finite.check(
  Schema.isBetween({ minimum: -JARVIS2_MAX_GESTURE_COORD, maximum: JARVIS2_MAX_GESTURE_COORD }),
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
    x: Schema.Number,
    y: Schema.Number,
  }),
  Schema.Struct({
    id: Schema.String,
    op: Schema.Literal("click"),
    x: Schema.Number,
    y: Schema.Number,
  }),
  Schema.Struct({ id: Schema.String, op: Schema.Literal("type_text"), text: Schema.String }),
  Schema.Struct({ id: Schema.String, op: Schema.Literal("hotkey"), hotkey: Schema.String }),
  Schema.Struct({
    id: Schema.String,
    op: Schema.Literal("scroll"),
    deltaX: Schema.Number,
    deltaY: Schema.Number,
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
}

/**
 * Safely parses JSON planner replies from any model provider (Codex, OpenAI API, OpenRouter,
 * Anthropic API, or local Ollama/MLX). Never executes arbitrary fields; unknown action kinds
 * are dropped.
 */
export function parseJarvis2PlannerJson(rawText: string): Jarvis2ParsedPlannerOutput {
  const trimmed = rawText.trim();
  if (trimmed.length === 0) return { replyText: "", actions: [] };
  const fenceMatch = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  const candidate = (fenceMatch?.[1] ?? trimmed).trim();
  let parsed: unknown;
  try {
    parsed = JSON.parse(candidate);
  } catch {
    return { replyText: trimmed.slice(0, 300), actions: [] };
  }
  if (typeof parsed !== "object" || parsed === null) {
    return { replyText: "", actions: [] };
  }
  const obj = parsed as Record<string, unknown>;
  const replyText = typeof obj.replyText === "string" ? obj.replyText.trim().slice(0, 400) : "";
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
      id: typeof rec.id === "string" && rec.id.trim().length > 0 ? rec.id.trim() : `step-${i + 1}`,
      kind: rec.kind as Jarvis2ActionKind,
      ...(typeof rec.targetApp === "string" ? { targetApp: rec.targetApp } : {}),
      ...(typeof rec.label === "string" ? { label: rec.label } : {}),
      ...(typeof rec.text === "string" ? { text: rec.text } : {}),
      ...(typeof rec.hotkey === "string" ? { hotkey: rec.hotkey } : {}),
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
  return { replyText, actions };
}
