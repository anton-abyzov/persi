import type { AppEntry, FolderEntry } from "@specweave-studio/shared/liveAgent/appNames";
import { parseFileRequest } from "@specweave-studio/shared/liveAgent/openFiles";
import { parseOpenRequest } from "@specweave-studio/shared/liveAgent/openRequests";
import { liveAgentAvailableOn } from "@specweave-studio/shared/liveAgent/protocol";
import { describe, expect, it } from "vite-plus/test";

import { isDeniedEntryOn, isFolderEditorOn, matchAppOn, shareableApps } from "./liveAgentApps.ts";
import {
  resolveFileAnswer,
  resolveFileOpen,
  type FileKind,
  type FileLookup,
} from "./liveAgentFiles.ts";
import {
  answerChoice,
  folderQuery,
  helperPath,
  knownFolderEntries,
  resolveOpen,
  withAnswer,
  type OpenLookup,
} from "./liveAgentOpen.ts";

/** A synthetic Mac: no real person's apps, projects or folders. */
const APPS = [
  { bundleId: "com.apple.Safari", names: ["Safari"], running: true },
  { bundleId: "com.microsoft.VSCode", names: ["Visual Studio Code", "Code"], running: true },
  {
    bundleId: "com.microsoft.VSCodeInsiders",
    names: ["Visual Studio Code - Insiders"],
    running: false,
  },
  { bundleId: "com.todesktop.230313mzl4w4u92", names: ["Cursor"], running: false },
  { bundleId: "com.apple.dt.Xcode", names: ["Xcode"], running: false },
  { bundleId: "com.apple.finder", names: ["Finder"], running: true },
  { bundleId: "com.apple.Terminal", names: ["Terminal"], running: false },
  { bundleId: "us.zoom.xos", names: ["zoom.us"], running: false },
];
const PROJECTS = [
  { name: "Billing", path: "/Users/someone/code/billing" },
  { name: "Billing API", path: "/Users/someone/code/billing-api" },
  { name: "Website", path: "/Users/someone/code/website" },
  { name: "Hidden", path: "/Users/someone/.hidden" },
];

function lookup(over: Partial<OpenLookup> = {}): OpenLookup & { asked: string[] } {
  const asked: string[] = [];
  return {
    asked,
    front: "com.apple.Safari",
    folderOpen: true,
    apps: async () => APPS,
    projects: async () => PROJECTS,
    folders: async (query) => {
      asked.push(query);
      return [{ name: "Invoices", path: "/Users/someone/Documents/Invoices" }];
    },
    ...over,
  };
}

async function plan(text: string, over: Partial<OpenLookup> = {}) {
  const request = parseOpenRequest(text);
  if (!request) return null;
  return resolveOpen(request, text, lookup(over));
}

