import {
  appRank,
  BROWSER_BUNDLE_IDS,
  compactName,
  genericKind,
  isFolderEditor,
  LIVE_AGENT_MAX_CHOICES,
  matchApp,
  type AppEntry,
  type NameMatch,
} from "@specweave-studio/shared/liveAgent/appNames";
import {
  isDeniedWindowsApp,
  isWindowsTerminalApp,
} from "@specweave-studio/shared/liveAgent/protectedApps";
import {
  isLiveAgentShare,
  isWindowsAppId,
  LIVE_AGENT_SHAREABLE_APPS_MAX,
  windowsAppId,
  type LiveAgentPlatform,
  type LiveAgentShareableApp,
} from "@specweave-studio/shared/liveAgent/protocol";
import { isDeniedApp, isDeniedAppName } from "@specweave-studio/shared/liveAgent/safetyRules";

/**
 * Read only the helper's one-line allowlist. No renderer-supplied path reaches the icon reader.
 * `platform` picks the share form the rows must have: macOS by default, Windows app ids and `.exe`
 * paths only for the Windows helper.
 */
export async function shareableApps(
  executable: (signal: AbortSignal) => Promise<string>,
  icon: (path: string) => Promise<string | null>,
  read: (helper: string, signal: AbortSignal) => Promise<string>,
  platform: LiveAgentPlatform = "macos",
): Promise<readonly LiveAgentShareableApp[]> {
  try {
    const signal = AbortSignal.timeout(3000);
    const line = (await read(await executable(signal), signal)).replace(/\r?\n$/, "");
    if (signal.aborted || /[\r\n]/.test(line)) return [];
    const result = JSON.parse(line) as { apps?: unknown };
    if (
      !Array.isArray(result?.apps) ||
      Object.keys(result).length !== 1 ||
      result.apps.length > LIVE_AGENT_SHAREABLE_APPS_MAX
    )
      return [];
    const rows: Omit<LiveAgentShareableApp, "icon">[] = [];
    for (const row of result.apps) {
      if (!row || typeof row !== "object" || Object.hasOwn(row, "kind")) return [];
      const app = { kind: "app", ...row };
      if (!isLiveAgentShare(app, platform) || app.kind !== "app") {
        // On Windows ordinary apps live under C:\Windows (Notepad, Paint) and the shared reader
        // refuses them; that row is left out, the rest stay. macOS keeps all or nothing.
        if (platform === "windows") continue;
        return [];
      }
      const { bundleId, name, path } = app;
      if (!rows.some((item) => item.bundleId === bundleId && item.path === path))
        rows.push({ bundleId, name, path });
    }
    return await Promise.all(
      rows.map(async (app) => ({ ...app, icon: await icon(app.path).catch(() => null) })),
    );
  } catch {
    // Includes a timeout, a malformed line and a helper that predates --agent-apps.
    return [];
  }
}

// ---------------------------------------------------------------------------------------------
// App names on Windows (increment 1954). The Windows helper names an app by its app id
// (`windowsAppId`: the executable's file name in lower case, `-` for any other character), where
// the Mac helper names it by bundle id. Each reader below takes the helper platform and keeps the
// macOS answer unchanged when it is "macos", the default.

/** Code editors that open a folder as a project, by Windows app id. JetBrains IDEs by prefix. */
export const WINDOWS_FOLDER_EDITOR_APP_IDS: ReadonlySet<string> = new Set([
  "code.exe",
  "code---insiders.exe",
  "vscodium.exe",
  "cursor.exe",
  "windsurf.exe",
  "zed.exe",
  "sublime-text.exe",
  "studio64.exe",
]);
const WINDOWS_JETBRAINS =
  /^(?:idea|pycharm|webstorm|goland|rider|clion|phpstorm|rubymine|rustrover|datagrip)(?:64)?\.exe$/;

/** Web browsers, by Windows app id. */
export const WINDOWS_BROWSER_APP_IDS: ReadonlySet<string> = new Set([
  "msedge.exe",
  "chrome.exe",
  "firefox.exe",
  "brave.exe",
  "opera.exe",
  "vivaldi.exe",
  "arc.exe",
  "zen.exe",
  "chromium.exe",
]);

/**
 * The Mac bundle id of the same app, so the spoken names `APP_ALIASES` knows ("VS Code", "Edge",
 * "Word") find the Windows app too. Used only to rank names; the command carries the Windows id.
 */
