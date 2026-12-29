// @effect-diagnostics nodeBuiltinImport:off -- This guard reads the repository's tracked files from disk with git ls-files.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeURL from "node:url";
import { describe, expect, it } from "vite-plus/test";
import {
  ASSISTANT_SETTINGS,
  labelsIn,
  missingCommands,
  missingSettingsNames,
  missingSettingsPlaces,
  normalizeLibraryText,
  type LibraryFeature,
  type SettingsPlaces,
} from "./libraryLint.ts";
import { LIVE_AGENT_NAME } from "./liveAgent/names.ts";
import { SETTINGS_MENU } from "./settingsMenu.ts";

const REPO_ROOT = NodeURL.fileURLToPath(new URL("../../../", import.meta.url));
const read = (file: string) => NodeFS.readFileSync(`${REPO_ROOT}${file}`, "utf8");

/** Where the names a person sees come from. Tests and translations would keep an old name alive. */
const APP_SOURCE = /^(?:apps\/(?:web|desktop)|packages\/[^/]+)\/src\/.*\.tsx?$/;
const NOT_APP_TEXT =
  /\.test\.tsx?$|\/_generated\/|\/i18n\/(?:phrases|messages\/(?!en\.ts))|packages\/shared\/src\/(?:settingsMenu(?:Lint)?|libraryLint)/;

/**
 * Sections people reach without naming the tab they are on: "Settings >
 * Machines > Your phone" is on the Machines tab. Add a section here when an
 * entry needs one; a tab never belongs here.
 */
const SECTIONS_WITHOUT_TAB: Readonly<Record<string, readonly string[]>> = {
  Machines: [
    "Add a device or machine",
    "Advanced",
    "Cloud environments",
    "Devices that can use this machine",
    "Let another of your machines run work here",
    "Load balancing",
    "Moving work between machines",
    "Other machines",
    "Rename",
    "This machine",
    "Update",
    "Who can run work here",
    "Your phone",
  ],
  "Project settings": ["Archive project"],
};

const readProjectSettings = () =>
  read("apps/web/src/components/studio/projectSettingsSearch.logic.ts");

/**
 * The tabs an ordinary project shows, and those of the personal assistant's own
 * project. The two lists differ, so a label alone does not prove that either
 * still has the tab.
 */
function projectSettingsTabs(source: string) {
  const record = /PROJECT_SETTINGS_TAB_LABELS[^{]*\{([^}]*)\}/.exec(source)?.[1] ?? "";
  const labels = new Map(
    [...record.matchAll(/(\w+): "([^"]+)"/g)].map((match) => [match[1]!, match[2]!]),
  );
  const shown = (list: RegExp) =>
    [...(list.exec(source)?.[1] ?? "").matchAll(/"(\w+)"/g)].flatMap(
      (match) => labels.get(match[1]!) ?? [],
    );
  return {
    ordinary: shown(/PROJECT_SETTINGS_TABS\b[^=]*= \[([^\]]*)\]/),
    assistant: shown(/return personal\s*\? \[([^\]]*)\]/),
  };
}

function settingsPlaces(
  menu: readonly { readonly label: string; readonly tabs: readonly { readonly label: string }[] }[],
  projectSettings = readProjectSettings(),
): SettingsPlaces {
  const projectTabs = projectSettingsTabs(projectSettings);
  const after = (place: string, tabs: readonly string[]) =>
    [place, new Set([...tabs, ...(SECTIONS_WITHOUT_TAB[place] ?? [])])] as const;
  return new Map([
    ["Settings", new Set(menu.map((area) => area.label))],
    after("Project settings", projectTabs.ordinary),
    after(ASSISTANT_SETTINGS, projectTabs.assistant),
    ...menu
      .filter((area) => area.tabs.length > 1)
      .map((area) =>
        after(
          area.label,
          area.tabs.map((tab) => tab.label),
        ),
      ),
  ]);
}

/** The labels of the app, file by file. */
function readAppLabels(): Map<string, string[]> {
  const files = NodeChildProcess.execFileSync(
    "git",
    ["-C", REPO_ROOT, "ls-files", "apps", "packages"],
    { encoding: "utf8", maxBuffer: 1 << 28 },
  )
    .split("\n")
    .filter((file) => APP_SOURCE.test(file) && !NOT_APP_TEXT.test(file))
    .filter((file) => NodeFS.existsSync(`${REPO_ROOT}${file}`));
  return new Map(
    files.map((file) => [file, labelsIn(read(file).replaceAll("{name}", LIVE_AGENT_NAME))]),
  );
}

