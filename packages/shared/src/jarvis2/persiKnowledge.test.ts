// @effect-diagnostics nodeBuiltinImport:off -- Reads the web route files and the feature library from disk.
import * as NodeFS from "node:fs";

import { describe, expect, it } from "vite-plus/test";
import { SETTINGS_MENU, settingsMenuOutline } from "../settingsMenu.ts";
import { findStaleSettingsPaths } from "../settingsMenuLint.ts";
import {
  JARVIS2_NAVIGATE_MENU_ACTION_PREFIX,
  PERSI_DESTINATIONS,
  PERSI_NAVIGATION_DENYLIST,
  buildPersiKnowledgeText,
  isPersiNavigationDenied,
  jarvis2NavigateMenuAction,
  lookupPersiLibrary,
  parseJarvis2NavigateMenuAction,
  persiDestinationById,
  resolvePersiPlacePhrase,
  type PersiLibraryEntry,
} from "./persiKnowledge.ts";
import {
  classifyJarvis2Action,
  parseInstantMacCommand,
  parseJarvis2PlannerJson,
} from "./safetyAndCommands.ts";

const ROUTES = new URL("../../../../apps/web/src/routes/", import.meta.url);

/** Same address form as `apps/web/src/studio/library.guard.test.ts`. */
const addressOf = (route: string) =>
  route
    .replace(/\/_[^/]+/g, "")
    .replace(/\$\w+/g, "<>")
    .replace(/(?<=.)\/$/, "") || "/";

const routeAddresses = new Set(
  NodeFS.readdirSync(ROUTES)
    .filter((file) => file.endsWith(".tsx") && !file.endsWith(".test.tsx"))
    .flatMap((file) =>
      [
        ...NodeFS.readFileSync(new URL(file, ROUTES), "utf8").matchAll(
          /createFileRoute\("([^"]+)"/g,
        ),
      ].map((match) => addressOf(match[1]!)),
    ),
);

const final = { isPartial: false, turnActive: false } as const;

