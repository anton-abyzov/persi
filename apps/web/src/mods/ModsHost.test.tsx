import type { ModEntry } from "@specweave-studio/contracts";
import { act } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const runtime = vi.hoisted(() => ({ mods: [] as unknown[] }));

vi.mock("@tanstack/react-router", () => ({ useNavigate: () => () => undefined }));
vi.mock("../components/ui/toast", () => ({ toastManager: { add: vi.fn() } }));
vi.mock("../env", () => ({ isElectron: false }));
vi.mock("../state/entities", () => ({
  useProjects: () => [],
  useThreadShells: () => [],
  useServerConfigs: () =>
    new Map([
      ["env-1", { environment: { serverVersion: "1.0.0", capabilities: { studioMods: true } } }],
    ]),
}));
vi.mock("../state/environments", () => ({
  useEnvironments: () => ({ environments: [] }),
  usePrimaryEnvironmentId: () => "env-1",
}));
vi.mock("../state/query", () => ({
  useEnvironmentQuery: (query: unknown) =>
    query === "modsList"
      ? { data: { modsDir: "/mods", mods: runtime.mods }, isPending: false, refresh: () => {} }
      : { data: null, error: null, isPending: false, refresh: () => {} },
}));
vi.mock("../state/server", () => ({
  serverEnvironment: {
    modsList: () => "modsList",
    modsChanges: () => "modsChanges",
    modsSpecweave: () => "modsSpecweave",
  },
}));
vi.mock("../state/session", () => ({ useEnvironmentScope: () => true }));
vi.mock("../hooks/useLiveRefresh", () => ({ useLiveRefresh: () => undefined }));
vi.mock("./ModDataFeeds", () => ({ useModDataFeeds: () => ({}) }));
vi.mock("./ModPanes", () => ({ ModPanes: () => null }));
vi.mock("./ModPaneTab", () => ({
  ModPaneTabsSync: () => null,
  useModPanePlacement: () => ({ kind: "dialog" }),
}));
vi.mock("./scenes/WinterScene", () => ({ WinterSnow: () => null }));

import { ModsHost } from "./ModsHost";
import { useModsStore } from "./modsStore";

const teamPane = (title: string): ModEntry => ({
  name: "team-pane",
  version: "0.1.0",
  status: "approved",
  sha256: "a".repeat(64),
  permissions: [],
  problems: [],
  source: "export function register() {}",
  project: { id: "project:atlas", title },
});

describe("a running project mod", () => {
  let renderer: ReactTestRenderer | null = null;
  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.stubGlobal("window", {
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    });
  });
  afterEach(() => {
    act(() => renderer?.unmount());
    renderer = null;
    vi.unstubAllGlobals();
  });

  it("keeps what it contributed when its project is renamed", () => {
    runtime.mods = [teamPane("Atlas")];
    act(() => {
      renderer = create(<ModsHost />);
    });
    const store = useModsStore.getState();
    expect(store.channels["team-pane"]).toBeDefined();
    expect(store.projects["team-pane"]).toBe("Atlas");
    // What the mod's frame registered once, at start.
    act(() => {
      store.addCommand({ mod: "team-pane", name: "Open team pane", description: "" });
      store.openPane("team-pane", "main", "Team");
      store.setStatus("team-pane", "3 waiting", null);
    });
    const channel = useModsStore.getState().channels["team-pane"];

    runtime.mods = [teamPane("Atlas 2")];
    act(() => renderer?.update(<ModsHost />));
    const renamed = useModsStore.getState();
    expect(renamed.projects["team-pane"]).toBe("Atlas 2");
    // The frame was never restarted, so nothing would register these again.
    expect(renamed.channels["team-pane"]).toBe(channel);
    expect(renamed.commands.map((command) => command.name)).toEqual(["Open team pane"]);
    expect(renamed.panes.map((pane) => pane.id)).toEqual(["main"]);
    expect(renamed.status["team-pane"]).toBe("3 waiting");

    // No longer approved: its frame goes, and with it everything it added.
    runtime.mods = [];
    act(() => renderer?.update(<ModsHost />));
    const stopped = useModsStore.getState();
    expect(stopped.channels["team-pane"]).toBeUndefined();
    expect(stopped.commands).toEqual([]);
    expect(stopped.projects["team-pane"]).toBeUndefined();
  });
});
