/**
 * What Jarvis 2 knows about Persi itself, and the only way it may move around inside Persi.
 *
 * Jarvis 2 never clicks, types, scrolls or presses keys in Persi's windows. To change pages it
 * names one destination id from `PERSI_DESTINATIONS`; the desktop app turns that id into an
 * in-app route. A model never supplies a path: anything that is not an exact id here (a raw
 * path, a deep link, a query or hash) is refused by `classifyJarvis2Action`.
 *
 * Settings destinations come from `SETTINGS_MENU`, so a menu change reaches Jarvis 2 by itself.
 * Owner-only, sign-in, pairing and remote-screen surfaces are never destinations.
 */
import {
  SETTINGS_MENU,
  settingsMenuOutline,
  settingsMenuPath,
  type SettingsMenuArea,
  type SettingsMenuPage,
} from "../settingsMenu.ts";

export interface PersiDestination {
  /** Stable id the planner and the desktop use; never a path. */
  readonly id: string;
  /** In-app route the renderer navigates to. */
  readonly path: string;
  /** How a person names the place: "Settings > App > Appearance", "Pull requests". */
  readonly title: string;
  /**
   * Sign-ins, keys, billing, remote control or personal data live here. Jarvis 2 may open the
   * page but never acts on it (it never acts inside Persi at all; this marks the page for the
   * planner and the person).
   */
  readonly sensitive: boolean;
  /** Normalized phrases that name this destination exactly. */
  readonly aliases: readonly string[];
}

/**
 * Routes Jarvis 2 must never open: owner-only admin, advanced connections, sign-in and pairing
 * pages, remote screens, installed page apps and the quick pop-up. A `*` suffix covers a
 * parameterized route.
 */
export const PERSI_NAVIGATION_DENYLIST: readonly string[] = [
  "/settings/connect-admin",
  "/settings/connections",
  "/connect",
  "/connect-agent",
  "/pair",
  "/screen/*",
  "/artifact-app/*",
  "/quick",
];

export function isPersiNavigationDenied(path: string): boolean {
  return PERSI_NAVIGATION_DENYLIST.some((entry) =>
    entry.endsWith("/*")
      ? path === entry.slice(0, -2) || path.startsWith(entry.slice(0, -1))
      : path === entry || path.startsWith(`${entry}/`),
  );
}

const SENSITIVE_PATHS: ReadonlySet<string> = new Set([
  "/settings/google",
  "/settings/messaging",
  "/settings/machines",
  "/settings/storage",
  "/settings/chrome",
  "/settings/model-usage",
  "/settings/jarvis",
  "/settings/providers",
  "/settings/integrations/access",
  "/settings/integrations/slack",
  "/settings/privacy",
  "/usage",
]);

