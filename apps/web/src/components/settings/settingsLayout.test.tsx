// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({
  writable: [] as string[],
  settingsScope: null as Record<string, unknown> | null,
}));

vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => vi.fn(),
  useLocation: () => "",
}));
vi.mock("../../state/environments", () => ({ usePrimaryEnvironmentId: () => "mac" }));
vi.mock("../../state/session", () => ({
  useEnvironmentScope: (environmentId: string, scope: string) =>
    scope === "settings:write" && state.writable.includes(environmentId),
  useEnvironmentsWithScope: (
    environments: ReadonlyArray<{ environmentId: string }>,
    scope: string,
  ) =>
    new Set(
      environments
        .map(({ environmentId }) => environmentId)
        .filter((id) => scope === "settings:write" && state.writable.includes(id)),
    ),
}));
vi.mock("../../hooks/useSettings", () => ({
  PRIMARY_SETTINGS_UNAVAILABLE_MESSAGE: "",
  usePrimarySettingsAvailable: () => true,
}));
vi.mock("./SettingsScopeContext", () => ({
  useOptionalSettingsScope: () => state.settingsScope,
}));
vi.mock("./SettingsScopeSentence", () => ({ SettingsScopeSentence: () => null }));
vi.mock("./useScopedSettings", () => ({
  useClearScopedSettings: () => vi.fn(),
  useClearProjectOverrides: () => vi.fn(),
}));

import { SettingsRow } from "./settingsLayout";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  state.writable = [];
  state.settingsScope = null;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

/** Whether the row's control and its nested field are out of reach. */
function lockedParts(serverScoped = true) {
  act(() =>
    root.render(
      <SettingsRow
        title="Example setting"
        serverScoped={serverScoped}
        control={<button type="button">Edit</button>}
      >
        <input aria-label="Example value" />
      </SettingsRow>,
    ),
  );
  return {
    control: host.querySelector("button")!.closest("[inert]") !== null,
    children: host.querySelector("input")!.closest("[inert]") !== null,
  };
}

it("locks a server setting's control and fields without permission to change settings", () => {
  expect(lockedParts()).toEqual({ control: true, children: true });
  // A setting of this device needs no permission from the server.
  expect(lockedParts(false)).toEqual({ control: false, children: false });
  state.writable = ["mac"];
  expect(lockedParts()).toEqual({ control: false, children: false });
});

it("locks a server setting unless every selected machine allows the change", () => {
  const machines = ["mac", "mini"].map((environmentId) => ({
    environmentId,
    label: environmentId,
    serverConfig: null,
  }));
  state.settingsScope = {
    scope: { kind: "environment", environmentIds: ["mac", "mini"] },
    environments: machines,
    connectedEnvironments: machines,
    targets: [],
    groups: [],
  };
  state.writable = ["mac"];
  expect(lockedParts()).toEqual({ control: true, children: true });
  state.writable = ["mac", "mini"];
  expect(lockedParts()).toEqual({ control: false, children: false });
});
