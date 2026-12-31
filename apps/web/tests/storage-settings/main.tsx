// Settings > Machines > Storage (2102) on an invented machine. Query:
//   ?freed=some|nothing|absent|run   what the server sent about cleanup over the last 30 days;
//                                    run: a "Clean up now" since the measurement returned more
//   &theme=light|dark
// verify.mjs reads the freed line and the two idle cleanup switches, and presses one.
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { createRoot } from "react-dom/client";

import { StorageSettingsPanel } from "../../src/components/settings/StorageSettings";
import { ToastProvider } from "../../src/components/ui/toast";
import { setLocalePreference } from "../../src/i18n";
import { noteStorageCleanupRunFreed } from "../../src/lib/storageCleanupPlan";
import { AppAtomRegistryProvider } from "../../src/rpc/atomRegistry";
import { calls, HERE, MEASURED_AT, RUN_FREED } from "./mocks";
import "./fixture.css";

const PATH = "/settings/storage";
const query = new URLSearchParams(location.search);
document.documentElement.classList.toggle("dark", query.get("theme") === "dark");
setLocalePreference("en");
Object.assign(window, { fixture: { calls } });
// The plan section is stubbed here, so the run's result is noted the way its hook notes it.
if (RUN_FREED !== null)
  noteStorageCleanupRunFreed(
    HERE,
    { removed: [], removedBytes: 0, plan: {} as never, freed: RUN_FREED },
    MEASURED_AT,
  );

function Page() {
  return (
    <AppAtomRegistryProvider>
      <ToastProvider>
        <div className="min-h-0 flex w-full flex-1 flex-col">
          <StorageSettingsPanel />
        </div>
      </ToastProvider>
    </AppAtomRegistryProvider>
  );
}

const router = createRouter({
  routeTree: createRootRoute({ component: Page, notFoundComponent: () => null }),
  history: createMemoryHistory({ initialEntries: [PATH] }),
});
createRoot(document.getElementById("root")!).render(<RouterProvider router={router as never} />);
