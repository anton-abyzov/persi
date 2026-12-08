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
  computerAccess: true,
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
            settings: { enableAgentComputerAccess: state.computerAccess },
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

import { EnvironmentId } from "@specweave-studio/contracts";
import { useComposerMenuProps } from "./composerEventScope";
import { ComposerToolReadiness } from "./ComposerToolReadiness";

let root: Root;
let host: HTMLDivElement;
let errors: unknown[];
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  state.data = {
    "exec:computerUseReadiness": {
      state: "ready",
      platform: "macos",
      permissions: { screenRecording: true, accessibility: true },
      locked: false,
      checkedAt: "2026-12-08T00:00:00.000Z",
    },
    "exec:browserExtensionStatus": {
      bundledVersion: "1.4.0",
      profiles: [{ id: "p", label: "Work", extensionVersion: "1.4.0" }],
    },
  };
  state.errors = {};
  state.refreshed = [];
  state.connected = ["exec"];
  state.computerAccess = true;
  errors = [];
  vi.spyOn(console, "error").mockImplementation((...args) => {
    errors.push(args);
  });
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  document.body.innerHTML = "";
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const exec = EnvironmentId.make("exec");

/** The chip as the access block renders it, with the composer's real menu props. */
function Chip(props: { readonly hidden?: boolean }) {
  const popupProps = useComposerMenuProps();
  return (
    <ComposerToolReadiness
      environmentId={exec}
      runtimeMode="full-access"
      planMode={false}
      hidden={props.hidden}
      popupProps={popupProps}
    />
  );
}

it("opens the readiness popover from the composer chip", async () => {
  await act(async () => {
    root.render(<Chip />);
  });
  const chip = document.querySelector<HTMLElement>("[data-testid=tool-readiness-chip]")!;
  expect(chip.getAttribute("data-level")).toBe("ready");
  expect(chip.getAttribute("aria-label")).toBe("Computer use and Chrome: Ready");
  await act(async () => {
    chip.click();
  });
  const panel = document.querySelector("[data-testid=tool-readiness-panel]");
  expect(panel?.textContent).toContain("Agents can see and control ordinary apps on Office Mac");
  expect(panel?.textContent).toContain("Agents use Chrome (Work) on Office Mac");
  expect(state.refreshed).toContain("exec:computerUseReadiness");
  expect(errors).toEqual([]);
});

it("keeps a hidden block's width without reading anything", async () => {
  await act(async () => {
    root.render(<Chip hidden />);
  });
  expect(document.querySelector("[data-testid=tool-readiness-chip]")).toBeNull();
  expect(host.querySelector("[aria-hidden=true]")).not.toBeNull();
  expect(state.refreshed).toEqual([]);
});

it("does not probe the desktop while agent computer access is off", async () => {
  state.computerAccess = false;
  const reads: string[] = [];
  state.data = new Proxy(state.data, {
    get: (target, key: string) => {
      reads.push(key);
      return target[key];
    },
  });
  await act(async () => {
    root.render(<Chip />);
  });
  expect(reads).not.toContain("exec:computerUseReadiness");
  expect(
    document.querySelector("[data-testid=tool-readiness-chip]")?.getAttribute("data-level"),
  ).toBe("restricted");
});