describe("resolveOpen", () => {
  it("leaves an explicit Google Calendar request to the site path", async () => {
    const apps = async () => [{ bundleId: "com.apple.iCal", names: ["Calendar"], running: false }];
    expect(await plan("Open Google Calendar", { apps })).toMatchObject({ kind: "pass" });
  });

  it.each([
    "open the website project in VS Code",
    "open website in vs code",
    "open my website repo in Visual Studio Code",
    "open the website folder in code",
    "can you open the website project in VSCode please",
    "launch VS Code and open the website project",
    "open VS Code then the website repo",
  ])("opens a project in the editor named: %s", async (text) => {
    expect(await plan(text)).toMatchObject({
      kind: "run",
      steps: [
        {
          command: {
            verb: "openFolder",
            path: "/Users/someone/code/website",
            app: "com.microsoft.VSCode",
          },
          canonical: 'open folder "website" "Visual Studio Code"',
          denied: false,
        },
      ],
      resolved: { kind: "folder" },
    });
  });

  it("opens a project in the editor in front, else in Finder", async () => {
    const inEditor = await plan("open the website project", { front: "com.microsoft.VSCode" });
    expect(inEditor).toMatchObject({
      kind: "run",
      steps: [{ command: { verb: "openFolder", app: "com.microsoft.VSCode" } }],
    });
    const inFinder = await plan("open the website project");
    expect(inFinder).toMatchObject({
      kind: "run",
      steps: [{ command: { verb: "openFolder", app: null }, canonical: 'open folder "website"' }],
    });
  });

  it("asks about two projects that fit, and opens the one the answer names", async () => {
    const asked = await plan("open the billing project in Cursor");
    // "Billing" is exact: one winner, no question.
    expect(asked).toMatchObject({
      kind: "run",
      steps: [{ command: { path: "/Users/someone/code/billing" } }],
    });
    const request = parseOpenRequest("open the bill project in Cursor")!;
    const tie = await resolveOpen(request, "open the bill project in Cursor", lookup());
    expect(tie).toMatchObject({
      kind: "ask",
      end: "ambiguous",
      text: "I found Billing and Billing API. Which one?",
    });
    if (tie.kind !== "ask" || !tie.choice) throw new Error("no question");
    const choice = { ...tie.choice, at: 0 };
    for (const [answer, path] of [
      ["the second one", "/Users/someone/code/billing-api"],
      ["billing api", "/Users/someone/code/billing-api"],
      ["the first", "/Users/someone/code/billing"],
    ] as const) {
      const entry = answerChoice(answer, choice);
      expect(entry, answer).not.toBeNull();
      const again = await resolveOpen(
        choice.request,
        choice.text,
        lookup(),
        withAnswer(choice, entry!),
      );
      expect(again, answer).toMatchObject({
        kind: "run",
        steps: [{ command: { verb: "openFolder", path, app: "com.todesktop.230313mzl4w4u92" } }],
      });
    }
    expect(answerChoice("scroll down", choice)).toBeNull();
    expect(answerChoice("the fifth one", choice)).toBeNull();
  });

  it("searches folders on disk only when no project matches, by one word", async () => {
    const look = lookup();
    const request = parseOpenRequest("open the invoices folder")!;
    expect(await resolveOpen(request, "open the invoices folder", look)).toMatchObject({
      kind: "run",
      steps: [{ command: { path: "/Users/someone/Documents/Invoices", app: null } }],
    });
    expect(look.asked).toEqual(["invoices"]);
    expect(folderQuery("the billing api project")).toBe("billing");
    expect(folderQuery("x")).toBeNull();
  });

  it("never offers a hidden folder, a package or a path from the words", async () => {
    expect(await plan("open the hidden project")).toMatchObject({ kind: "ask", end: "not_found" });
    const bad = await plan("open the stuff folder", {
      folders: async () => [{ name: "Stuff.app", path: "/Applications/Stuff.app" }],
    });
    expect(bad).toMatchObject({ kind: "ask", end: "not_found" });
  });

  it("marks a terminal or a denied app, which the loop refuses", async () => {
    expect(await plan("open the website project in Terminal")).toMatchObject({
      kind: "run",
      steps: [{ denied: true }],
    });
  });

  it("leaves to the planner what it cannot settle", async () => {
    // A site, an app opened another way, an unknown name after switch to, no index, no folders.
    expect(await plan("open LinkedIn")).toEqual({ kind: "pass", resolved: { kind: "none" } });
    expect(await plan("open Zoom in Safari")).toEqual({ kind: "pass" });
    expect(await plan("switch to the plan")).toEqual({ kind: "pass", resolved: { kind: "none" } });
    expect(await plan("open VS Code", { apps: async () => null })).toEqual({ kind: "pass" });
    expect(await plan("open the website project", { folderOpen: false })).toEqual({ kind: "pass" });
  });

  it("prefers a named site to an app that only resembles the name (t80 replay)", async () => {
    const google = [
      ...APPS,
      { bundleId: "com.google.Chrome", names: ["Google Chrome"], running: false },
      { bundleId: "com.google.drivefs", names: ["Google Drive"], running: false },
    ];
    // "Open Google" tied Chrome and Drive by words: it is google.com.
    expect(await plan("Open Google.", { apps: async () => google })).toEqual({
      kind: "pass",
      resolved: { kind: "none" },
    });
    // An app's own name still wins over its site.
    expect(await plan("Open Google Chrome.", { apps: async () => google })).toMatchObject({
      kind: "run",
      steps: [{ command: { verb: "open", name: "com.google.Chrome" } }],
    });
  });

  it("never answers a page on the web with no such app", async () => {
    const pass = { kind: "pass", resolved: { kind: "none" } };
    const mac = [
      ...APPS,
      { bundleId: "com.apple.iWork.Pages", names: ["Pages"], running: false },
      { bundleId: "com.apple.MobileSMS", names: ["Messages"], running: false },
    ];
    const apps = async () => mac;
    // A known site with a page word the site grammar reads: the site.
    expect(await plan("open LinkedIn web page", { apps })).toEqual(pass);
    // Speech splits the name: never the folder "linked" opened in Pages, nor a question.
    const projects = async () => [{ name: "Linked", path: "/Users/someone/code/linked" }];
    expect(await plan("open linked in page", { apps, projects })).toEqual(pass);
    // A place at the site, split the same way, is never that folder opened in Messages.
    expect(await plan("open linked in messages", { apps, projects })).toEqual(pass);
    // A folder of another name opens in Pages as before.
    expect(await plan("open billing in Pages", { apps })).toMatchObject({
      kind: "run",
      steps: [{ command: { verb: "openFolder", app: "com.apple.iWork.Pages" } }],
    });
    // A page that is no known site, and a place at one, go to the planner, which can see.
    expect(await plan("open Lincoln page", { apps })).toEqual(pass);
    expect(await plan("open LinkedIn profile", { apps })).toEqual(pass);
    // A name with no web word is still an app this Mac lacks, answered at once.
    expect(await plan("open Lincoln", { apps })).toMatchObject({ kind: "ask", end: "not_found" });
    expect(await plan("open Google Earth", { apps })).toMatchObject({ kind: "ask" });
  });

  it("passes Persi GitHub repo requests to the site path while keeping local Persi repo opens", async () => {
    const pass = { kind: "pass", resolved: { kind: "none" } };
    const projects = async () => [
      ...PROJECTS,
      { name: "Persi", path: "/Users/someone/code/persi" },
      { name: "Releases", path: "/Users/someone/code/releases" },
    ];
    expect(await plan("Open Persi GitHub repo", { projects })).toEqual(pass);
    expect(await plan("Open the Persi repo on GitHub", { projects })).toEqual(pass);
    expect(await plan("Open Persi GitHub repo in Chrome", { projects })).toEqual(pass);
    expect(await plan("Open the Persi repo", { projects })).toMatchObject({
      kind: "run",
      steps: [{ command: { verb: "openFolder", path: "/Users/someone/code/persi", app: null } }],
    });
    expect(await plan("Open the releases folder", { projects })).toMatchObject({
      kind: "run",
      steps: [{ command: { verb: "openFolder", path: "/Users/someone/code/releases", app: null } }],
    });
    const literalProject = async () => [
      ...PROJECTS,
      { name: "Persi GitHub", path: "/Users/someone/code/persi-github" },
    ];
    expect(await plan("Open Persi GitHub repo", { projects: literalProject })).toMatchObject({
      kind: "run",
      steps: [
        { command: { verb: "openFolder", path: "/Users/someone/code/persi-github", app: null } },
      ],
    });
  });
});