const libraryFeatures = () =>
  (JSON.parse(read("docs/library.json")) as { features: LibraryFeature[] }).features;

/**
 * When one of these fails, the app and the public feature library
 * (persi.dev/docs) disagree. Correct the entry in `docs/library.json`, and the
 * guide it links to, in the same pull request. The `persi` commands it names
 * are checked in `apps/server/src/cli/library.guard.test.ts`, the "/commands"
 * and page addresses in `apps/web/src/studio/library.guard.test.ts`.
 */
describe("The feature library", () => {
  it("links to guides and headings that exist", () => {
    const script = `${REPO_ROOT}scripts/library-links.mjs`;
    expect(
      NodeChildProcess.execFileSync(process.execPath, [script], { encoding: "utf8" }),
    ).toContain("lead somewhere");
  });

  describe("names only settings that the app shows", () => {
    const appLabels = readAppLabels();
    /** What is wrong with the library once the apps call `renamed` something else. */
    const problems = (renamed?: string) => {
      const labels = new Set(
        [...appLabels].flatMap(([file, found]) =>
          file.startsWith("apps/") ? found.filter((label) => label !== renamed) : found,
        ),
      );
      return libraryFeatures().flatMap(({ id, where }) =>
        missingSettingsNames(where, labels).map((name) => `${id}: the app has no "${name}"`),
      );
    };

    it("today", () => {
      expect(problems()).toEqual([]);
    });

    it("and notices when the project settings page gets another name", () => {
      expect(problems("Project settings")).toContain(
        'project-usage: the app has no "Project settings"',
      );
    });

    it("and notices when a page without a tab gets another name", () => {
      expect(problems("Open source licenses")).toContain(
        'feedback-and-about: the app has no "Open source licenses"',
      );
    });
  });

  it("names areas and tabs that are in the Settings menu", () => {
    const places = settingsPlaces(SETTINGS_MENU);
    const problems = libraryFeatures().flatMap(({ id, where }) =>
      missingSettingsPlaces(where, places).map((place) => `${id}: the menu has no "${place}"`),
    );
    expect(problems).toEqual([]);
  });

  it("notices a tab that was renamed while its old name lives on elsewhere", () => {
    const renamed = SETTINGS_MENU.map((area) => ({
      label: area.label,
      tabs: area.tabs.map(({ label }) => ({ label: label === "Storage" ? "Disk usage" : label })),
    }));
    const where = libraryFeatures().find(({ id }) => id === "reclaim-space")!.where;
    expect(missingSettingsPlaces(where, settingsPlaces(renamed))).toEqual(["Machines > Storage"]);
  });

  it("notices a tab whose new name is the first half of the old one", () => {
    const renamed = SETTINGS_MENU.map((area) => ({
      label: area.label,
      tabs: area.tabs.map(({ label }) => ({
        label: label === "Preview and recording" ? "Preview" : label,
      })),
    }));
    const where = libraryFeatures().find(({ id }) => id === "browser-recording")!.where;
    expect(missingSettingsPlaces(where, settingsPlaces(SETTINGS_MENU))).toEqual([]);
    expect(missingSettingsPlaces(where, settingsPlaces(renamed))).toEqual([
      "Integrations > Preview and recording",
    ]);
  });

  it("notices a project tab that only the personal assistant still has", () => {
    const source = readProjectSettings();
    const withoutUsage = source.replace(
      /(PROJECT_SETTINGS_TABS\b[^\]]*\] = \[[^\]]*?)"usage",\s*/,
      "$1",
    );
    expect(withoutUsage).not.toBe(source);
    const where = libraryFeatures().find(({ id }) => id === "project-usage")!.where;
    const missing = (text: string) =>
      missingSettingsPlaces(where, settingsPlaces(SETTINGS_MENU, text));
    expect(missing(source)).toEqual([]);
    expect(missing(withoutUsage)).toEqual(["Project settings > Usage"]);
  });

  it("notices a tab that only the assistant's own project had", () => {
    const source = readProjectSettings();
    const withoutServices = source
      .replace(/(return personal\s*\? \[[^\]]*?)"services", /, "$1")
      .replace('services: "Services"', 'services: "Connections"');
    const problems = (text: string) =>
      libraryFeatures().flatMap(({ id, where }) =>
        missingSettingsPlaces(where, settingsPlaces(SETTINGS_MENU, text)).map(
          (place) => `${id}: ${place}`,
        ),
      );
    expect(problems(source)).toEqual([]);
    expect(problems(withoutServices)).toContain(
      "assistant-services: Persi's project settings > Services",
    );
  });

  it('accepts a note after a tab whose name has an "and" in it', () => {
    const missing = (step: string) =>
      missingSettingsPlaces(`Settings > Integrations > ${step}`, settingsPlaces(SETTINGS_MENU));
    expect(missing("Preview and recording (desktop app)")).toEqual([]);
    expect(missing("Preview and recording, in the desktop app")).toEqual([]);
    expect(missing("Preview and recording: Record")).toEqual(["Integrations > Record"]);
    expect(missing("Preview and capture (desktop app)")).toEqual([
      "Integrations > Preview and capture",
    ]);
  });
});

