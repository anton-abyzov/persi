// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

vi.mock("@clerk/react", () => ({ useAuth: () => ({ isLoaded: true, isSignedIn: false }) }));
vi.mock("../../cloud/accountSwitcher", () => ({
  getAccountSwitcher: () => ({ kind: "browser" }),
  useAccountSwitcherState: () => ({
    accounts: [],
    canAdd: false,
    adding: false,
    returnTo: null,
    switchSignsIn: true,
  }),
}));
vi.mock("./useStudioConnectAuthPrompt", () => ({
  useStudioConnectAuthPrompt: () => ({ openAccountAuthPrompt: () => {} }),
}));
vi.mock("../ui/alert-dialog", () => {
  const Pass = ({ children }: { children?: ReactNode }) => <>{children}</>;
  return {
    AlertDialog: ({ open, children }: { open: boolean; children?: ReactNode }) =>
      open ? <>{children}</> : null,
    AlertDialogClose: Pass,
    AlertDialogDescription: Pass,
    AlertDialogFooter: Pass,
    AlertDialogHeader: Pass,
    AlertDialogPopup: Pass,
    AlertDialogTitle: Pass,
  };
});

import { setClaimRefusal } from "../../cloud/connectAccountClaim";
import { AccountSignInFlows } from "./AccountSignInFlows";

function textOf(node: ReactTestInstance | string): string {
  return typeof node === "string" ? node : node.children.map(textOf).join("");
}

let renderer: ReactTestRenderer | null = null;
async function show() {
  await act(async () => {
    renderer = create(<AccountSignInFlows />);
  });
  return textOf(renderer!.root);
}

beforeEach(() => vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true));
afterEach(async () => {
  await act(async () => renderer?.unmount());
  renderer = null;
  setClaimRefusal(null);
  vi.unstubAllGlobals();
});

describe("a browser's refusal says what the browser can do (2005, AC-08)", () => {
  it("names the five-account limit and offers no Add button that cannot work", async () => {
    setClaimRefusal({ kind: "separate", email: "f@example.com", reason: "full" });
    const text = await show();
    expect(text).toContain("Up to five accounts. Remove one to add another.");
    expect(text).not.toContain("local workspace");
    expect(text).not.toContain("as its own account");
  });

  it("says the list could not be saved", async () => {
    setClaimRefusal({ kind: "separate", email: "f@example.com", reason: "unsaved" });
    const text = await show();
    expect(text).toContain("could not save its list of accounts");
    expect(text).not.toContain("as its own account");
  });

  it("keeps the desktop notice and its Add button without a reason", async () => {
    setClaimRefusal({ kind: "separate", email: "f@example.com" });
    const text = await show();
    expect(text).toContain("with its own local workspace");
    expect(text).toContain("Add f@example.com as its own account");
  });
});
