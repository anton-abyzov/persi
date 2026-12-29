import { act, type ReactNode } from "react";
import { create, type ReactTestInstance } from "react-test-renderer";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({
  navigate: vi.fn(),
  setOpenMobile: vi.fn(),
  isMobile: false,
}));
vi.mock("@effect/atom-react", () => ({ useAtomValue: () => [] }));
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => state.navigate }));
vi.mock("../../state/environments", () => ({
  usePrimaryEnvironment: () => ({ environmentId: "env-here", label: "M4" }),
  usePullRequestsSupported: () => false,
}));
vi.mock("../../state/server", () => ({ primaryServerKeybindingsAtom: {} }));
vi.mock("../../keybindings", () => ({ shortcutLabelForCommand: () => null }));
vi.mock("../pullRequest/pullRequestIcons", () => ({
  PullRequestGlyph: { pullRequest: () => null },
}));
vi.mock("../pullRequest/pullRequestListPreferences", () => ({
  readPullRequestListPreferences: () => ({}),
}));
vi.mock("../settings/AddDeviceDialog", () => ({
  AddDeviceDialog: (props: {
    open: boolean;
    environmentId: string | null;
    onShowFallback: (target: string) => void;
  }) => (
    <dialog
      data-add-device
      open={props.open}
      data-environment={props.environmentId ?? ""}
      onClose={() => props.onShowFallback("phone-connect")}
    />
  ),
}));
vi.mock("../ui/menu", () => {
  const Pass = ({ children }: { children?: ReactNode }) => <>{children}</>;
  return {
    Menu: Pass,
    MenuGroup: Pass,
    MenuGroupLabel: Pass,
    MenuHint: Pass,
    MenuPopup: Pass,
    MenuSeparator: () => null,
    MenuShortcut: Pass,
    MenuSub: Pass,
    MenuSubPopup: Pass,
    MenuSubTrigger: Pass,
    MenuTrigger: () => null,
    MenuItem: ({ children, onClick }: { children?: ReactNode; onClick?: () => void }) => (
      <button type="button" onClick={onClick}>
        {children}
      </button>
    ),
  };
});
vi.mock("../ui/sidebar", () => ({
  SidebarMenuButton: ({ children }: { children?: ReactNode }) => <>{children}</>,
  SidebarMenuItem: ({ children }: { children?: ReactNode }) => <>{children}</>,
  useSidebar: () => ({ isMobile: state.isMobile, setOpenMobile: state.setOpenMobile }),
}));
vi.mock("../ui/tooltip", () => {
  const Pass = ({ children }: { children?: ReactNode }) => <>{children}</>;
  return { Tooltip: Pass, TooltipPopup: () => null, TooltipTrigger: Pass };
});

import type { AccountSwitcherState } from "../../cloud/accountSwitcher";
import { AccountMenu, AccountMenuView } from "./AccountMenu";
import type { AccountMenuSwitcher } from "./AccountSwitcherMenu";

function textOf(node: ReactTestInstance | string): string {
  return typeof node === "string" ? node : node.children.map(textOf).join("");
}
async function mount(element: React.ReactElement) {
  let renderer: ReturnType<typeof create> | null = null;
  await act(async () => {
    renderer = create(element);
  });
  return renderer!;
}
const item = (renderer: ReturnType<typeof create>, label: string) =>
  renderer.root.findAllByType("button").find((button) => textOf(button) === label)!;

// The add dialog loads on first open; loaded once here, it opens within the click's act().
beforeAll(async () => {
  await import("../settings/AddDeviceDialog");
});
beforeEach(() => {
  state.navigate.mockReset();
  state.setOpenMobile.mockReset();
  state.isMobile = false;
});

describe("the account menu's way to add a device or a machine", () => {
  it("opens the add dialog in place instead of jumping to Settings > Machines", async () => {
    const renderer = await mount(<AccountMenu compact={false} connect={null} />);
    const dialog = () => renderer.root.find((node) => node.props["data-add-device"] === true);
    // Its code loads on the first open, so nothing is mounted before it.
    expect(renderer.root.findAll((node) => node.props["data-add-device"] === true)).toHaveLength(0);
    await act(async () => item(renderer, "Add a device or machine").props.onClick());
    expect(dialog().props.open).toBe(true);
    expect(dialog().props["data-environment"]).toBe("env-here");
    expect(state.navigate).not.toHaveBeenCalled();
    expect(state.setOpenMobile).not.toHaveBeenCalled();
  });

  it("sends a fallback to its place in Settings > Machines", async () => {
    const renderer = await mount(<AccountMenu compact={false} connect={null} />);
    await act(async () => item(renderer, "Add a device or machine").props.onClick());
    const dialog = renderer.root.find((node) => node.props["data-add-device"] === true);
    await act(async () => dialog.props.onClose());
    expect(state.navigate).toHaveBeenCalledExactlyOnceWith({
      to: "/settings/machines",
      hash: "phone-connect",
    });
  });
});