describe("The checks behind it", () => {
  const labels = new Set(
    labelsIn(
      '<Row title="Keep awake"><b>Storage</b> "Settings" "Machines" {tx("Add key…")} "Device hub"',
    ),
  );

  it("finds a setting that was renamed", () => {
    expect(missingSettingsNames("Settings > Machines > Storage > Keep awake", labels)).toEqual([]);
    expect(missingSettingsNames("Settings > Machines > Storage > Stay awake", labels)).toEqual([
      "Stay awake",
    ]);
  });

  it("keeps a word in brackets as part of the name", () => {
    const where = "Settings > Machines > Sidebar (legacy) on: Keep awake (off by default)";
    const labelled = (label: string) =>
      missingSettingsNames(where, new Set([...labels, "Sidebar", label]));
    expect(labelled("Sidebar (legacy)")).toEqual([]);
    expect(labelled("Sidebar (classic)")).toEqual(["Sidebar (legacy)"]);
  });

  it("does not take a name inside a longer sentence for a label", () => {
    const prose = new Set([...labels, ...labelsIn('"Reclaim space removes finished worktrees."')]);
    expect(missingSettingsNames("Settings > Machines > Storage > Reclaim space", prose)).toEqual([
      "Reclaim space",
    ]);
  });

  it("reads a name that is filled in later, whichever way it is written", () => {
    const slots = new Set([...labels, ...labelsIn('tx("Sign in on {machine}", { machine })')]);
    expect(missingSettingsNames("Settings > Machines > Sign in on <machine>", slots)).toEqual([]);
  });

  it("reads names inside prose and skips slots, shortcuts and the phone", () => {
    const check = (where: string) => missingSettingsNames(where, labels);
    expect(check("Settings > Machines > Storage, then Add key… (off by default)")).toEqual([]);
    expect(check("Settings > Machines > Storage, or Cmd/Ctrl+Alt+A")).toEqual([]);
    expect(check("On the phone Settings > Voice")).toEqual([]);
    expect(check("Settings > Machines > turn on Device hub and Agent access")).toEqual([
      "Agent access",
    ]);
  });

  it("writes quotes and ellipses one way", () => {
    expect(normalizeLibraryText("What’s  new…")).toBe("What's new...");
  });

  it("follows a command down to its subcommands", () => {
    const tree = [
      { name: "db", children: [{ name: "query", children: [] }] },
      { name: "plan", children: [] },
    ];
    expect(missingCommands("persi plan, now or later; persi db query <text>", tree)).toEqual([]);
    expect(missingCommands("persi db impossible, persi gone", tree)).toEqual([
      "persi db impossible",
      "persi gone",
    ]);
  });

  it("checks both commands around a joining word", () => {
    const tree = [
      { name: "persi", children: [{ name: "on", children: [] }] },
      { name: "rules", children: [{ name: "show", children: [] }] },
    ];
    expect(missingCommands("run persi rules show or persi rules explain.", tree)).toEqual([
      "persi rules explain",
    ]);
    expect(missingCommands("persi rules show and persi persi on then look", tree)).toEqual([]);
  });

  it("does not take a missing subcommand for prose when its parent has none left", () => {
    expect(missingCommands("persi browser setup", [{ name: "browser", children: [] }])).toEqual([
      "persi browser setup",
    ]);
  });
});
