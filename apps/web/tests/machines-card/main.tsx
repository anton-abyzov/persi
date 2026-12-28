// Another machine's card in Settings > Machines (2081), in the real Settings sheet, on invented
// machines. Query:
//   ?scene=dated|renewable|offline|additional|no-manage|other-account&theme=light|dark
// verify.mjs opens the card and its details by pressing the page's own buttons.
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { createRoot } from "react-dom/client";

import { ConfirmDialogHost } from "../../src/components/ConfirmDialogHost";
import { MachinesSettingsPanel } from "../../src/components/settings/MachinesSettings";
import { SettingsAreaTabs } from "../../src/components/settings/SettingsAreaTabs";
import { SettingsBreadcrumb } from "../../src/components/settings/SettingsBreadcrumb";
import { SettingsDialog } from "../../src/components/settings/SettingsDialog";
import { SettingsSidebarNav } from "../../src/components/settings/SettingsSidebarNav";
import { SidebarProvider } from "../../src/components/ui/sidebar";
import { AnchoredToastProvider, ToastProvider } from "../../src/components/ui/toast";
import { setLocalePreference } from "../../src/i18n";
import { AppAtomRegistryProvider } from "../../src/rpc/atomRegistry";
import { calls } from "./mocks";
import "./fixture.css";

const PATH = "/settings/machines";
document.documentElement.classList.toggle(
  "dark",
  new URLSearchParams(location.search).get("theme") === "dark",
);
setLocalePreference("en");
const fixture = { calls, closed: 0 };
Object.assign(window, { fixture });

/** The sheet as routes/settings.tsx composes it, with only this page in it. */
function Settings() {
  return (
    <AppAtomRegistryProvider>
      <ToastProvider>
        <AnchoredToastProvider>
          <SidebarProvider>
            <SettingsDialog
              onClose={() => void fixture.closed++}
              nav={<SettingsSidebarNav pathname={PATH} />}
              header={<SettingsBreadcrumb pathname={PATH} />}
            >
              <div className="min-h-0 flex flex-1 flex-col">
                <SettingsAreaTabs pathname={PATH} />
                <div className="min-h-0 flex flex-1 flex-col">
                  <MachinesSettingsPanel />
                </div>
              </div>
            </SettingsDialog>
          </SidebarProvider>
          <ConfirmDialogHost />
        </AnchoredToastProvider>
      </ToastProvider>
    </AppAtomRegistryProvider>
  );
}

// Every address shows the page, so a link in the card has somewhere to go and can be read.
const router = createRouter({
  routeTree: createRootRoute({ component: Settings, notFoundComponent: () => null }),
  history: createMemoryHistory({ initialEntries: [PATH] }),
});
Object.assign(fixture, { address: () => router.state.location.href });
createRoot(document.getElementById("root")!).render(<RouterProvider router={router as never} />);