it("overlaps index reads on a fast launch and keeps disk search lazy", async () => {
  let release!: (apps: typeof APPS) => void;
  const pending = new Promise<typeof APPS>((done) => {
    release = done;
  });
  const started: string[] = [];
  const result = plan("quickly open the website project in VS Code", {
    apps: () => {
      started.push("apps");
      return pending;
    },
    projects: async () => {
      started.push("projects");
      return PROJECTS;
    },
    folders: async () => {
      throw new Error("unexpected folder scan");
    },
  });
  expect(started).toEqual(["apps", "projects"]);
  release(APPS);
  expect(await result).toMatchObject({
    kind: "run",
    steps: [{ command: { verb: "openFolder", path: "/Users/someone/code/website" } }],
  });
});

// ---------------------------------------------------------------------------------------------
// Windows (increment 1954). The helper platform comes from the lookup; the build switch stays
// off, so these cases set the platform the way the desktop will once `liveAgentAvailableOn`
// opens the Windows path. Every Mac case above runs with no platform and is unchanged.

/** A synthetic PC: no real person's apps, projects or folders. */
const WIN_HOME = "C:\\Users\\someone";
const WIN_APPS: AppEntry[] = [
  { bundleId: "msedge.exe", names: ["Microsoft Edge"], running: true },
  { bundleId: "code.exe", names: ["Visual Studio Code"], running: true },
  { bundleId: "code---insiders.exe", names: ["Visual Studio Code - Insiders"], running: false },
  { bundleId: "cursor.exe", names: ["Cursor"], running: false },
  { bundleId: "explorer.exe", names: ["File Explorer"], running: true },
  { bundleId: "winword.exe", names: ["Word"], running: false },
  { bundleId: "windowsterminal.exe", names: ["Terminal"], running: false },
  { bundleId: "powershell.exe", names: ["Windows PowerShell"], running: false },
  { bundleId: "cmd.exe", names: ["Command Prompt"], running: false },
  { bundleId: "1password.exe", names: ["1Password"], running: false },
  { bundleId: "keepassxc.exe", names: ["KeePassXC"], running: false },
  { bundleId: "consent.exe", names: ["Consent UI"], running: false },
  { bundleId: "persi.exe", names: ["Persi"], running: true },
  { bundleId: "systemsettings.exe", names: ["Settings"], running: false },
];
const WIN_PROJECTS = [
  { name: "Billing", path: `${WIN_HOME}\\code\\billing` },
  // Written with forward slashes: read as the same drive path with backslashes.
  { name: "Billing API", path: "C:/Users/someone/code/billing-api" },
  { name: "Website", path: "D:\\work\\website" },
  { name: "Tools", path: "C:\\Program Files\\Tools" },
  { name: "System", path: "C:\\Windows\\System32" },
  { name: "Shared", path: "\\\\server\\share\\shared" },
  { name: "Device", path: "\\\\?\\C:\\Users\\someone\\device" },
  { name: "Unix", path: "/Users/someone/code/unix" },
];