/** Lower case, "&" as "and", menu separators as spaces, single spaces, no article or page word. */
export function normalizePersiPlacePhrase(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[’']s\b/g, "")
    .replace(/&/g, " and ")
    .replace(/\s*(?:>|›|→)\s*/g, " ")
    .replace(/[.!?,]+$/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^the /, "")
    .replace(/ (?:page|screen|tab|section)$/, "")
    .trim();
}

function destinationIdFor(path: string): string {
  return path.replace(/^\//, "").replace(/\//g, ".");
}

function uniqueNormalized(phrases: readonly string[]): string[] {
  return [...new Set(phrases.map(normalizePersiPlacePhrase).filter((p) => p.length > 0))];
}

const MAIN_SCREENS: readonly {
  readonly id: string;
  readonly path: string;
  readonly title: string;
  readonly aliases: readonly string[];
}[] = [
  { id: "home", path: "/", title: "Home", aliases: ["home", "home screen", "start"] },
  {
    id: "pull-requests",
    path: "/pull-requests",
    title: "Pull requests",
    aliases: ["pull requests", "pull request", "prs"],
  },
  { id: "usage", path: "/usage", title: "Usage", aliases: ["usage"] },
  { id: "processes", path: "/processes", title: "Processes", aliases: ["processes"] },
  { id: "releases", path: "/releases", title: "Releases", aliases: ["releases"] },
  { id: "status", path: "/status", title: "Status", aliases: ["status"] },
  { id: "design", path: "/design", title: "Design", aliases: ["design", "designs"] },
];

function buildDestinations(): PersiDestination[] {
  const out: PersiDestination[] = MAIN_SCREENS.map((screen) => ({
    id: screen.id,
    path: screen.path,
    title: screen.title,
    sensitive: SENSITIVE_PATHS.has(screen.path),
    aliases: uniqueNormalized(screen.aliases),
  }));
  out.push({
    id: "settings",
    path: "/settings",
    title: "Settings",
    sensitive: false,
    aliases: uniqueNormalized(["settings", "preferences"]),
  });
  for (const area of SETTINGS_MENU as readonly SettingsMenuArea[]) {
    const tabs = area.tabs.filter((tab) => !isPersiNavigationDenied(tab.path));
    tabs.forEach((tab, index) => {
      const phrases = [
        tab.label,
        `${tab.label} settings`,
        `settings ${tab.label}`,
        `${area.label} ${tab.label}`,
        `settings ${area.label} ${tab.label}`,
      ];
      // The area's own name opens its first tab, as the sidebar does.
      if (index === 0 || tab.label === area.label) {
        phrases.push(area.label, `${area.label} settings`, `settings ${area.label}`);
      }
      out.push({
        id: destinationIdFor(tab.path),
        path: tab.path,
        title: settingsMenuPath(tab.path as SettingsMenuPage),
        sensitive: SENSITIVE_PATHS.has(tab.path),
        aliases: uniqueNormalized(phrases),
      });
    });
  }
  return out;
}

/** Every place Jarvis 2 may open in Persi, by id. */
export const PERSI_DESTINATIONS: readonly PersiDestination[] = buildDestinations();

const DESTINATION_BY_ID: ReadonlyMap<string, PersiDestination> = new Map(
  PERSI_DESTINATIONS.map((destination) => [destination.id, destination] as const),
);

const DESTINATION_ID_SHAPE = /^[a-z0-9][a-z0-9.-]{0,63}$/;

/** The destination for an exact allowlisted id, or null for anything else. */
export function persiDestinationById(id: unknown): PersiDestination | null {
  if (typeof id !== "string" || !DESTINATION_ID_SHAPE.test(id)) return null;
  return DESTINATION_BY_ID.get(id) ?? null;
}

export type PersiPlaceMatch =
  | { readonly kind: "match"; readonly destination: PersiDestination }
  | { readonly kind: "ambiguous"; readonly ids: readonly string[] }
  | { readonly kind: "none" };

/** Exact label or alias match for what a person said; never a fuzzy guess. */
export function resolvePersiPlacePhrase(raw: string): PersiPlaceMatch {
  if (/[/\\:#?%@\0]/.test(raw)) return { kind: "none" };
  const phrase = normalizePersiPlacePhrase(raw);
  if (phrase.length === 0) return { kind: "none" };
  const hits = PERSI_DESTINATIONS.filter((destination) => destination.aliases.includes(phrase));
  if (hits.length === 1) return { kind: "match", destination: hits[0]! };
  if (hits.length > 1) return { kind: "ambiguous", ids: hits.map((hit) => hit.id) };
  return { kind: "none" };
}

/** Desktop menu action prefix the renderer listens for. */
export const JARVIS2_NAVIGATE_MENU_ACTION_PREFIX = "jarvis2-navigate:";

export function jarvis2NavigateMenuAction(id: string): string {
  return `${JARVIS2_NAVIGATE_MENU_ACTION_PREFIX}${id}`;
}

/**
 * The renderer's side: a `jarvis2-navigate:<id>` menu action names an allowlisted destination,
 * or it is ignored. Returns null for other actions and for any id that is not exact.
 */
export function parseJarvis2NavigateMenuAction(action: string): PersiDestination | null {
  if (!action.startsWith(JARVIS2_NAVIGATE_MENU_ACTION_PREFIX)) return null;
  const destination = persiDestinationById(
    action.slice(JARVIS2_NAVIGATE_MENU_ACTION_PREFIX.length),
  );
  if (destination === null || isPersiNavigationDenied(destination.path)) return null;
  return destination;
}

/** Compact Persi knowledge for the Jarvis 2 planner's stable prompt prefix. */
export function buildPersiKnowledgeText(): string {
  return [
    "Persi app knowledge (Persi is the app that runs you):",
    `Settings areas (tabs): ${settingsMenuOutline()}.`,
    `Main screens: ${MAIN_SCREENS.map((screen) => screen.title).join(", ")}. Each project and thread opens from the sidebar.`,
    "How to switch functions in Persi: never click, type, scroll or press keys in Persi windows. To move within Persi, emit one navigate_persi action with a destination id from the list below, as the last action; nothing runs after it. Pages marked sensitive hold sign-ins, keys, billing or remote control: open them only, the person changes them.",
    "navigate_persi destinations (id: place):",
    ...PERSI_DESTINATIONS.map(
      (destination) =>
        `- ${destination.id}: ${destination.title}${destination.sensitive ? " (sensitive)" : ""}`,
    ),
  ].join("\n");
}

export interface PersiLibraryEntry {
  readonly id: string;
  readonly name: string;
  readonly benefit?: string | undefined;
  readonly where: string;
}

const LOOKUP_STOPWORDS = new Set([
  "the",
  "and",
  "for",
  "how",
  "can",
  "you",
  "what",
  "where",
  "does",
  "with",
  "this",
  "that",
  "open",
  "show",
  "persi",
  "please",
  "find",
  "into",
  "from",
  "about",
  "want",
  "need",
  "use",
]);

/**
 * Turn-time lookup over the feature library (`docs/library.json`): the few entries whose name,
 * benefit or place share the most words with the request. Plain keyword scoring, no model.
 */
export function lookupPersiLibrary(
  entries: readonly PersiLibraryEntry[],
  request: string,
  limit = 4,
): PersiLibraryEntry[] {
  const words = [
    ...new Set(
      request
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .filter((word) => word.length >= 3 && !LOOKUP_STOPWORDS.has(word)),
    ),
  ];
  if (words.length === 0) return [];
  const scored = entries
    .map((entry, index) => {
      const name = entry.name.toLowerCase();
      const rest = `${entry.benefit ?? ""} ${entry.where}`.toLowerCase();
      let score = 0;
      for (const word of words) {
        if (new RegExp(`\\b${word}`).test(name)) score += 3;
        else if (new RegExp(`\\b${word}`).test(rest)) score += 1;
      }
      return { entry, index, score };
    })
    .filter((item) => item.score > 0)
    .sort((a, b) => b.score - a.score || a.index - b.index);
  return scored.slice(0, Math.max(0, Math.min(limit, 5))).map((item) => item.entry);
}

/** One line per entry, short enough for the planner's per-turn context. */
export function formatPersiLibraryLookup(entries: readonly PersiLibraryEntry[]): string {
  if (entries.length === 0) return "";
  return [
    "Persi features that may help:",
    ...entries.map((entry) => {
      const benefit = (entry.benefit ?? "").slice(0, 160);
      return `- ${entry.name}: ${benefit}${benefit ? " " : ""}Where: ${entry.where.slice(0, 160)}`;
    }),
  ].join("\n");
}
