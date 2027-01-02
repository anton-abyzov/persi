// Another machine's card in Settings > Machines (2081), in the real Settings sheet, on invented
// machines. Query:
//   ?scene=<a name in SCENES, mocks.tsx>&theme=light|dark&sheets=<how many sheets are open, 1>
//   &notice=1 shows the shell's notice about access between machines (2089)
//   &nav=<the settings page the sheet's nav shows as open, /settings/machines>
// verify.mjs opens the card and its Set up and repair fold by pressing the page's own buttons.
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { MessageCircleQuestionIcon } from "lucide-react";
import { useState } from "react";
import { createRoot } from "react-dom/client";

import { ConfirmDialogHost } from "../../src/components/ConfirmDialogHost";
import { MachineAccessNotice } from "../../src/components/MachineAccessNotice";
import { MachinesSettingsPanel } from "../../src/components/settings/MachinesSettings";
import { SettingsAreaTabs } from "../../src/components/settings/SettingsAreaTabs";
import { SettingsBreadcrumb } from "../../src/components/settings/SettingsBreadcrumb";
import { SettingsDialog } from "../../src/components/settings/SettingsDialog";
import { SettingsSidebarNav } from "../../src/components/settings/SettingsSidebarNav";
import { AppSheet } from "../../src/components/ui/app-sheet";
import { SidebarProvider } from "../../src/components/ui/sidebar";
import { AnchoredToastProvider, ToastProvider, toastManager } from "../../src/components/ui/toast";
import { setLocalePreference } from "../../src/i18n";
import { AppAtomRegistryProvider } from "../../src/rpc/atomRegistry";
import { answerHeld, calls } from "./mocks";
import "./fixture.css";

const PATH = "/settings/machines";
const query = new URLSearchParams(location.search);
const NAV_PATH = query.get("nav") ?? PATH;
document.documentElement.classList.toggle("dark", query.get("theme") === "dark");
const language = query.get("language");
setLocalePreference(language === "de" || language === "ru" || language === "ja" ? language : "en");

/** Raises the notice of a thread that waits on the person, as ThreadNotificationCoordinator does. */
function raiseToast(thread: string) {
  const toastId = toastManager.add({
    type: "warning",
    title: "Input needed",
    description: (
      <>
        <span className="block">{thread}</span>
        <span className="block text-muted-foreground">Which branch should this start from?</span>
      </>
    ),
    timeout: 0,
    data: {
      hideCopyButton: true,
      leadingIcon: (
        <MessageCircleQuestionIcon aria-hidden className="size-4 text-info-foreground" />
      ),
    },
    actionProps: {
      children: "Open thread",
      onClick: () => {
        toastManager.close(toastId);
        fixture.opened.push(thread);
      },
    },
  });
}
/** An ordinary notice, which goes by itself. */
const raisePassingToast = () => void toastManager.add({ type: "success", title: "Copied" });
const fixture = {
  calls,
  closed: 0,
  opened: [] as string[],
  raiseToast,
  raisePassingToast,
  answer: answerHeld,
};
Object.assign(window, { fixture });

/** The sheet as routes/settings.tsx composes it, with only this page in it. */
function Settings() {
  const [sheets, showSheets] = useState(Number(query.get("sheets") ?? 1));
  Object.assign(fixture, { showSheets });
  return (
    <AppAtomRegistryProvider>
      <ToastProvider>
        <AnchoredToastProvider>
          <SidebarProvider>
            {sheets > 0 ? (
              <SettingsDialog
                onClose={() => void fixture.closed++}
                nav={<SettingsSidebarNav pathname={NAV_PATH} />}
                header={<SettingsBreadcrumb pathname={PATH} />}
              >
                <div className="min-h-0 flex flex-1 flex-col">
                  <SettingsAreaTabs pathname={PATH} />
                  <div className="min-h-0 flex flex-1 flex-col">
                    <MachinesSettingsPanel />
                  </div>
                </div>
              </SettingsDialog>
            ) : null}
            {sheets > 1 ? (
              <AppSheet
                title="Usage"
                closeLabel="Close usage"
                slot="usage-sheet"
                header="Usage"
                onClose={() => showSheets(1)}
              >
                {null}
              </AppSheet>
            ) : null}
            {query.get("notice") === "1" ? (
              // The lane AppSidebarLayout gives the shell's notices.
              <div className="pointer-events-none fixed inset-x-0 top-12 z-40 mx-auto flex w-[min(30rem,calc(100%-2rem))] flex-col gap-2">
                <MachineAccessNotice onOpenMachines={() => void fixture.opened.push("machines")} />
              </div>
            ) : null}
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