function winLookup(over: Partial<OpenLookup> = {}): OpenLookup & { asked: string[] } {
  return lookup({
    platform: "windows",
    home: WIN_HOME,
    front: "msedge.exe",
    apps: async () => WIN_APPS,
    projects: async () => WIN_PROJECTS,
    folders: async () => [],
    ...over,
  });
}

async function winPlan(text: string, over: Partial<OpenLookup> = {}) {
  const request = parseOpenRequest(text);
  if (!request) throw new Error(`not an open request: ${text}`);
  return resolveOpen(request, text, winLookup(over));
}

describe("resolveOpen on Windows", () => {
  it("is reached only behind the switch: the build constant stays off", () => {
    expect(liveAgentAvailableOn("win32")).toBe(false);
    expect(liveAgentAvailableOn("win32", true)).toBe(true);
    expect(liveAgentAvailableOn("darwin")).toBe(true);
  });

  it.each([
    ["open Microsoft Edge", "msedge.exe", "exact"],
    ["open Edge", "msedge.exe", "alias"],
    ["open VS Code", "code.exe", "alias"],
    ["open msedge.exe", "msedge.exe", "exact"],
    ["open MSEdge.EXE", "msedge.exe", "exact"],
    ["open winword", "winword.exe", "exact"],
    ["open Word", "winword.exe", "exact"],
  ])("names an app by its Windows app id: %s", async (text, id, tier) => {
    expect(await winPlan(text)).toMatchObject({
      kind: "run",
      steps: [{ command: { verb: "open", name: id }, denied: false }],
      resolved: { kind: "app", tier },
    });
  });

  it("opens a project in the editor named or in front, else in File Explorer", async () => {
    expect(await winPlan("open the website project in VS Code")).toMatchObject({
      kind: "run",
      steps: [
        {
          command: { verb: "openFolder", path: "D:\\work\\website", app: "code.exe" },
          canonical: 'open folder "website" "Visual Studio Code"',
          denied: false,
        },
      ],
      resolved: { kind: "folder" },
    });
    expect(await winPlan("open the website project", { front: "Code.exe" })).toMatchObject({
      kind: "run",
      steps: [{ command: { verb: "openFolder", app: "code.exe" } }],
    });
    expect(await winPlan("open the billing project")).toMatchObject({
      kind: "run",
      steps: [
        {
          command: { verb: "openFolder", path: `${WIN_HOME}\\code\\billing`, app: null },
          canonical: 'open folder "billing"',
          label: "File Explorer",
        },
      ],
    });
    // "Open VS Code and the website project": one step, the folder in that app.
    expect(await winPlan("launch VS Code and open the website project")).toMatchObject({
      kind: "run",
      steps: [{ command: { verb: "openFolder", app: "code.exe" } }],
    });
  });

  it("reads a drive path written with forward slashes as backslashes", async () => {
    expect(await winPlan("open the billing api project")).toMatchObject({
      kind: "run",
      steps: [{ command: { path: `${WIN_HOME}\\code\\billing-api` } }],
    });
    expect(helperPath("C:/Users/someone/x", "windows")).toBe("C:\\Users\\someone\\x");
    expect(helperPath("C:/Users/someone/x")).toBe("C:/Users/someone/x");
    expect(helperPath("//server/share", "windows")).toBe("//server/share");
  });

  it.each(["tools", "system", "shared", "device", "unix"])(
    "never opens a system root, Program Files, a UNC, device or Mac path: %s",
    async (name) => {
      expect(await winPlan(`open the ${name} project`)).toMatchObject({
        kind: "ask",
        end: "not_found",
      });
    },
  );

  it("never offers a folder search result outside the Windows path form", async () => {
    const folders = async () => [
      { name: "Temp", path: "C:\\Windows\\Temp" },
      { name: "Temp", path: "\\\\server\\share\\Temp" },
      { name: "Temp", path: `${WIN_HOME}\\AppData\\Local\\Temp` },
      { name: "Temp", path: "C:\\ProgramData\\Temp" },
    ];
    expect(await winPlan("open the temp folder", { folders })).toMatchObject({
      kind: "ask",
      end: "not_found",
    });
    const found = await winPlan("open the invoices folder", {
      folders: async () => [{ name: "Invoices", path: `${WIN_HOME}\\Documents\\Invoices` }],
    });
    expect(found).toMatchObject({
      kind: "run",
      steps: [{ command: { path: `${WIN_HOME}\\Documents\\Invoices`, app: null } }],
    });
  });

  it("opens Desktop, Documents, Downloads and Pictures under the profile", async () => {
    for (const [text, folder] of [
      ["open my downloads folder", "Downloads"],
      ["open the Documents folder", "Documents"],
      ["open my desktop folder", "Desktop"],
      ["open the pictures folder", "Pictures"],
    ] as const) {
      expect(await winPlan(text), text).toMatchObject({
        kind: "run",
        steps: [{ command: { verb: "openFolder", path: `${WIN_HOME}\\${folder}`, app: null } }],
      });
    }
    // A profile moved to OneDrive: the helper's own result wins, with no question.
    const moved = await winPlan("open my documents folder", {
      folders: async () => [{ name: "Documents", path: `${WIN_HOME}\\OneDrive\\Documents` }],
    });
    expect(moved).toMatchObject({
      kind: "run",
      steps: [{ command: { path: `${WIN_HOME}\\OneDrive\\Documents` } }],
    });
    const business = await winPlan("open my documents folder", {
      folders: async () => [
        { name: "Documents", path: `${WIN_HOME}\\OneDrive - Contoso\\Documents` },
      ],
    });
    expect(business).toMatchObject({
      kind: "run",
      steps: [{ command: { path: `${WIN_HOME}\\OneDrive - Contoso\\Documents` } }],
    });
    // A folder of that name inside a project is no known folder: the profile's is offered too.
    const nested = await winPlan("open my downloads folder", {
      folders: async () => [{ name: "Downloads", path: `${WIN_HOME}\\code\\site\\Downloads` }],
    });
    expect(nested).toMatchObject({ kind: "ask", end: "ambiguous" });
    if (nested.kind !== "ask" || !nested.choice) throw new Error("expected a question");
    expect(nested.choice.entries.map((entry) => (entry as FolderEntry).id).sort()).toEqual([
      `${WIN_HOME}\\Downloads`,
      `${WIN_HOME}\\code\\site\\Downloads`,
    ]);
    // Only the four names, only on Windows, only with a profile in the drive path form.
    expect(knownFolderEntries("music", WIN_HOME, [], "windows")).toEqual([]);
    expect(knownFolderEntries("downloads", WIN_HOME, [])).toEqual([]);
    expect(knownFolderEntries("downloads", "\\\\server\\home", [], "windows")).toEqual([]);
    expect(knownFolderEntries("downloads", undefined, [], "windows")).toEqual([]);
    expect(await plan("open my downloads folder", { folders: async () => [] })).toMatchObject({
      kind: "ask",
      end: "not_found",
    });
  });

  it.each([
    "open Terminal",
    "open Windows PowerShell",
    "open Command Prompt",
    "open cmd.exe",
    "open 1Password",
    "open KeePassXC",
    "open consent.exe",
    "open Persi",
  ])("marks a protected Windows app, which the loop refuses: %s", async (text) => {
    expect(await winPlan(text)).toMatchObject({ kind: "run", steps: [{ denied: true }] });
  });

  it.each([
    ["open Shell Host", "windowsterminal.exe"],
    ["open Workbench", "persi.exe"],
    ["open Lock screen", "lockapp.exe"],
    ["open Sign in", "logonui.exe"],
    ["open Vault", "1password.exe"],
  ])("marks a protected Windows app by its id alone: %s", async (text, id) => {
    // Names the Mac rule does not know: only the Windows denylist refuses these.
    const apps = async () => [
      { bundleId: id, names: [text.slice("open ".length)], running: false },
      ...WIN_APPS.filter((app) => app.bundleId !== id),
    ];
    expect(await winPlan(text, { apps })).toMatchObject({
      kind: "run",
      steps: [{ command: { verb: "open", name: id }, denied: true }],
    });
  });

  it("finds the editor or browser in front, running or installed by the Windows lists", async () => {
    const rider = { bundleId: "rider64.exe", names: ["Rider"], running: true };
    const zed = { bundleId: "zed.exe", names: ["Zed"], running: false };
    const vivaldi = { bundleId: "vivaldi.exe", names: ["Vivaldi"], running: false };
    const apps = [...WIN_APPS, rider, zed];
    expect(matchAppOn("the editor", apps, "Rider64.exe", "windows")).toMatchObject({
      kind: "one",
      entry: { bundleId: "rider64.exe" },
    });
    expect(matchAppOn("my editor", apps, "zed.exe", "windows")).toMatchObject({
      kind: "one",
      entry: { bundleId: "zed.exe" },
    });
    // Nothing of the kind in front: the running ones, here VS Code and Rider, are asked between.
    expect(matchAppOn("the editor", apps, "msedge.exe", "windows")).toMatchObject({
      kind: "choose",
      entries: [{ bundleId: "code.exe" }, { bundleId: "rider64.exe" }],
    });
    expect(matchAppOn("the browser", [vivaldi], undefined, "windows")).toMatchObject({
      kind: "one",
      entry: { bundleId: "vivaldi.exe" },
    });
    expect(await winPlan("open the browser", { apps: async () => [vivaldi] })).toMatchObject({
      kind: "run",
      steps: [{ command: { verb: "open", name: "vivaldi.exe" } }],
    });
    expect(
      await winPlan("open the billing project in my editor", {
        apps: async () => apps,
        front: "zed.exe",
      }),
    ).toMatchObject({ kind: "run", steps: [{ command: { verb: "openFolder", app: "zed.exe" } }] });
    // A terminal is never "the editor".
    expect(
      matchAppOn("the editor", [WIN_APPS[6]!, WIN_APPS[7]!], "windowsterminal.exe", "windows"),
    ).toMatchObject({ kind: "none" });
  });

  it("marks a project opened in a terminal or shell", async () => {
    expect(await winPlan("open the website project in Windows PowerShell")).toMatchObject({
      kind: "run",
      steps: [{ command: { verb: "openFolder" }, denied: true }],
    });
  });

  it("reads protected names and ids from the shared Windows denylist, never on macOS", () => {
    const denied = (bundleId: string, name: string) =>
      isDeniedEntryOn({ bundleId, names: [name] }, "windows");
    for (const id of [
      "windowsterminal.exe",
      "wt.exe",
      "pwsh.exe",
      "wsl.exe",
      "bash.exe",
      "lockapp.exe",
      "logonui.exe",
      "credentialuibroker.exe",
      "bitwarden.exe",
      "persi--nightly-.exe",
      "specwithcode.exe",
      "persi-live-control.exe",
      "systemsettings.exe",
    ])
      expect(denied(id, "Something"), id).toBe(true);
    for (const name of ["Windows Terminal", "PowerShell", "pwsh", "cmd", "Persi (Nightly)"])
      expect(denied("shortcut.exe", name), name).toBe(true);
    expect(denied("msedge.exe", "Microsoft Edge")).toBe(false);
    expect(denied("notepad.exe", "Notepad")).toBe(false);
    // The Mac reading of the same entries is the Mac rule alone.
    expect(isDeniedEntryOn({ bundleId: "windowsterminal.exe", names: ["Windows Terminal"] })).toBe(
      false,
    );
    expect(isDeniedEntryOn({ bundleId: "com.apple.Terminal", names: ["Terminal"] })).toBe(true);
  });

  it("says PC where the Mac copy says Mac", async () => {
    expect(await winPlan("open Slack")).toEqual({
      kind: "pass",
      resolved: { kind: "none" },
      missing: "Slack isn't on this PC, so I opened it in the browser.",
    });
    const none = await winPlan("open the browser", { apps: async () => [] });
    expect(none).toMatchObject({ kind: "ask", end: "not_found" });
    if (none.kind !== "ask") throw new Error("expected an answer");
    expect(none.text).toContain("this PC");
    expect(none.text).not.toContain("Mac");
  });

  it("asks about two apps and takes the answer by name or place", async () => {
    const request = parseOpenRequest("open Visual Studio")!;
    const tie = await resolveOpen(request, "open Visual Studio", winLookup());
    expect(tie).toMatchObject({ kind: "ask", end: "ambiguous" });
    if (tie.kind !== "ask" || !tie.choice) throw new Error("expected a question");
    const choice = { ...tie.choice, at: 0 };
    expect(answerChoice("VS Code", choice, "windows")).toMatchObject({ bundleId: "code.exe" });
    expect(answerChoice("the second one", choice, "windows")).toMatchObject({
      bundleId: "code---insiders.exe",
    });
    const again = await resolveOpen(
      choice.request,
      choice.text,
      winLookup(),
      withAnswer(choice, answerChoice("insiders", choice, "windows")!),
    );
    expect(again).toMatchObject({
      kind: "run",
      steps: [{ command: { verb: "open", name: "code---insiders.exe" } }],
    });
  });

  it("keeps the Mac readings of Windows-shaped names", () => {
    expect(isFolderEditorOn("code.exe")).toBe(false);
    expect(isFolderEditorOn("code.exe", "windows")).toBe(true);
    expect(isFolderEditorOn("PyCharm64.exe", "windows")).toBe(true);
    expect(isFolderEditorOn("com.microsoft.VSCode", "windows")).toBe(false);
    expect(matchAppOn("msedge.exe", WIN_APPS, undefined, "windows")).toMatchObject({
      kind: "one",
      entry: { bundleId: "msedge.exe" },
    });
  });
});

