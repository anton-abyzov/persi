// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import {
  AuthFilesystemReadScope,
  AuthOrchestrationReadScope,
  EnvironmentId,
} from "@specweave-studio/contracts";
import { AsyncResult } from "effect/reactivity";

import { ThisMachineReadiness } from "./ThisMachineReadiness";

// The checklist and its Privacy access row are the real ones; only what they ask is faked.
const state = vi.hoisted(() => ({
  fullDiskAccess: "not-allowed",
  asked: [] as unknown[],
  permissions: [] as string[],
  signedIn: true,
}));
vi.mock("@effect/atom-react", () => ({ useAtomValue: () => [] }));
vi.mock("../../studio/useCoordinatorProvider", () => ({ useCoordinatorProvider: () => null }));
vi.mock("../onboarding/MachineBasics", () => ({ MachineBasicsOn: () => null }));
vi.mock("../../state/server", () => ({
  EMPTY_SERVER_PROVIDERS: [],
  serverEnvironment: { providersValueAtom: () => "providers" },
}));
// The real rule decides over this session and connection; only the read of the session is faked.
vi.mock(import("../../state/session"), async (importOriginal) => {
  const real = await importOriginal();
  return {
    ...real,
    useEnvironmentScope: () => true,
    useEnvironmentScopeAccess: (_id, scope, connection) =>
      real.environmentScopeAccess(
        AsyncResult.success({
          authenticated: state.signedIn,
          permissions: state.permissions,
        } as never),
        scope,
        connection,
      ),
  };
});
vi.mock("../../state/environments", () => ({
  usePrimaryEnvironmentId: () => "env-here",
  usePrimaryEnvironment: () => ({ environmentId: "env-here", label: "Desk Mac" }),
}));
vi.mock("../../studio/machineHandoff", () => ({
  machineHandoff: { readiness: "readiness", privacyAccess: "privacy" },
}));
vi.mock("../../state/use-atom-command", () => {
  const commands = new Map<unknown, unknown>();
  return {
    useAtomCommand: (command: unknown) => {
      if (!commands.has(command))
        commands.set(command, async () => {
          state.asked.push(command);
          return command === "privacy"
            ? {
                _tag: "Success",
                value: {
                  checkedAt: "2026-11-18T00:00:00.000Z",
                  fullDiskAccess: state.fullDiskAccess,
                  agentHost: { kind: "executable", path: "/opt/node/bin/node", name: "node" },
                  runningAgentsNeedRestart: false,
                },
              }
            : { _tag: "Failure", error: new Error("not read in this test") };
        });
      return commands.get(command);
    },
  };
});
vi.mock("@specweave-studio/client-runtime/state/runtime", () => ({
  squashAtomCommandFailure: (failure: { error: unknown }) => failure.error,
}));
vi.mock("../../localApi", () => ({ readLocalApi: () => null }));
vi.mock("./ProviderAuthenticationSection", () => ({ ProviderAuthenticationSection: () => null }));
vi.mock("./GitHubCredentialCard", () => ({
  GitHubCredentialCard: () => null,
  useGitHubCredentialCardAvailable: () => false,
}));

let container: HTMLDivElement;
let root: Root;
const settle = () => act(async () => {});
const FOLD = "[data-machine-here-readiness]";
/** Presses a fold's summary and waits for the browser's own toggle event. */
const toggleFold = async (selector: string) => {
  await act(async () => {
    const toggled = new Promise((resolve) =>
      container.querySelector(selector)!.addEventListener("toggle", resolve, { once: true }),
    );
    container.querySelector<HTMLElement>(`${selector} > summary`)!.click();
    await toggled;
  });
  await settle();
};

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  state.asked = [];
  state.fullDiskAccess = "not-allowed";
  state.permissions = [AuthFilesystemReadScope];
  state.signedIn = true;
  vi.spyOn(window.navigator, "platform", "get").mockReturnValue("MacIntel");
  (window as unknown as { desktopBridge: unknown }).desktopBridge = {
    openSystemSettings: async () => true,
  };
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  delete (window as unknown as { desktopBridge?: unknown }).desktopBridge;
  vi.restoreAllMocks();
});

const mount = async (phase: string | null) => {
  await act(async () =>
    root.render(
      <ThisMachineReadiness
        environmentId={EnvironmentId.make("env-here")}
        environmentLabel="Desk Mac"
        connection={phase === null ? undefined : { phase }}
      />,
    ),
  );
  await settle();
};

it.each([
  { fullDiskAccess: "not-allowed", offersSettings: true },
  { fullDiskAccess: "allowed", offersSettings: false },
])(
  "checks this Mac only once opened: Full Disk Access $fullDiskAccess",
  async ({ fullDiskAccess, offersSettings }) => {
    state.fullDiskAccess = fullDiskAccess;
    await mount("connected");
    expect(state.asked).toEqual([]);

    await toggleFold(FOLD);
    const row = container.querySelector('[data-slot="machine-readiness-privacy"]');
    expect(row?.querySelector('[data-slot="fda-row"]')?.getAttribute("data-state")).toBe(
      fullDiskAccess,
    );
    const buttons = [...row!.querySelectorAll("button")].map((node) => node.textContent?.trim());
    expect(buttons.includes("Open System Settings")).toBe(offersSettings);
  },
);

it.each([
  { why: "the machine is not connected", phase: "offline", scope: AuthFilesystemReadScope },
  { why: "its connection is unknown", phase: null, scope: AuthFilesystemReadScope },
  { why: "this client may not read files", phase: "connected", scope: AuthOrchestrationReadScope },
])("is not offered while $why", async ({ phase, scope }) => {
  state.permissions = [scope];
  await mount(phase);
  expect(container.querySelector("summary")).toBeNull();
});

it("is not offered while signed out", async () => {
  state.signedIn = false;
  await mount("connected");
  expect(container.querySelector("summary")).toBeNull();
});

it("stays open when a fold inside it closes, and drops the checklist when closed itself", async () => {
  const inner = '[data-slot="fda-row"] details';
  await mount("connected");
  await toggleFold(FOLD);
  await toggleFold(inner);
  await toggleFold(inner);
  expect(container.querySelector('[data-slot="machine-readiness"]')).not.toBeNull();

  await toggleFold(FOLD);
  expect(container.querySelector('[data-slot="machine-readiness"]')).toBeNull();
  expect(container.querySelector(FOLD)!.textContent).toBe("Check readiness");
});

it("comes back open, with fresh checks, after a reconnect", async () => {
  await mount("connected");
  await toggleFold(FOLD);
  await mount("reconnecting");
  expect(container.querySelector("details")).toBeNull();
  state.asked = [];

  await mount("connected");
  await settle();
  expect(container.querySelector("details")!.open).toBe(true);
  expect(state.asked).toContain("privacy");
});