const WINDOWS_ALIAS_BUNDLE_IDS: Readonly<Record<string, string>> = {
  "code.exe": "com.microsoft.VSCode",
  "code---insiders.exe": "com.microsoft.VSCodeInsiders",
  "vscodium.exe": "com.vscodium",
  "cursor.exe": "com.todesktop.230313mzl4w4u92",
  "windsurf.exe": "com.exafunction.windsurf",
  "sublime-text.exe": "com.sublimetext.4",
  "idea64.exe": "com.jetbrains.intellij",
  "pycharm64.exe": "com.jetbrains.pycharm",
  "webstorm64.exe": "com.jetbrains.WebStorm",
  "studio64.exe": "com.google.android.studio",
  "chrome.exe": "com.google.Chrome",
  "msedge.exe": "com.microsoft.edgemac",
  "firefox.exe": "org.mozilla.firefox",
  "brave.exe": "com.brave.Browser",
  "arc.exe": "company.thebrowser.Browser",
  "winword.exe": "com.microsoft.Word",
  "excel.exe": "com.microsoft.Excel",
  "powerpnt.exe": "com.microsoft.Powerpoint",
  "outlook.exe": "com.microsoft.Outlook",
  "olk.exe": "com.microsoft.Outlook",
  "onenote.exe": "com.microsoft.onenote.mac",
  "ms-teams.exe": "com.microsoft.teams2",
  "zoom.exe": "us.zoom.xos",
  "whatsapp.exe": "net.whatsapp.WhatsApp",
  "telegram.exe": "org.telegram.desktop",
  "discord.exe": "com.hnc.Discord",
  "notion.exe": "notion.id",
  "chatgpt.exe": "com.openai.chat",
  "claude.exe": "com.anthropic.claudefordesktop",
  "photoshop.exe": "com.adobe.Photoshop",
  "1password.exe": "com.1password.1password",
};

/** Windows display names of protected apps whose name is not their executable's. */
const WINDOWS_DENIED_NAMES: ReadonlySet<string> = new Set([
  "command prompt",
  "windows powershell",
  "windows terminal",
  "credential manager",
]);

const lowerId = (id: string) => id.toLowerCase();

/** Two app ids name the same app: case-sensitive on macOS as before, without case on Windows. */
export function sameAppId(a: string, b: string, platform: LiveAgentPlatform = "macos"): boolean {
  return platform === "windows" ? lowerId(a) === lowerId(b) : a === b;
}

/** Whether the app opens a folder as a project ("open X" with it in front opens X there). */
export function isFolderEditorOn(id: string, platform: LiveAgentPlatform = "macos"): boolean {
  if (platform !== "windows") return isFolderEditor(id);
  const app = lowerId(id);
  return WINDOWS_FOLDER_EDITOR_APP_IDS.has(app) || WINDOWS_JETBRAINS.test(app);
}

/** Whether the app is a web browser. */
export function isBrowserOn(id: string, platform: LiveAgentPlatform = "macos"): boolean {
  return platform === "windows"
    ? WINDOWS_BROWSER_APP_IDS.has(lowerId(id))
    : BROWSER_BUNDLE_IDS.has(lowerId(id));
}

/**
 * Whether Persi Jarvis never opens or types in this app: on macOS a denylisted bundle id or a
 * denied name (terminals and Persi by name). On Windows also every id of the shared Windows
 * denylist (password managers, sign-in and consent prompts, Settings, Persi) and every terminal
 * or shell, by id or by the name the app shows.
 */
export function isDeniedEntryOn(
  entry: Pick<AppEntry, "bundleId" | "names">,
  platform: LiveAgentPlatform = "macos",
): boolean {
  if (isDeniedApp(entry.bundleId) || entry.names.some((name) => isDeniedAppName(name))) return true;
  if (platform !== "windows") return false;
  return isDeniedWindowsId(entry.bundleId) || entry.names.some(isDeniedWindowsName);
}

const isDeniedWindowsId = (id: string) => isDeniedWindowsApp(id) || isWindowsTerminalApp(id);

/** A Windows display name that is a protected app's: "PowerShell", "cmd", "Windows Terminal". */
function isDeniedWindowsName(name: string): boolean {
  const spoken = name.trim().replace(/\s+/g, " ").toLowerCase();
  if (WINDOWS_DENIED_NAMES.has(spoken)) return true;
  const asFile = spoken.endsWith(".exe") ? spoken : `${spoken}.exe`;
  const compact = `${compactName(spoken.replace(/\.exe$/, ""))}.exe`;
  return [windowsAppId(asFile), compact].some((id) => id !== null && isDeniedWindowsId(id));
}

/**
 * `matchApp` on the helper's platform. On macOS it is `matchApp` itself. On Windows a name said as
 * an executable ("msedge.exe") finds that app id exactly; otherwise the index is ranked with each
 * known app under its Mac bundle id, so aliases and "the browser" or "the editor" work, and with
 * the executable's own name ("winword") among its names. Results are always the helper's entries.
 */