describe("resolveFileOpen on Windows", () => {
  const ROOT = `${WIN_HOME}\\code\\billing`;
  const CODE = { bundleId: "code.exe", name: "Visual Studio Code" };

  function winFiles(
    files: Record<string, FileKind>,
    over: Partial<FileLookup> = {},
  ): FileLookup & { asked: string[] } {
    const asked: string[] = [];
    return {
      asked,
      platform: "windows",
      front: CODE,
      title: "main.py - billing - Visual Studio Code",
      document: null,
      home: WIN_HOME,
      fileOpen: true,
      apps: async () => WIN_APPS,
      projects: async () => WIN_PROJECTS,
      fs: {
        kind: async (path) => {
          asked.push(path);
          return files[path] ?? null;
        },
        read: async () => null,
      },
      ...over,
    };
  }

  async function filePlan(text: string, look: FileLookup) {
    const request = parseFileRequest(text);
    if (!request) throw new Error(`not a file request: ${text}`);
    return resolveFileOpen(request, look);
  }

  it("opens a named file of the project in front with backslash paths", async () => {
    const look = winFiles({ [`${ROOT}\\src`]: "directory", [`${ROOT}\\src\\main.py`]: "file" });
    expect(await filePlan("open main.py", look)).toEqual({
      kind: "run",
      step: {
        command: { verb: "openFile", path: `${ROOT}\\src\\main.py`, app: "code.exe" },
        canonical: 'open file "main.py" "Visual Studio Code"',
        denied: false,
        label: "Visual Studio Code",
      },
      resolved: { kind: "file" },
    });
    expect(look.asked.every((path) => !path.includes("/"))).toBe(true);
  });

  it("finds the document's project without regard to case, never above the profile", async () => {
    const files = {
      [`${WIN_HOME.toLowerCase()}\\code\\billing\\.git`]: "directory",
      [`${WIN_HOME.toLowerCase()}\\code\\billing\\app.py`]: "file",
    } as const;
    const look = winFiles(files, {
      title: null,
      document: `${WIN_HOME.toLowerCase()}\\code\\billing\\notes.md`,
    });
    expect(await filePlan("open app.py", look)).toMatchObject({
      kind: "run",
      step: {
        command: { path: `${WIN_HOME.toLowerCase()}\\code\\billing\\app.py`, app: "code.exe" },
      },
    });
    // A document outside the profile, or on a share, names no project.
    for (const document of ["E:\\elsewhere\\billing\\notes.md", "\\\\server\\share\\notes.md"]) {
      const outside = winFiles(files, { title: null, document });
      expect(await filePlan("open app.py", outside), document).toMatchObject({ kind: "ask" });
    }
  });

  it("checks the answer to a tie again against the same project, case aside", async () => {
    const files = { [`${ROOT}\\main.py`]: "file", [`${ROOT}\\app.py`]: "file" } as const;
    const tie = await filePlan("open the main file", winFiles(files));
    if (tie.kind !== "ask" || !tie.choice) throw new Error("expected a question");
    const choice = { ...tie.choice, at: 0 };
    const answer = answerChoice("app dot py", choice, "windows") as FolderEntry;
    expect(answer).toMatchObject({ id: "app.py" });
    const same = await resolveFileAnswer(
      { file: { ...choice.file, root: ROOT.toUpperCase() } },
      answer,
      winFiles(files),
    );
    expect(same).toMatchObject({ kind: "run", step: { command: { path: `${ROOT}\\app.py` } } });
  });

  it("leaves a browser in front to the usual grammar and says PC when files cannot open", async () => {
    const browser = winFiles({}, { front: { bundleId: "msedge.exe", name: "Microsoft Edge" } });
    expect(await filePlan("open docs.rs", browser)).toEqual({ kind: "pass" });
    const unavailable = await filePlan("open main.py", winFiles({}, { fileOpen: false }));
    expect(unavailable).toMatchObject({
      kind: "ask",
      text: "This PC can't open files by name yet.",
    });
  });
});

describe("shareableApps on Windows", () => {
  const edge = {
    bundleId: "msedge.exe",
    name: "Microsoft Edge",
    path: "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
  };
  const read = (apps: unknown[], platform?: "windows") =>
    shareableApps(
      async () => "helper",
      async () => null,
      async () => JSON.stringify({ apps }),
      platform,
    );

  it("takes Windows rows only from the Windows helper, and never a protected app", async () => {
    expect(await read([edge], "windows")).toEqual([{ ...edge, icon: null }]);
    expect(await read([edge])).toEqual([]);
    // A refused row is left out on Windows and the rest stay; macOS keeps all or nothing.
    for (const bad of [
      { ...edge, bundleId: "1password.exe", path: "C:\\Program Files\\1Password\\1password.exe" },
      { ...edge, path: "C:\\Windows\\System32\\msedge.exe" },
      { ...edge, path: "\\\\server\\share\\msedge.exe" },
      { bundleId: "notepad.exe", name: "Notepad", path: "C:\\Windows\\System32\\notepad.exe" },
    ])
      expect(await read([edge, bad], "windows"), bad.path).toEqual([{ ...edge, icon: null }]);
  });
});
