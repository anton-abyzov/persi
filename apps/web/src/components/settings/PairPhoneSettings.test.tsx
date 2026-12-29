import type {
  AuthPairingCredentialResult,
  ServerDirectEndpoint,
} from "@specweave-studio/contracts";
import {
  AuthAccessWriteScope,
  AuthOrchestrationReadScope,
  AuthStandardClientScopes,
} from "@specweave-studio/contracts";
import * as DateTime from "effect/DateTime";
import { act, StrictMode, type ReactNode } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const { mint } = vi.hoisted(() => ({ mint: vi.fn() }));
vi.mock("~/environments/primary", () => ({
  createServerPairingCredential: mint,
  readPrimaryEnvironmentTarget: () => ({ target: { httpBaseUrl: "http://127.0.0.1:3773/" } }),
}));
vi.mock("./settingsLayout", () => {
  const Pass = ({ children }: { children?: ReactNode }) => <>{children}</>;
  return {
    SettingsRow: Pass,
    SettingsSearchTarget: Pass,
    SettingsSection: Pass,
    TeamRulesLabel: Pass,
  };
});
vi.mock("./TeamRulesLock", () => ({
  TeamRulesInert: ({ children }: { children?: ReactNode }) => <>{children}</>,
}));
vi.mock("./PhoneSetupDialog", () => ({
  PhoneSetupDialog: (props: Record<string, unknown>) => <div data-dialog {...props} />,
}));

import { PairPhoneSettings } from "./PairPhoneSettings";
import { requestPhoneCode, takePhoneCodeRequest } from "./phoneCodeRequest";

type Props = Parameters<typeof PairPhoneSettings>[0];
const reachable: ReadonlyArray<ServerDirectEndpoint> = [
  { kind: "tailnet", httpBaseUrl: "https://studio-host.example-net.ts.net/" },
];
const lock = { setBy: "Example team", message: "New phones are off." } as NonNullable<
  Props["teamRulesLock"]
>;

let renderer: ReactTestRenderer | null = null;
beforeEach(() => {
  mint.mockReset();
  mint.mockImplementation(
    async () =>
      ({
        id: "code",
        credential: "EXAMPLE12345",
        expiresAt: DateTime.makeUnsafe(Date.now() + 300_000),
      }) as unknown as AuthPairingCredentialResult,
  );
});
afterEach(() => {
  act(() => renderer?.unmount());
  renderer = null;
  takePhoneCodeRequest();
  vi.useRealTimers();
});

const element = (props: Partial<Props>) => (
  // Strict mode runs effects twice: a code made in one would be made twice.
  <StrictMode>
    <PairPhoneSettings
      endpoint={null}
      serverEndpoints={reachable}
      canCreateLinks
      delegatableScopes={AuthStandardClientScopes}
      onPairingLinkCreated={() => undefined}
      hasAccessControls
      onShowAccessSettings={() => undefined}
      folded
      {...props}
    />
  </StrictMode>
);
async function show(props: Partial<Props> = {}) {
  await act(async () => {
    if (renderer) renderer.update(element(props));
    else renderer = create(element(props));
  });
}
const dialog = () => renderer!.root.find((node) => node.props["data-dialog"] !== undefined).props;
const press = () => act(async () => requestPhoneCode());

it("answers a press in the add dialog with one code, shown at once", async () => {
  await show();
  expect(dialog().open).toBe(false);
  await press();
  expect(mint).toHaveBeenCalledTimes(1);
  expect(dialog().open).toBe(true);
  expect(dialog().code).toMatchObject({ status: "ready" });
  await show({ hasAccessControls: false });
  expect(mint).toHaveBeenCalledTimes(1);
});

it("answers a press that led here once this computer's address is read", async () => {
  requestPhoneCode();
  await show({ loaded: false, serverEndpoints: undefined });
  expect(dialog().open).toBe(false);
  await show();
  expect(mint).toHaveBeenCalledTimes(1);
  expect(dialog().open).toBe(true);
});

it("makes no code without an address, nor by itself when one is turned on", async () => {
  await show({ serverEndpoints: undefined });
  await press();
  expect(dialog()).toMatchObject({ open: true, address: null, code: null });
  await show();
  expect(dialog().address).not.toBeNull();
  expect(mint).not.toHaveBeenCalled();
  await act(async () => (dialog().onGenerate as () => void)());
  expect(mint).toHaveBeenCalledTimes(1);
});

it("makes no code under a team rule, nor when the rule is lifted later", async () => {
  await show({ teamRulesLock: lock });
  await press();
  await show();
  expect(dialog().open).toBe(false);
  expect(mint).not.toHaveBeenCalled();
});

it("stays closed after a team rule that arrived while it was open is lifted", async () => {
  await show();
  await press();
  expect(dialog().open).toBe(true);
  await show({ teamRulesLock: lock });
  expect(dialog().open).toBe(false);
  await show();
  expect(dialog()).toMatchObject({ open: false, code: null });
  expect(mint).toHaveBeenCalledTimes(1);
});

it("makes no code in a window without the access to", async () => {
  await show({ canCreateLinks: false });
  await press();
  expect(dialog()).toMatchObject({ open: true, canPair: false });
  expect(mint).not.toHaveBeenCalled();
});

it("gives the phone only standard access that this window holds itself", async () => {
  await show({ delegatableScopes: [AuthOrchestrationReadScope, AuthAccessWriteScope] });
  await press();
  expect(mint.mock.calls).toEqual([[{ label: "Phone", scopes: [AuthOrchestrationReadScope] }]]);
});

it("makes no code when this window holds no access to pass on", async () => {
  await show({ delegatableScopes: [] });
  await press();
  expect(dialog()).toMatchObject({ open: true, canPair: false, code: null });
  expect(mint).not.toHaveBeenCalled();
});

it("drops a code that arrives after the dialog closed", async () => {
  let arrive = () => {};
  const code = await mint();
  mint.mockReset();
  mint.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        arrive = () => resolve(code);
      }),
  );
  const onPairingLinkCreated = vi.fn();
  await show({ onPairingLinkCreated });
  await press();
  expect(dialog()).toMatchObject({ open: true, isCreating: true, code: null });
  await act(async () => (dialog().onOpenChange as (open: boolean) => void)(false));
  await act(async () => arrive());
  // The link exists, so it is still reported, where it can be revoked.
  expect(onPairingLinkCreated).toHaveBeenCalledTimes(1);
  expect(dialog()).toMatchObject({ open: false, isCreating: false, code: null });
});

it("lets a press nobody answered lapse", async () => {
  vi.useFakeTimers();
  requestPhoneCode();
  vi.advanceTimersByTime(60_000);
  await show();
  expect(dialog().open).toBe(false);
  expect(mint).not.toHaveBeenCalled();
});
