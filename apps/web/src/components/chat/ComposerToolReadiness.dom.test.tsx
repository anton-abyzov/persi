// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

// Each machine's answers, keyed by environment id and RPC, as the live atoms would return them.
const state = vi.hoisted(() => ({
  data: {} as Record<string, unknown>,
  errors: {} as Record<string, unknown>,
  refreshed: [] as string[],
  connected: ["exec", "desk"] as string[],
  browserEnabled: true as boolean | undefined,
  projectSettingsOverrides: {} as Record<string, { enableAgentBrowserAccess?: boolean }>,
}));

vi.mock("../../state/environments", () => ({
  useEnvironment: (id: string | null) =>
    id === null
      ? null
      : {
          label: id === "exec" ? "Office Mac" : "Desk Mac",
          connection: { phase: "connected" },
          serverConfig: {
            environment: { platform: { os: "darwin" } },
            settings: {
              enableAgentComputerAccess: true,
              enableAgentBrowserAccess: state.browserEnabled,
              projectSettingsOverrides: state.projectSettingsOverrides,
            },
            teamRules: undefined,
          },
        },
  useConnectedEnvironmentIds: () => state.connected,
}));
vi.mock("../../studio/projectWorkspace", () => ({
  projectWorkspace: new Proxy(
    {},
    {
      get:
        (_target, tag: string) =>
        ({ environmentId }: { environmentId: string }) => ({ key: `${environmentId}:${tag}` }),
    },
  ),
}));
vi.mock("../../state/query", () => ({
  useEnvironmentQuery: (atom: { key: string } | null) => ({
    data: atom ? (state.data[atom.key] ?? null) : null,
    error: atom ? (state.errors[atom.key] ?? null) : null,
    refresh: () => {
      if (atom) state.refreshed.push(atom.key);
    },
  }),
}));
vi.mock("../../state/session", () => ({ useEnvironmentScope: () => true }));
vi.mock("../../teamRules/teamRulesView", () => ({ teamRulesToolLock: () => null }));
vi.mock("../settings/BrowserExtensionSetup", () => ({ BROWSER_EXTENSION_POLL_MS: 3_000 }));
vi.mock("../computerUse/ComputerUsePermissions", () => ({
  computerUsePermissionsAvailable: () => false,
  useComputerUsePermissionsAreLocal: () => false,
}));
vi.mock("../../localApi", () => ({ readLocalApi: () => undefined }));
vi.mock("@tanstack/react-router", () => ({
  Link: (props: { to: string; children?: unknown }) => (
    <a href={props.to}>{props.children as never}</a>
  ),
}));
vi.mock("./composerEventScope", () => ({ useComposerMenuProps: () => ({}) }));

import { EnvironmentId, ProjectId } from "@specweave-studio/contracts";
import { CompactComposerControlsMenu } from "./CompactComposerControlsMenu";
import { ComposerToolReadinessSection } from "./ComposerToolReadiness";

let root: Root;
let host: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  state.data = {};
  state.errors = {};
  state.refreshed = [];
  state.connected = ["exec", "desk"];
  state.browserEnabled = true;
  state.projectSettingsOverrides = {};
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

const exec = EnvironmentId.make("exec");
const row = (tool: string) => document.querySelector(`[data-tool-readiness=${tool}]`)!;

it("shows the execution machine's own permissions and lock state from its server", async () => {
  state.data["exec:computerUseReadiness"] = {
    state: "ready",
    platform: "macos",
    permissions: { screenRecording: true, accessibility: false },
    locked: false,
    checkedAt: "2026-12-08T00:00:00.000Z",
  };
  state.data["exec:browserExtensionStatus"] = {
    bundledVersion: "1.4.0",
    profiles: [{ id: "p", label: "Work", extensionVersion: "1.4.0" }],
  };
  await act(async () => {
    root.render(
      <ComposerToolReadinessSection
        environmentId={exec}
        runtimeMode="full-access"
        planMode={false}
      />,
    );
  });
  expect(row("computer-use").getAttribute("data-level")).toBe("restricted");
  expect(row("computer-use").textContent).toContain(
    "Persi needs Accessibility on Office Mac",
  );
  // Another Mac than this window: the pane is named, not opened.
  expect(
    row("computer-use").querySelector("[data-system-settings-unavailable]")?.textContent,
  ).toContain("On Office Mac: System Settings > Privacy & Security > Accessibility");
  expect(row("chrome").getAttribute("data-level")).toBe("ready");
  // The open section reads fresh answers from both machines.
  expect(state.refreshed).toEqual(
    expect.arrayContaining([
      "exec:computerUseReadiness",
      "exec:browserExtensionStatus",
      "desk:browserExtensionStatus",
    ]),
  );

  state.data["exec:computerUseReadiness"] = {
    state: "ready",
    platform: "macos",
    permissions: { screenRecording: true, accessibility: true },
    locked: true,
    checkedAt: "2026-12-08T00:00:01.000Z",
  };
  await act(async () => {
    root.render(
      <ComposerToolReadinessSection
        environmentId={exec}
        runtimeMode="full-access"
        planMode={false}
      />,
    );
  });
  expect(row("computer-use").textContent).toContain("Office Mac is locked");
});