describe("Persi knowledge and navigation allowlist for Jarvis 2", () => {
  it("lists every Settings tab except owner-only and connection pages, with unique ids", () => {
    const tabPaths = SETTINGS_MENU.flatMap((area) => area.tabs.map((tab) => tab.path as string));
    const destinationPaths = PERSI_DESTINATIONS.map((destination) => destination.path);
    for (const path of tabPaths) {
      if (path === "/settings/connect-admin") {
        expect(destinationPaths).not.toContain(path);
      } else {
        expect(destinationPaths, path).toContain(path);
      }
    }
    expect(destinationPaths).not.toContain("/settings/connections");
    const ids = PERSI_DESTINATIONS.map((destination) => destination.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ids) expect(id).toMatch(/^[a-z0-9][a-z0-9.-]*$/);
    expect(ids).toEqual(
      expect.arrayContaining([
        "home",
        "pull-requests",
        "usage",
        "processes",
        "releases",
        "status",
        "design",
        "settings",
        "settings.appearance",
        "settings.integrations.mcp",
      ]),
    );
  });

  it("names only pages the web app has, and never a denied route", () => {
    for (const destination of PERSI_DESTINATIONS) {
      expect(routeAddresses.has(destination.path), destination.path).toBe(true);
      expect(isPersiNavigationDenied(destination.path), destination.path).toBe(false);
    }
    // The denylist names real routes, so a renamed one cannot slip past it.
    for (const entry of PERSI_NAVIGATION_DENYLIST) {
      const address = entry.endsWith("/*") ? `${entry.slice(0, -2)}/<>` : entry;
      expect(routeAddresses.has(address), entry).toBe(true);
    }
    for (const path of ["/connect", "/pair", "/screen/x", "/artifact-app/a1", "/quick"]) {
      expect(isPersiNavigationDenied(path), path).toBe(true);
    }
  });

  it("marks sign-in, key, billing and remote-control pages as sensitive", () => {
    const sensitive = PERSI_DESTINATIONS.filter((d) => d.sensitive).map((d) => d.id);
    expect(sensitive).toEqual(
      expect.arrayContaining([
        "settings.google",
        "settings.integrations.slack",
        "settings.messaging",
        "settings.chrome",
        "settings.machines",
        "settings.jarvis",
        "settings.providers",
        "settings.integrations.access",
        "settings.storage",
        "settings.privacy",
        "settings.model-usage",
        "usage",
      ]),
    );
    expect(persiDestinationById("settings.appearance")?.sensitive).toBe(false);
  });

  it("resolves only exact ids and exact names", () => {
    expect(persiDestinationById("settings.appearance")?.path).toBe("/settings/appearance");
    for (const bad of [
      "/settings/appearance",
      "settings.appearance?x=1",
      "settings.appearance#top",
      "Settings.Appearance",
      " settings.appearance",
      "settings.connect-admin",
      "settings.connections",
      "connect",
      "pair",
      "screen.x",
      "persi://settings",
      "",
      42,
      undefined,
    ]) {
      expect(persiDestinationById(bad), String(bad)).toBeNull();
    }
    expect(resolvePersiPlacePhrase("Models > Defaults")).toMatchObject({
      kind: "match",
      destination: { id: "settings.model-defaults" },
    });
    expect(resolvePersiPlacePhrase("Data & privacy").kind).toBe("match");
    expect(resolvePersiPlacePhrase("usage")).toEqual({
      kind: "ambiguous",
      ids: ["usage", "settings.model-usage"],
    });
    expect(resolvePersiPlacePhrase("/settings/connect-admin").kind).toBe("none");
    expect(resolvePersiPlacePhrase("Connect admin").kind).toBe("none");
  });

  it("parses the renderer's menu action for allowlisted ids only", () => {
    expect(jarvis2NavigateMenuAction("settings.appearance")).toBe(
      `${JARVIS2_NAVIGATE_MENU_ACTION_PREFIX}settings.appearance`,
    );
    expect(parseJarvis2NavigateMenuAction("jarvis2-navigate:pull-requests")?.path).toBe(
      "/pull-requests",
    );
    for (const action of [
      "jarvis2-navigate:/settings/appearance",
      "jarvis2-navigate:settings.connect-admin",
      "jarvis2-navigate:connect",
      "jarvis2-navigate:settings.appearance?tab=x",
      "jarvis2-navigate:",
      "open-settings",
      "settings.appearance",
    ]) {
      expect(parseJarvis2NavigateMenuAction(action), action).toBeNull();
    }
  });

  it("turns exact Persi place requests into navigate_persi and leaves the rest unchanged", () => {
    const cases: ReadonlyArray<readonly [string, string]> = [
      ["open Persi settings", "settings"],
      ["Open Persi settings.", "settings"],
      ["open Appearance in Persi", "settings.appearance"],
      ["go to Persi Models > Defaults", "settings.model-defaults"],
      ["go to Persi Settings > Models > Defaults", "settings.model-defaults"],
      ["show Persi pull requests", "pull-requests"],
      ["take me to the releases page in Persi", "releases"],
      ["open Persi's MCP servers", "settings.integrations.mcp"],
      ["open Persi Jarvis", "settings.jarvis"],
    ];
    for (const [said, destination] of cases) {
      expect(parseInstantMacCommand(said, final), said).toEqual({
        kind: "navigate_persi",
        destination,
      });
    }
    // Ambiguous names and compound requests go to the planner.
    for (const said of [
      "open Usage in Persi",
      "open Persi settings and click Sign out",
      "open Persi settings then type my key",
    ]) {
      expect(parseInstantMacCommand(said, final).kind, said).toBe("needs_planner");
    }
    // "open Persi" and "find Persi" are unchanged.
    expect(parseInstantMacCommand("open Persi", final).kind).toBe("open_persi");
    expect(parseInstantMacCommand("open the Persi app", final).kind).toBe("open_persi");
    expect(parseInstantMacCommand("find Persi", final).kind).toBe("find_persi");
    // Lookalikes, excluded pages and paths never become navigation.
    for (const said of [
      "open Persi Dev",
      "open Persi approvals",
      "open Connect admin in Persi",
      "open /settings/connect-admin in Persi",
      "open Persi /pair",
      "open persi://settings",
    ]) {
      expect(parseInstantMacCommand(said, final).kind, said).not.toBe("navigate_persi");
    }
    // A partial transcript navigates nowhere.
    expect(
      parseInstantMacCommand("open Persi settings", { isPartial: true, turnActive: false }),
    ).toEqual({ kind: "ignore_filler" });
  });

  it("allows navigate_persi only for an exact listed id and keeps every other Persi block", () => {
    expect(
      classifyJarvis2Action({ id: "n1", kind: "navigate_persi", destination: "settings" }),
    ).toMatchObject({ decision: "harmless_immediate" });
    // Persi in front does not matter: the step only opens a page.
    expect(
      classifyJarvis2Action(
        { id: "n2", kind: "navigate_persi", destination: "pull-requests", targetApp: "Persi" },
        { frontmostApp: "Persi", frontmostBundleId: "com.specweave.studio" },
      ).decision,
    ).toBe("harmless_immediate");
    for (const destination of [
      undefined,
      "unknown-page",
      "/settings",
      "/connect",
      "/pair",
      "/screen/x",
      "screen.x",
      "connect-agent",
      "artifact-app.x",
      "quick",
      "settings.connect-admin",
      "settings.connections",
      "persi://approve",
      "https://example.com",
      "settings?next=/connect",
      "settings#approve",
    ]) {
      expect(
        classifyJarvis2Action({
          id: "n3",
          kind: "navigate_persi",
          ...(destination !== undefined ? { destination } : {}),
        }).decision,
        String(destination),
      ).toBe("blocked");
    }
    // Navigation carries no click, keys or text, and no other app.
    for (const extra of [
      { x: 10, y: 10 },
      { text: "hello" },
      { hotkey: "cmd+v" },
      { deltaY: -200 },
      { irreversibleHint: true },
      { targetApp: "Terminal" },
      { targetApp: "Persi Dev" },
    ]) {
      expect(
        classifyJarvis2Action({
          id: "n4",
          kind: "navigate_persi",
          destination: "settings",
          ...extra,
        }).decision,
        JSON.stringify(extra),
      ).toBe("blocked");
    }
    // Secret-store words are still refused first.
    expect(
      classifyJarvis2Action({
        id: "n5",
        kind: "navigate_persi",
        destination: "settings",
        label: "open statev2.sqlite",
      }).reason,
    ).toBe("Actions targeting Persi live database or secret stores are blocked.");
    // Any other kind aimed at Persi is blocked exactly as before.
    for (const action of [
      { id: "c1", kind: "click", targetApp: "Persi", label: "Settings", x: 1, y: 1 },
      { id: "c2", kind: "type_text", targetApp: "Persi", text: "hi" },
      { id: "c3", kind: "scroll", targetApp: "Persi", deltaY: 100 },
      { id: "c4", kind: "hotkey", targetApp: "Persi", hotkey: "cmd+," },
      { id: "c5", kind: "open_app", targetApp: "Persi Settings" },
    ] as const) {
      expect(classifyJarvis2Action(action).reason, action.id).toBe(
        "Actions targeting Persi's own windows or approval controls are blocked.",
      );
    }
    expect(
      classifyJarvis2Action(
        { id: "c6", kind: "click", label: "Close", x: 1, y: 1 },
        { frontmostApp: "Persi", frontmostBundleId: "com.specweave.studio" },
      ).decision,
    ).toBe("blocked");
  });

  it("keeps the destination id from planner JSON so the gate can check it", () => {
    const parsed = parseJarvis2PlannerJson(
      JSON.stringify({
        replyText: "Opening.",
        actions: [
          { id: "a", kind: "navigate_persi", destination: "settings.appearance" },
          { id: "b", kind: "navigate_persi", destination: "/connect" },
          { id: "c", kind: "navigate_persi", destination: 7 },
        ],
      }),
    );
    expect(parsed.actions.map((a) => [a.kind, a.destination])).toEqual([
      ["navigate_persi", "settings.appearance"],
      ["navigate_persi", "/connect"],
      ["navigate_persi", undefined],
    ]);
    expect(parsed.actions.map((a) => classifyJarvis2Action(a).decision)).toEqual([
      "harmless_immediate",
      "blocked",
      "blocked",
    ]);
  });

  it("builds planner knowledge from the current Settings menu with valid Settings paths", () => {
    const text = buildPersiKnowledgeText();
    expect(text).toContain(settingsMenuOutline());
    expect(text).toContain("navigate_persi");
    expect(text).toContain("- settings.model-defaults: Settings > Models > Defaults");
    expect(text).toContain("(sensitive)");
    for (const destination of PERSI_DESTINATIONS) {
      expect(text).toContain(`- ${destination.id}: `);
    }
    expect(text).not.toContain("connect-admin");
    expect(text).not.toMatch(/Studio/);
    expect(findStaleSettingsPaths(text)).toEqual([]);
  });

  it("looks up a few library entries by keyword", () => {
    const { features } = JSON.parse(
      NodeFS.readFileSync(new URL("../../../../docs/library.json", import.meta.url), "utf8"),
    ) as { features: PersiLibraryEntry[] };
    const hits = lookupPersiLibrary(features, "how do I use routines in Persi", 4);
    expect(hits.length).toBeGreaterThan(0);
    expect(hits.length).toBeLessThanOrEqual(4);
    expect(hits.some((hit) => /routine/i.test(`${hit.name} ${hit.where}`))).toBe(true);
    expect(lookupPersiLibrary(features, "open Persi", 4)).toEqual([]);
    expect(lookupPersiLibrary(features, "routines", 50).length).toBeLessThanOrEqual(5);
  });
});
