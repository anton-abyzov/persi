import { EnvironmentId, type CloudEnvironmentsSnapshot } from "@specweave-studio/contracts";
import { act } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const testState = vi.hoisted(() => ({
  userId: "account-1" as string | null,
  getToken: vi.fn<() => Promise<string | null>>(),
  linkStep: vi.fn(),
}));

vi.mock("@clerk/react", () => ({
  useAuth: () => ({
    getToken: testState.getToken,
    isSignedIn: testState.userId !== null,
    userId: testState.userId,
  }),
}));
vi.mock("../state/cloudEnvironments", () => ({ cloudEnvironments: { linkStep: "linkStep" } }));
vi.mock("../state/use-atom-command", () => ({ useAtomCommand: () => testState.linkStep }));
vi.mock("./publicConfig", () => ({ resolveRelayClerkTokenOptions: () => ({}) }));

import { setClaimedConnectAccount } from "./connectAccountClaim";
import { useCloudLinkDriver } from "./useCloudLinkDriver";

const environmentId = EnvironmentId.make("primary");
const snapshot: CloudEnvironmentsSnapshot = {
  provider: "hetzner",
  tokenStored: true,
  brokerAddress: null,
  serverCanLink: false,
  pendingUnlinks: 1,
  environments: [],
};
const noop = () => {};

function DriverProbe() {
  useCloudLinkDriver(environmentId, snapshot, noop, noop);
  return null;
}

let renderer: ReactTestRenderer | null = null;

async function mount() {
  await act(async () => {
    renderer = create(<DriverProbe />);
  });
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  testState.userId = "account-1";
  testState.getToken.mockReset().mockResolvedValue("clerk-token");
  testState.linkStep
    .mockReset()
    .mockResolvedValue({ _tag: "Success", value: { outcome: "waiting" } });
  setClaimedConnectAccount(null);
});

afterEach(async () => {
  await act(async () => renderer?.unmount());
  renderer = null;
  setClaimedConnectAccount(null);
  vi.unstubAllGlobals();
});

describe("useCloudLinkDriver", () => {
  it("reads no token for a signed-in account this window has not accepted", async () => {
    await mount();
    expect(testState.getToken).not.toHaveBeenCalled();
    expect(testState.linkStep).not.toHaveBeenCalled();
  });

  it("hands the token over once the window accepts that account", async () => {
    await mount();
    await act(async () => setClaimedConnectAccount("account-1"));
    expect(testState.getToken).toHaveBeenCalledTimes(1);
    expect(testState.linkStep).toHaveBeenCalledWith({
      environmentId,
      input: { clerkToken: "clerk-token" },
    });
  });

  it("does not hand over a token read while the claim is withdrawn", async () => {
    setClaimedConnectAccount("account-1");
    let resolveToken: (token: string) => void = () => {};
    testState.getToken.mockReturnValue(new Promise((resolve) => (resolveToken = resolve)));
    await mount();
    await act(async () => {
      setClaimedConnectAccount("account-2");
      resolveToken("clerk-token");
    });
    expect(testState.linkStep).not.toHaveBeenCalled();
  });
});
