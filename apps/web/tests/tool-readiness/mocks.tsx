// Stand-ins for the router and the desktop shell. The readiness views are the
// app's own; a pane click is recorded instead of opening System Settings.
import type { ReactNode } from "react";

declare global {
  interface Window {
    fixtureCalls: unknown[];
  }
}

export function readLocalApi() {
  return {
    shell: {
      openSystemSettings: async (pane: unknown) => {
        window.fixtureCalls.push(["openSystemSettings", pane]);
      },
    },
  };
}

export function Link(props: {
  readonly to: string;
  readonly search?: Record<string, string>;
  readonly hash?: string;
  readonly className?: string;
  readonly children?: ReactNode;
}) {
  const query = props.search ? `?${new URLSearchParams(props.search).toString()}` : "";
  return (
    <a
      href={`${props.to}${query}${props.hash ? `#${props.hash}` : ""}`}
      className={props.className}
      onClick={(event) => {
        event.preventDefault();
        window.fixtureCalls.push(["link", event.currentTarget.getAttribute("href")]);
      }}
    >
      {props.children}
    </a>
  );
}

// The overflow view's machines: "exec" runs the thread, "desk" lends its Chrome.
// The readiness hook reads these through the same query calls the app makes.
const MACHINES: Record<string, string> = { exec: "Office Mac", desk: "Desk Mac" };
const ANSWERS: Record<string, unknown> = {
  "exec:computerUseReadiness": {
    state: "ready",
    platform: "macos",
    permissions: { screenRecording: true, accessibility: false },
    locked: false,
    checkedAt: "2026-12-08T00:00:00.000Z",
  },
  "exec:browserExtensionStatus": { bundledVersion: "1.4.0", profiles: [] },
  "desk:browserExtensionStatus": {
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
  },
};
export const useEnvironment = (id: string | null) =>
  id === null || MACHINES[id] === undefined
    ? null
    : {
        label: MACHINES[id],
        connection: { phase: "connected" },
        serverConfig: {
          environment: { platform: { os: "darwin" } },
          settings: { enableAgentComputerAccess: true },
          teamRules: undefined,
        },
      };
export const useConnectedEnvironmentIds = () => Object.keys(MACHINES);
export const useEnvironmentScope = () => true;
export const projectWorkspace = new Proxy(
  {},
  {
    get:
      (_target, tag: string) =>
      ({ environmentId }: { environmentId: string }) =>
        `${environmentId}:${tag}`,
  },
);
const noop = () => {};
export const useEnvironmentQuery = (key: string | null) => {
  if (key !== null) window.fixtureCalls.push(["read", key]);
  return { data: key === null ? null : (ANSWERS[key] ?? null), error: null, refresh: noop };
};
export const teamRulesToolLock = () => null;
export const TEAM_RULES_ABOVE_LIMIT = "Above your team's limit";
export const BROWSER_EXTENSION_POLL_MS = 3_000;
export const computerUsePermissionsAvailable = () => false;
export const useComputerUsePermissionsAreLocal = () => false;
export const useComposerMenuProps = () => ({});
