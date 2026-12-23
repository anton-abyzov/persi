// The account switcher (increment 2005) on synthetic accounts: the account
// menu with three accounts, one current, one that needs sign-in and one with
// unread threads. Query: ?scene=three|full&theme=light|dark
// verify.mjs opens the menu, asserts the text and screenshots each scene.
import { createRoot } from "react-dom/client";

import type { AccountSwitcherState } from "../../src/cloud/accountSwitcher";
import { AccountMenuView } from "../../src/components/account/AccountMenu";
import { SidebarMenu, SidebarProvider } from "../../src/components/ui/sidebar";
import "./fixture.css";

const params = new URLSearchParams(location.search);
document.documentElement.classList.toggle("dark", params.get("theme") === "dark");
const scene = params.get("scene") ?? "three";

const THREE: AccountSwitcherState["accounts"] = [
  {
    id: "main",
    name: "Alex Rivera",
    email: "alex@example.com",
    imageUrl: null,
    signedIn: true,
    current: true,
  },
  {
    id: "a1",
    name: "Alex at Work",
    email: "alex.rivera@work.example.com",
    imageUrl: null,
    signedIn: false,
    current: false,
  },
  {
    id: "a2",
    name: null,
    email: "side-project@example.com",
    imageUrl: null,
    signedIn: true,
    current: false,
    unread: 3,
  },
];
const FULL: AccountSwitcherState["accounts"] = [
  ...THREE,
  { ...THREE[2]!, id: "a3", email: "fourth@example.com", unread: undefined },
  { ...THREE[2]!, id: "a4", email: "fifth@example.com", unread: undefined },
];
const accounts = scene === "full" ? FULL : THREE;
const noop = () => {};

function App() {
  return (
    <SidebarProvider>
      <div className="flex h-screen w-80 flex-col justify-end bg-sidebar p-2">
        <SidebarMenu>
          <AccountMenuView
            compact={false}
            machine="Desk"
            connect={{
              account: { status: "signedIn", name: "Alex Rivera", email: "alex@example.com" },
              onSignIn: noop,
              onManage: noop,
              onSignOut: noop,
            }}
            usageShortcut={null}
            pullRequestsSupported={false}
            onNavigate={noop}
            onOpenPullRequests={noop}
            onAddDevice={noop}
            switcher={{
              state: {
                accounts,
                canAdd: accounts.length < 5,
                adding: false,
                returnTo: null,
                switchSignsIn: false,
              },
              shortcuts: ["⌥⌘1", "⌥⌘2", "⌥⌘3", "⌥⌘4", "⌥⌘5"],
              onSwitch: noop,
              onAdd: noop,
              onRemove: noop,
              onSignOutAll: noop,
            }}
          />
        </SidebarMenu>
      </div>
    </SidebarProvider>
  );
}

createRoot(document.getElementById("root")!).render(<App />);