it("finds Chrome another connected machine allowed for the execution machine", async () => {
  state.data["exec:computerUseReadiness"] = {
    state: "no-host",
    platform: "macos",
    checkedAt: "2026-12-08T00:00:00.000Z",
  };
  state.data["exec:browserExtensionStatus"] = { bundledVersion: "1.4.0", profiles: [] };
  state.data["desk:browserExtensionStatus"] = {
    bundledVersion: "1.4.0",
    profiles: [{ id: "p", label: "Work", extensionVersion: "1.4.0" }],
    peers: [
      {
        id: "s1",
        machine: "Office Mac",
        label: "worker",
        environmentId: "exec",
        state: "allowed",
        requestedAt: "2026-12-08T00:00:00.000Z",
      },
    ],
  };
  await act(async () => {
    root.render(
      <ComposerToolReadinessSection
        environmentId={exec}
        runtimeMode="full-access"
        planMode={false}
      />,
    );
  });
  expect(row("computer-use").textContent).toContain(
    "The Persi app is not open on Office Mac",
  );
  expect(row("chrome").textContent).toContain("Chrome on Desk Mac (Work) has allowed Office Mac");
  expect(row("chrome").getAttribute("data-level")).toBe("unknown");
});

it("says an older server could not report, instead of guessing", async () => {
  state.errors["exec:computerUseReadiness"] = new Error("unknown method");
  state.data["exec:browserExtensionStatus"] = { bundledVersion: "1.4.0", profiles: [] };
  state.connected = ["exec"];
  await act(async () => {
    root.render(
      <ComposerToolReadinessSection environmentId={exec} runtimeMode="auto" planMode={false} />,
    );
  });
  expect(row("computer-use").getAttribute("data-level")).toBe("unknown");
  expect(row("computer-use").textContent).toContain("did not report its computer use status");
});

it("keeps readiness in the overflow menu when the access block is hidden", async () => {
  state.data["exec:browserExtensionStatus"] = { bundledVersion: "1.4.0", profiles: [] };
  const props = {
    interactionMode: "default" as const,
    runtimeMode: "full-access" as const,
    runtimeModeOptions: [{ mode: "full-access" as const, label: "Full access" }],
    showInteractionModeToggle: false,
    onToggleInteractionMode: () => {},
    onRuntimeModeChange: () => {},
  };
  await act(async () => {
    root.render(<CompactComposerControlsMenu {...props} toolReadinessEnvironmentId={exec} />);
  });
  // Nothing reads while the menu is closed.
  expect(state.refreshed).toEqual([]);
  const trigger = document.querySelector<HTMLElement>('[aria-label="More composer controls"]')!;
  await act(async () => {
    trigger.click();
  });
  const section = document.querySelector("[data-testid=tool-readiness-menu-section]");
  expect(section?.textContent).toContain("Computer use and Chrome on Office Mac");
  expect(section?.textContent).toContain("No Chrome profile is paired on Office Mac");

  await act(async () => {
    root.render(<CompactComposerControlsMenu {...props} />);
  });
  expect(document.querySelector("[data-testid=tool-readiness-menu-section]")).toBeNull();
});

it("marks Chrome restricted when Agent browser access is off and refreshes on window focus", async () => {
  state.browserEnabled = false;
  state.connected = ["exec"];
  state.data["exec:computerUseReadiness"] = {
    state: "ready",
    platform: "macos",
    permissions: { screenRecording: true, accessibility: true },
    locked: false,
    checkedAt: "2026-12-08T00:00:00.000Z",
  };
  state.data["exec:browserExtensionStatus"] = {
    bundledVersion: "1.4.0",
    profiles: [{ id: "p", label: "Work", extensionVersion: "1.4.0" }],
  };
  await act(async () => {
    root.render(
      <ComposerToolReadinessSection
        environmentId={exec}
        runtimeMode="full-access"
        planMode={false}
      />,
    );
  });
  expect(row("chrome").getAttribute("data-level")).toBe("restricted");
  expect(row("chrome").textContent).toContain("Agent browser access is off on Office Mac");
  state.refreshed = [];
  await act(async () => {
    window.dispatchEvent(new Event("focus"));
  });
  expect(state.refreshed).toContain("exec:computerUseReadiness");
});

it("respects per-project enableAgentBrowserAccess overrides over machine default", async () => {
  const projOn = ProjectId.make("proj-on");
  const projOff = ProjectId.make("proj-off");
  state.browserEnabled = false;
  state.projectSettingsOverrides = {
    [projOn]: { enableAgentBrowserAccess: true },
    [projOff]: { enableAgentBrowserAccess: false },
  };
  state.connected = ["exec"];
  state.data["exec:computerUseReadiness"] = {
    state: "ready",
    platform: "macos",
    permissions: { screenRecording: true, accessibility: true },
    locked: false,
    checkedAt: "2026-12-08T00:00:00.000Z",
  };
  state.data["exec:browserExtensionStatus"] = {
    bundledVersion: "1.4.0",
    profiles: [{ id: "p", label: "Work", extensionVersion: "1.4.0" }],
  };
  await act(async () => {
    root.render(
      <ComposerToolReadinessSection
        environmentId={exec}
        projectId={projOn}
        runtimeMode="full-access"
        planMode={false}
      />,
    );
  });
  expect(row("chrome").getAttribute("data-level")).toBe("ready");

  state.browserEnabled = true;
  await act(async () => {
    root.render(
      <ComposerToolReadinessSection
        environmentId={exec}
        projectId={projOff}
        runtimeMode="full-access"
        planMode={false}
      />,
    );
  });
  expect(row("chrome").getAttribute("data-level")).toBe("restricted");
  expect(row("chrome").textContent).toContain("Agent browser access is off on Office Mac");
});