describe("the account rows on top of the menu (2005)", () => {
  const accounts: AccountSwitcherState["accounts"] = [
    {
      id: "main",
      name: "Work",
      email: "work@example.com",
      imageUrl: null,
      signedIn: true,
      current: true,
    },
    {
      id: "a1",
      name: "Personal",
      email: "me@example.com",
      imageUrl: null,
      signedIn: false,
      current: false,
    },
    {
      id: "a2",
      name: null,
      email: "side@example.com",
      imageUrl: null,
      signedIn: true,
      current: false,
    },
  ];
  function switcher(state: Partial<AccountSwitcherState> = {}): AccountMenuSwitcher {
    return {
      state: {
        accounts,
        canAdd: true,
        adding: false,
        returnTo: null,
        switchSignsIn: false,
        ...state,
      },
      shortcuts: ["⌥⌘1", "⌥⌘2", "⌥⌘3"],
      onSwitch: vi.fn(),
      onAdd: vi.fn(),
      onRemove: vi.fn(),
      onSignOutAll: vi.fn(),
    };
  }
  const view = (menuSwitcher: AccountMenuSwitcher, signedIn = true) => (
    <AccountMenuView
      compact={false}
      machine="M4"
      connect={{
        account: signedIn
          ? { status: "signedIn", name: "Work", email: "work@example.com" }
          : { status: "signedOut", linked: false },
        onSignIn: () => {},
        onManage: null,
        onSignOut: () => {},
      }}
      usageShortcut={null}
      pullRequestsSupported={false}
      onNavigate={() => {}}
      onOpenPullRequests={() => {}}
      onAddDevice={() => {}}
      switcher={menuSwitcher}
    />
  );
  const row = (renderer: ReturnType<typeof create>, id: string) =>
    renderer.root.find((node) => node.props["data-account-row"] === id);

  it("lists each account with its state and switches with one click", async () => {
    const menu = switcher();
    const renderer = await mount(view(menu));
    expect(textOf(row(renderer, "main"))).toContain("Work");
    expect(row(renderer, "main").props["aria-current"]).toBe("true");
    expect(textOf(row(renderer, "a1"))).toContain("Needs sign-in");
    expect(textOf(row(renderer, "a2"))).toContain("side@example.com");
    expect(textOf(row(renderer, "a2"))).not.toContain("Needs sign-in");
    expect(textOf(row(renderer, "a2"))).toContain("⌥⌘3");

    await act(async () => row(renderer, "a2").props.onClick());
    expect(menu.onSwitch).toHaveBeenCalledExactlyOnceWith("a2");
    expect(row(renderer, "main").props.onClick).toBeUndefined();
    await act(async () => item(renderer, "Add account").props.onClick());
    expect(menu.onAdd).toHaveBeenCalledOnce();
    await act(async () => item(renderer, "Sign out of all accounts").props.onClick());
    expect(menu.onSignOutAll).toHaveBeenCalledOnce();
  });

  it("still offers Remove an account and Sign out of all accounts when this one is signed out", async () => {
    const menu = switcher({ canAdd: false, switchSignsIn: true });
    const renderer = await mount(view(menu, false));
    expect(textOf(renderer.root)).toContain("Up to five accounts. Remove one to add another.");
    expect(textOf(renderer.root)).toContain("Remove an account");
    // The last "Personal" button is the one in the Remove an account list.
    const remove = renderer.root
      .findAllByType("button")
      .filter((button) => textOf(button).endsWith("Personal"))
      .at(-1)!;
    await act(async () => remove.props.onClick());
    expect(menu.onRemove).toHaveBeenCalledWith(expect.objectContaining({ id: "a1" }));
    await act(async () => item(renderer, "Sign out of all accounts").props.onClick());
    expect(menu.onSignOutAll).toHaveBeenCalledOnce();
  });

  it("says why Add account is gone at five, and a browser never says Needs sign-in", async () => {
    const renderer = await mount(view(switcher({ canAdd: false, switchSignsIn: true })));
    expect(textOf(renderer.root)).toContain("Up to five accounts. Remove one to add another.");
    expect(textOf(renderer.root)).not.toContain("Add account");
    expect(textOf(renderer.root)).not.toContain("Needs sign-in");
  });
});