export function matchAppOn(
  raw: string,
  index: readonly AppEntry[],
  front?: string,
  platform: LiveAgentPlatform = "macos",
): NameMatch<AppEntry> {
  if (platform !== "windows") return matchApp(raw, index, front);
  const said = raw.trim().toLowerCase();
  if (said.endsWith(".exe")) {
    const id = windowsAppId(said);
    const exact = id === null ? undefined : index.find((entry) => lowerId(entry.bundleId) === id);
    if (exact) return { kind: "one", entry: exact, tier: "exact" };
  }
  const taken = new Map<string, number>();
  for (const entry of index) {
    const alias = WINDOWS_ALIAS_BUNDLE_IDS[lowerId(entry.bundleId)];
    if (alias) taken.set(alias, (taken.get(alias) ?? 0) + 1);
  }
  const original = new Map<AppEntry, AppEntry>();
  let frontAs = front;
  const ranked = index.map((entry) => {
    const id = lowerId(entry.bundleId);
    const alias = WINDOWS_ALIAS_BUNDLE_IDS[id];
    // Two installs that share a Mac id keep their own ids: the alias would pick one at random.
    const bundleId = alias && taken.get(alias) === 1 ? alias : entry.bundleId;
    const stem = isWindowsAppId(id) ? id.slice(0, -".exe".length) : "";
    const names =
      stem && !entry.names.some((name) => compactName(name) === compactName(stem))
        ? [...entry.names, stem]
        : entry.names;
    const proxy: AppEntry = { ...entry, bundleId, names };
    original.set(proxy, entry);
    if (front !== undefined && lowerId(front) === id) frontAs = bundleId;
    return proxy;
  });
  const back = (entry: AppEntry) => original.get(entry) ?? entry;
  const generic = genericKind(raw);
  // "The editor", "my browser": a name may still answer first, as on macOS, but the kind is read
  // from the Windows lists, so an editor or browser with no Mac alias (Rider, Zed, Vivaldi) counts.
  // The shared kind lists never see a Windows app id, so `matchApp` here answers by name alone.
  const match =
    generic === null
      ? matchApp(raw, ranked, frontAs)
      : orKind(
          matchApp(
            raw,
            ranked.map((proxy) => {
              const neutral: AppEntry = { ...proxy, bundleId: back(proxy).bundleId };
              original.set(neutral, back(proxy));
              return neutral;
            }),
          ),
          () => windowsByKind(generic, index, front),
        );
  switch (match.kind) {
    case "one":
      return { ...match, entry: back(match.entry) };
    case "choose":
      return { ...match, entries: match.entries.map(back) };
    case "none":
      return { ...match, nearest: match.nearest.map(back) };
  }
}

const orKind = (
  byName: NameMatch<AppEntry>,
  byKind: () => NameMatch<AppEntry>,
): NameMatch<AppEntry> => (byName.kind === "none" ? byKind() : byName);

/**
 * `matchApp`'s "the browser" and "the editor" with the Windows lists: the one in front, else the
 * one running, else the one installed, asking when several fit. Same order and limit as macOS.
 */
function windowsByKind(
  kind: "browser" | "editor",
  index: readonly AppEntry[],
  front: string | undefined,
): NameMatch<AppEntry> {
  const fits = index
    .map((entry, i) => ({ entry, order: appRank(entry) * 1_000_000 + i }))
    .filter(
      ({ entry }) =>
        entry.names.length > 0 &&
        (kind === "browser"
          ? isBrowserOn(entry.bundleId, "windows")
          : isFolderEditorOn(entry.bundleId, "windows")),
    )
    .sort((a, b) => a.order - b.order)
    .map(({ entry }) => entry);
  const inFront =
    front === undefined
      ? undefined
      : fits.find((entry) => sameAppId(entry.bundleId, front, "windows"));
  if (inFront) return { kind: "one", entry: inFront, tier: "alias" };
  const running = fits.filter((entry) => entry.running);
  const pool = running.length > 0 ? running : fits;
  if (pool.length === 0) return { kind: "none", nearest: [] };
  if (pool.length === 1) return { kind: "one", entry: pool[0]!, tier: "alias" };
  return { kind: "choose", entries: pool.slice(0, LIVE_AGENT_MAX_CHOICES), tier: "alias" };
}

/** Words for the person: "this PC" where the Mac copy says "this Mac". */
export function onThisMachine(text: string, platform: LiveAgentPlatform = "macos"): string {
  return platform === "windows" ? text.replace(/\b([Tt]his) Mac\b/g, "$1 PC") : text;
}
