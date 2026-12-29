// @vitest-environment jsdom
import {
  BearerConnectionProfile,
  BearerConnectionTarget,
  RelayConnectionTarget,
} from "@specweave-studio/client-runtime/connection";
import { EnvironmentId } from "@specweave-studio/contracts";
import * as Option from "effect/Option";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({
  auth: { isLoaded: true, isSignedIn: true },
  rejected: false,
  sessionEnd: { stage: "none", expireAt: null as number | null, now: 0 },
  environments: [] as unknown[],
  notes: new Map<string, string>(),
  renew: vi.fn(),
  openAuthPrompt: vi.fn(),
}));
vi.mock("@effect/atom-react", () => ({ useAtomValue: () => state.rejected }));
vi.mock("@clerk/react", () => ({ useAuth: () => state.auth }));
vi.mock("../../cloud/ConnectSessionGuard", () => ({ connectSessionRejectedAtom: "rejected" }));
vi.mock("../../state/environments", () => ({
  useEnvironments: () => ({ environments: state.environments }),
}));
vi.mock("../../studio/machineNickname", () => {
  const nameOf = (_id: string, label: string) => label;
  return { useMachineNicknames: () => nameOf };
});
vi.mock("../../studio/unreachableHosts", () => {
  const reachable = new Set<string>();
  return { useHostDownNotes: () => state.notes, useFleetReachableHosts: () => reachable };
});
vi.mock("./useConnectRenew", () => ({ useConnectRenew: () => state.renew }));
vi.mock("./useConnectSessionEnd", () => ({ useConnectSessionEnd: () => state.sessionEnd }));
vi.mock("./useStudioConnectAuthPrompt", () => ({
  useStudioConnectAuthPrompt: () => ({ openAuthPrompt: state.openAuthPrompt }),
}));

import ConnectSignedOutBanner from "./ConnectSignedOutBanner";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function machine(id: string, label: string, paired: boolean) {
  const environmentId = EnvironmentId.make(id);
  const route = { environmentId, label, connectionId: `${id}-lan` };
  return {
    environmentId,
    label,
    connection: { phase: "error" },
    entry: {
      enabled: true,
      target: new RelayConnectionTarget({ environmentId, label }),
      profile: Option.none(),
      alternateRoutes: paired
        ? [
            {
              target: new BearerConnectionTarget(route),
              profile: Option.some(
                new BearerConnectionProfile({
                  ...route,
                  httpBaseUrl: "https://paired.example.test/",
                  wsBaseUrl: "wss://paired.example.test/",
                }),
              ),
            },
          ]
        : [],
    },
  };
}

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  state.auth = { isLoaded: true, isSignedIn: true };
  state.rejected = false;
  state.sessionEnd = { stage: "none", expireAt: null, now: 0 };
  state.environments = [
    machine("office", "Office Mac", false),
    machine("paired", "Paired Mac", true),
  ];
  state.notes = new Map([["office", "needs-sign-in"]]);
  state.renew.mockReset();
  state.openAuthPrompt.mockReset();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});
const show = () => act(() => root.render(<ConnectSignedOutBanner />));
const press = (text: string) =>
  act(() => {
    [...host.querySelectorAll("button")].find((button) => button.textContent === text)!.click();
  });

it("asks a refused sign-in to sign in again and leaves signing out to the person", () => {
  state.rejected = true;
  show();
  expect(host.textContent).toContain("Persi did not accept this sign-in");
  expect(state.renew).not.toHaveBeenCalled();
  press("Sign in again");
  expect(state.renew).toHaveBeenCalledTimes(1);
  expect(state.openAuthPrompt).not.toHaveBeenCalled();
});

it("names only the machines an ending sign-in cuts off, and renews it", () => {
  state.sessionEnd = { stage: "banner", expireAt: 3_600_000, now: 0 };
  show();
  expect(host.textContent).toContain("Sign in again to keep reaching Office Mac from this window.");
  press("Sign in again now");
  expect(state.renew).toHaveBeenCalledTimes(1);
  expect(state.openAuthPrompt).not.toHaveBeenCalled();
});

it("opens the sign-in once signed out, and says nothing before that is known", () => {
  // At startup a machine can ask for the sign-in before the account has settled.
  show();
  expect(host.textContent).toBe("");
  state.auth = { isLoaded: false, isSignedIn: false };
  show();
  expect(host.textContent).toBe("");
  state.auth = { isLoaded: true, isSignedIn: false };
  show();
  expect(host.textContent).toContain("Signed out of Persi");
  press("Sign in");
  expect(state.openAuthPrompt).toHaveBeenCalledTimes(1);
  expect(state.renew).not.toHaveBeenCalled();
});
